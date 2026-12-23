/**
 * Graceful shutdown (Task 105).
 *
 * A real listener, a real HTTP client and a fake upstream whose stream is
 * held open by the test. The stop is issued while the stream is running;
 * what is checked afterwards is read from the SQLite files on disk, after
 * the runtime has closed them.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import { connect as netConnect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultConfig, type Config } from '../../src/config/index.js';
import { configSchema } from '../../src/config/schema.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { STOP_SIGNALS, stopOnSignal } from '../../src/cli/cli.js';
import type { Transport } from '../../src/providers/types.js';

const HEAD = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4","usage":{"input_tokens":31,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello there"}}\n\n',
];
const TAIL = [
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":47}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

/** A promise the test resolves by hand. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

interface Harness {
  port: number;
  stop: (options?: { force?: boolean }) => Promise<void>;
  warnings: string[];
  /** Lets the held upstream stream finish. */
  release: () => void;
  /** Resolves when the upstream stream was aborted by the gateway. */
  upstreamAborted: Promise<void>;
  exported: () => string;
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-shutdown-'));
  process.env.AIPP_TEST_SHUTDOWN_KEY = 'sk-ant-api03-test';
  process.env.AIPP_TEST_SHUTDOWN_TOKEN = 'ingest-token';
});

afterEach(() => {
  delete process.env.AIPP_TEST_SHUTDOWN_KEY;
  delete process.env.AIPP_TEST_SHUTDOWN_TOKEN;
  rmSync(home, { recursive: true, force: true });
});

async function start(setup: (config: Config) => void = () => undefined) {
  const config = defaultConfig();
  config.server.port = 0;
  config.proxy.enabled = false;
  config.budget.enabled = true;
  // The temp home has no price list: give the model a price, so a recorded
  // request shows as a cost in the ledger.
  config.budget.unpriced.inputUsdPerMTok = 3;
  config.budget.unpriced.outputUsdPerMTok = 15;
  (config.providers as Record<string, unknown>).anthropic = {
    ...(config.providers as Record<string, object>).anthropic,
    credential: { type: 'env', name: 'AIPP_TEST_SHUTDOWN_KEY' },
  };
  config.integrations.tokemetry.enabled = true;
  config.integrations.tokemetry.baseUrl = 'http://ingest.test';
  config.integrations.tokemetry.credential = {
    type: 'env',
    name: 'AIPP_TEST_SHUTDOWN_TOKEN',
  };
  config.integrations.tokemetry.queuePath = join(home, 'outbox.db');
  setup(config);

  const held = gate();
  const aborted = gate();
  const exports: string[] = [];
  const transport: Transport = async (request, options) => {
    if (request.url.startsWith('http://ingest.test')) {
      exports.push(request.body ?? '');
      const headers: Record<string, string> = {};
      return { status: 200, headers, body: '{"accepted":1}' };
    }
    const signal = options?.signal;
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: (async function* () {
        yield* HEAD;
        // Held open until the test releases it or the gateway aborts it.
        await new Promise<void>((resolve, reject) => {
          void held.wait.then(resolve);
          signal?.addEventListener('abort', () => {
            aborted.open();
            reject(new Error('aborted'));
          });
        });
        yield* TAIL;
      })(),
    };
  };
  const warnings: string[] = [];
  const runtime = createGatewayRuntime(config, {
    home,
    transport,
    flushIntervalMs: 3_600_000,
    warn: (m) => warnings.push(m),
  });
  const { port } = await runtime.listen();
  const harness: Harness = {
    port,
    stop: (options) => runtime.stop(options),
    warnings,
    release: held.open,
    upstreamAborted: aborted.wait,
    exported: () => exports.join('\n'),
  };
  return { harness, runtime };
}

/** Start a streamed request and read until the held chunk has arrived. */
async function openStream(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('hello there')) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  /** Read the rest; the text so far and the error that ended the read. */
  const rest = async (): Promise<{ text: string; error: unknown }> => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { text, error: undefined };
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      return { text, error };
    }
  };
  return { status: response.status, rest };
}

/** True once `promise` has settled, without waiting for it. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  return done;
}

/** Rows the outbox holds, read from the file after shutdown. */
function outboxPayloads(): Array<Record<string, unknown>> {
  const db = new Database(join(home, 'outbox.db'), { readonly: true });
  try {
    return (
      db
        .prepare('SELECT payload FROM outbox_events ORDER BY id')
        .all() as Array<{
        payload: string;
      }>
    ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
  } finally {
    db.close();
  }
}

/**
 * The budget ledger's rows for served requests, read from the file after
 * shutdown. A request is reserved when admitted and `reconciled` with its
 * real cost when its usage event arrives; one whose event never arrived
 * stays `dispatched`.
 */
function ledgerRows(): Array<{ state: string; actual_usd: number | null }> {
  const db = new Database(join(home, 'budget.db'), { readonly: true });
  try {
    return db
      .prepare('SELECT state, actual_usd FROM reservations ORDER BY created_at')
      .all() as Array<{ state: string; actual_usd: number | null }>;
  } finally {
    db.close();
  }
}

/** The request-level event of the stream, as it was queued. */
function requestEvent(): Record<string, unknown> | undefined {
  return outboxPayloads().find(
    (event) => event.outcome !== undefined && event.eventKind !== 'attempt',
  );
}

describe('stopping while a stream is running', () => {
  it('waits for the stream, then records it in the outbox and the ledger', async () => {
    const { harness } = await start();
    const stream = await openStream(harness.port);
    expect(stream.status).toBe(200);

    const stopping = harness.stop();
    // The stream is still running: the shutdown must be waiting for it.
    expect(await settled(stopping)).toBe(false);
    expect(harness.warnings.join('\n')).toMatch(
      /shutdown: waiting up to 30 s for 1 running request/,
    );

    harness.release();
    const { text, error } = await stream.rest();
    await stopping;

    // The client got the whole answer.
    expect(error).toBeUndefined();
    expect(text).toContain('event: message_stop');
    // The stores were closed after the event was written, not before.
    const event = requestEvent();
    expect(event).toBeDefined();
    expect(event?.outcome).toBe('success');
    expect(event?.outputTokens).toBe(47);
    const ledger = ledgerRows();
    expect(ledger).toHaveLength(1);
    expect(ledger[0].state).toBe('reconciled');
    expect(ledger[0].actual_usd).toBeGreaterThan(0);
    // And the final flush sent it.
    expect(harness.exported()).toContain('"output_tokens":47');
    expect(harness.warnings.join('\n')).not.toMatch(/cutting/);
  });

  it('refuses new connections while it waits', async () => {
    const { harness } = await start();
    const stream = await openStream(harness.port);
    const stopping = harness.stop();
    await settled(stopping);

    const code = await new Promise<string>((resolve) => {
      const socket = netConnect(harness.port, '127.0.0.1', () => {
        socket.destroy();
        resolve('connected');
      });
      socket.once('error', (e: NodeJS.ErrnoException) =>
        resolve(e.code ?? 'error'),
      );
    });
    expect(code).toBe('ECONNREFUSED');

    harness.release();
    await stream.rest();
    await stopping;
  });

  it('cuts a stream that outlasts the grace period and still records it', async () => {
    const { harness } = await start((config) => {
      config.server.shutdownGraceSeconds = 1;
    });
    const stream = await openStream(harness.port);

    const started = Date.now();
    await harness.stop(); // the stream is never released
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(4000);

    const { text, error } = await stream.rest();
    expect(text).not.toContain('event: message_stop');
    expect(error).toBeDefined();
    await harness.upstreamAborted; // the provider call was dropped too
    expect(harness.warnings.join('\n')).toMatch(
      /shutdown: cutting 1 request\(s\) that did not finish in time/,
    );
    // The usage of what was generated is estimated and recorded.
    const event = requestEvent();
    expect(event?.outcome).toBe('client_cancelled');
    expect(event?.inputTokens).toBe(31);
    expect(Number(event?.outputTokens)).toBeGreaterThan(0);
    const ledger = ledgerRows();
    expect(ledger).toHaveLength(1);
    expect(ledger[0].state).toBe('reconciled');
    expect(ledger[0].actual_usd).toBeGreaterThan(0);
  });

  it('cuts at once when stopped a second time with force', async () => {
    const { harness } = await start();
    const stream = await openStream(harness.port);

    const first = harness.stop();
    expect(await settled(first)).toBe(false);
    const started = Date.now();
    await harness.stop({ force: true });
    await first;
    // Far short of the 30 s grace period.
    expect(Date.now() - started).toBeLessThan(3000);

    const { error } = await stream.rest();
    expect(error).toBeDefined();
    expect(requestEvent()?.outcome).toBe('client_cancelled');
  });

  it('does not wait at all when the first stop is forced', async () => {
    const { harness } = await start();
    const stream = await openStream(harness.port);
    const started = Date.now();
    await harness.stop({ force: true });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(harness.warnings.join('\n')).not.toMatch(/waiting up to/);
    expect((await stream.rest()).error).toBeDefined();
    expect(requestEvent()?.outcome).toBe('client_cancelled');
  });

  it('does not end the wait when stopped a second time without force', async () => {
    const { harness } = await start();
    const stream = await openStream(harness.port);
    const first = harness.stop();
    const second = harness.stop();
    expect(await settled(second)).toBe(false);
    harness.release();
    await stream.rest();
    await Promise.all([first, second]);
    expect(requestEvent()?.outcome).toBe('success');
  });

  it('cuts immediately with a grace period of zero', async () => {
    const { harness } = await start((config) => {
      config.server.shutdownGraceSeconds = 0;
    });
    const stream = await openStream(harness.port);
    const started = Date.now();
    await harness.stop();
    expect(Date.now() - started).toBeLessThan(3000);
    expect((await stream.rest()).error).toBeDefined();
    expect(requestEvent()?.outcome).toBe('client_cancelled');
  });

  it('stops at once when nothing is running', async () => {
    const { harness } = await start();
    const started = Date.now();
    await harness.stop();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(harness.warnings.join('\n')).not.toMatch(/shutdown:/);
  });
});

describe('a request on a kept-alive connection during shutdown', () => {
  it('is refused with 503 and connection: close', async () => {
    const { harness, runtime } = await start();
    // One socket, two requests: the second is written while the first is
    // still streaming, after the stop was issued.
    const body = JSON.stringify({
      model: 'claude-sonnet-4',
      max_tokens: 64,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const request =
      'POST /v1/messages HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${harness.port}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    let received = '';
    const socket = netConnect(harness.port, '127.0.0.1');
    socket.on('data', (d: Buffer) => {
      received += d.toString();
    });
    const closed = new Promise<void>((resolve) =>
      socket.once('close', resolve),
    );
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write(request);
    while (!received.includes('hello there')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(runtime.gateway.activeRequests()).toBe(1);

    const stopping = harness.stop();
    socket.write(request);
    await new Promise((resolve) => setTimeout(resolve, 100));
    harness.release();
    await stopping;
    await closed;

    const second = received.slice(received.indexOf('event: message_stop'));
    expect(second).toContain('HTTP/1.1 503');
    expect(second.toLowerCase()).toContain('connection: close');
    expect(second).toContain('aipp is restarting');
    // Only the first request was served and recorded.
    expect(ledgerRows()).toHaveLength(1);
  });
});

describe('stopOnSignal', () => {
  function fakeRuntime() {
    const calls: Array<{ force?: boolean }> = [];
    const done = gate();
    return {
      calls,
      finish: done.open,
      runtime: {
        stop: (options: { force?: boolean } = {}) => {
          calls.push(options);
          return done.wait;
        },
      },
    };
  }

  type Signals = Parameters<typeof stopOnSignal>[1];

  it('stops on each stop signal and resolves when the shutdown is complete', async () => {
    for (const signal of STOP_SIGNALS) {
      const emitter = new EventEmitter();
      const { runtime, calls, finish } = fakeRuntime();
      const stopped = stopOnSignal(runtime, emitter as unknown as Signals);
      expect(await settled(stopped)).toBe(false);
      expect(calls).toHaveLength(0);
      emitter.emit(signal);
      expect(calls, signal).toEqual([{ force: false }]);
      expect(await settled(stopped)).toBe(false);
      finish();
      await stopped;
      // Nothing is left listening on the emitter.
      for (const name of STOP_SIGNALS) {
        expect(emitter.listenerCount(name)).toBe(0);
      }
    }
  });

  it('forces on the second signal instead of leaving it to kill the process', async () => {
    const emitter = new EventEmitter();
    const { runtime, calls, finish } = fakeRuntime();
    const stopped = stopOnSignal(runtime, emitter as unknown as Signals);
    emitter.emit('SIGINT');
    emitter.emit('SIGINT');
    emitter.emit('SIGTERM');
    expect(calls).toEqual([{ force: false }, { force: true }, { force: true }]);
    finish();
    await stopped;
  });

  it('resolves even when the shutdown fails', async () => {
    const emitter = new EventEmitter();
    const stopped = stopOnSignal(
      { stop: () => Promise.reject(new Error('disk gone')) },
      emitter as unknown as Signals,
    );
    emitter.emit('SIGTERM');
    await expect(stopped).resolves.toBeUndefined();
  });
});

describe('server.shutdownGraceSeconds', () => {
  it('defaults to 30 seconds', () => {
    expect(configSchema.parse({}).server.shutdownGraceSeconds).toBe(30);
  });

  it('accepts zero and rejects a negative, fractional or huge value', () => {
    const parse = (shutdownGraceSeconds: number) =>
      configSchema.safeParse({ server: { shutdownGraceSeconds } }).success;
    expect(parse(0)).toBe(true);
    expect(parse(600)).toBe(true);
    expect(parse(-1)).toBe(false);
    expect(parse(1.5)).toBe(false);
    expect(parse(3601)).toBe(false);
  });
});
