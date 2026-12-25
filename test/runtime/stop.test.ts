/**
 * Stopping a running gateway from another process (Task 128): the control
 * file, `POST /api/shutdown` and `aipp stop`.
 *
 * A real listener and a real HTTP client, as in shutdown.test.ts: the
 * stop is asked for over the gateway's own port while a stream is held
 * open by the test.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultConfig, type Config } from '../../src/config/index.js';
import { isRestrictedToUser } from '../../src/config/security.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import {
  CONTROL_FILE,
  CONTROL_HEADER,
  controlFilePath,
  newControlToken,
  processAlive,
  readControlFile,
  removeControlFile,
  writeControlFile,
  type ControlRecord,
} from '../../src/runtime/control.js';
import { runCli, stopOnSignal } from '../../src/cli/cli.js';
import { STOP_WAIT_MARGIN_SECONDS } from '../../src/cli/commands/stop.js';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import type { Transport } from '../../src/providers/types.js';

const HEAD = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4","usage":{"input_tokens":12,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello there"}}\n\n',
];
const TAIL = [
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-stop-'));
  savedHome = process.env.AIPP_HOME;
  process.env.AIPP_HOME = home;
  process.env.AIPP_TEST_STOP_KEY = 'anthropic-test-key';
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.AIPP_HOME;
  else process.env.AIPP_HOME = savedHome;
  delete process.env.AIPP_TEST_STOP_KEY;
  rmSync(home, { recursive: true, force: true });
});

const record = (over: Partial<ControlRecord> = {}): ControlRecord => ({
  pid: process.pid,
  host: '127.0.0.1',
  port: 4100,
  token: 'a'.repeat(64),
  startedAt: '2026-12-23T08:00:00.000Z',
  ...over,
});

describe('the control file', () => {
  it('is written whole, read back, and private to the owner', () => {
    expect(readControlFile(home)).toBeUndefined();
    writeControlFile(home, record());
    expect(readControlFile(home)).toEqual(record());
    expect(controlFilePath(home)).toBe(join(home, CONTROL_FILE));
    // Nothing is left of the temporary name it was written under.
    expect(existsSync(`${controlFilePath(home)}.${process.pid}.tmp`)).toBe(
      false,
    );
    expect(isRestrictedToUser(controlFilePath(home))).not.toBe(false);
    // A later gateway replaces it.
    writeControlFile(home, record({ port: 4200, token: 'b'.repeat(64) }));
    expect(readControlFile(home)?.port).toBe(4200);
  });

  it('is among the private state files by its name', () => {
    expect(CONTROL_FILE).toMatch(/\.token$/);
  });

  it('reads nothing from a file that is not a control record', () => {
    for (const text of [
      '{ torn',
      '[]',
      'null',
      JSON.stringify({ ...record(), token: '' }),
      JSON.stringify({ ...record(), pid: '12' }),
      JSON.stringify({ ...record(), port: undefined }),
      JSON.stringify({ ...record(), host: 5 }),
    ]) {
      writeFileSync(controlFilePath(home), text);
      expect(readControlFile(home), text.slice(0, 20)).toBeUndefined();
    }
    const { startedAt: _dropped, ...rest } = record();
    void _dropped;
    writeFileSync(controlFilePath(home), JSON.stringify(rest));
    expect(readControlFile(home)).toEqual({ ...rest, startedAt: '' });
  });

  it('is removed only by the run that wrote it', () => {
    writeControlFile(home, record({ token: 'mine' }));
    removeControlFile(home, 'another-run');
    expect(readControlFile(home)?.token).toBe('mine');
    removeControlFile(home, 'mine');
    expect(existsSync(controlFilePath(home))).toBe(false);
    // Nothing there: nothing happens.
    removeControlFile(home, 'mine');
  });

  it('makes a long random token, new every time', () => {
    const a = newControlToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newControlToken()).not.toBe(a);
  });

  it('knows a running process from one that is gone', () => {
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(2 ** 30 + 12345)).toBe(false);
  });
});

/** A promise the test resolves by hand. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function start(setup: (config: Config) => void = () => undefined) {
  const config = defaultConfig();
  config.server.port = 0;
  config.proxy.enabled = false;
  (config.providers as Record<string, unknown>).anthropic = {
    ...(config.providers as Record<string, object>).anthropic,
    credential: { type: 'env', name: 'AIPP_TEST_STOP_KEY' },
  };
  setup(config);
  const held = gate();
  const transport: Transport = async (_request, options) => {
    const signal = options?.signal;
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: (async function* () {
        yield* HEAD;
        await new Promise<void>((resolve, reject) => {
          void held.wait.then(resolve);
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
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
  const control = readControlFile(home);
  if (!control) throw new Error('no control file');
  const shutdown = (
    headers: Record<string, string>,
    body: string | undefined = '{}',
  ) =>
    fetch(`http://127.0.0.1:${port}/api/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body !== undefined ? { body } : {}),
    });
  /** Resolves when the runtime has stopped, however the stop began. */
  const stopped = async (): Promise<void> => {
    for (let i = 0; i < 400 && existsSync(controlFilePath(home)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await runtime.stop();
  };
  return {
    runtime,
    port,
    control,
    warnings,
    release: held.open,
    shutdown,
    stopped,
  };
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
  return { rest };
}

/** Whether something still accepts connections on the port. */
async function listening(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    return true;
  } catch {
    return false;
  }
}

describe('the control file of a running gateway', () => {
  it('is there while the gateway listens and gone when it has stopped', async () => {
    const { runtime, port, control } = await start();
    expect(control).toMatchObject({ pid: process.pid, port });
    expect(control.host).toMatch(/\S/);
    expect(control.token).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(control.startedAt)).toBeGreaterThan(Date.now() - 60_000);
    await runtime.stop();
    expect(existsSync(controlFilePath(home))).toBe(false);
  });

  it('a gateway that stops leaves the file of one started after it', async () => {
    const first = await start();
    const second = await start();
    expect(second.control.token).not.toBe(first.control.token);
    await first.runtime.stop();
    expect(readControlFile(home)?.token).toBe(second.control.token);
    await second.runtime.stop();
    expect(existsSync(controlFilePath(home))).toBe(false);
  });
});

describe('POST /api/shutdown', () => {
  it('refuses a caller without the control token, and keeps running', async () => {
    const { runtime, port, control, shutdown } = await start();
    try {
      const attempts: Array<Record<string, string>> = [
        {},
        { [CONTROL_HEADER]: 'wrong' },
        { [CONTROL_HEADER]: control.token.slice(0, -1) },
        { [CONTROL_HEADER]: `${control.token}0` },
        // The token is not accepted where the access token goes.
        { 'x-aipp-token': control.token },
        { authorization: `Bearer ${control.token}` },
      ];
      for (const headers of attempts) {
        const res = await shutdown(headers);
        expect(res.status).toBe(403);
        expect(((await res.json()) as { error: string }).error).toContain(
          'the control token is missing or wrong',
        );
      }
      // Long enough for a stop to have begun, had one been started.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await listening(port)).toBe(true);
      expect(existsSync(controlFilePath(home))).toBe(true);
    } finally {
      await runtime.stop();
    }
  });

  it('refuses a body it does not understand', async () => {
    const { runtime, port, control, shutdown } = await start();
    try {
      const auth = { [CONTROL_HEADER]: control.token };
      const bad = await shutdown(auth, '{ not json');
      expect(bad.status).toBe(400);
      const wrong = await shutdown(auth, '{"force":"yes"}');
      expect(wrong.status).toBe(400);
      expect(((await wrong.json()) as { error: string }).error).toBe(
        'force must be true or false',
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await listening(port)).toBe(true);
    } finally {
      await runtime.stop();
    }
  });

  it('stops an idle gateway', async () => {
    const { port, control, shutdown, stopped, warnings } = await start();
    const res = await shutdown({ [CONTROL_HEADER]: control.token });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      stopping: true,
      force: false,
      graceSeconds: 30,
      activeRequests: 0,
    });
    await stopped();
    expect(await listening(port)).toBe(false);
    expect(existsSync(controlFilePath(home))).toBe(false);
    // The request that asked was not counted as one to wait for.
    expect(warnings.filter((w) => w.startsWith('shutdown:'))).toEqual([]);
  });

  it('accepts an empty body as a plain stop', async () => {
    const { control, shutdown, stopped } = await start();
    const res = await shutdown({ [CONTROL_HEADER]: control.token }, '');
    expect(res.status).toBe(202);
    expect(((await res.json()) as { force: boolean }).force).toBe(false);
    await stopped();
  });

  it('lets a running stream finish, as a stop signal does', async () => {
    const { port, control, shutdown, stopped, release, warnings } =
      await start();
    const stream = await openStream(port);
    const res = await shutdown({ [CONTROL_HEADER]: control.token });
    expect(await res.json()).toMatchObject({
      stopping: true,
      force: false,
      activeRequests: 1,
    });
    // The stop has begun and is waiting: the stream is still open.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(existsSync(controlFilePath(home))).toBe(true);
    expect(warnings.join('\n')).toContain(
      'shutdown: waiting up to 30 s for 1 running request(s)',
    );
    release();
    const { text, error } = await stream.rest();
    expect(error).toBeUndefined();
    expect(text).toContain('message_stop');
    await stopped();
    expect(warnings.join('\n')).not.toContain('cutting');
    expect(await listening(port)).toBe(false);
  });

  it('with force, cuts a running stream at once', async () => {
    const { port, control, shutdown, stopped, warnings } = await start();
    const stream = await openStream(port);
    const res = await shutdown(
      { [CONTROL_HEADER]: control.token },
      '{"force":true}',
    );
    expect(await res.json()).toMatchObject({ force: true, activeRequests: 1 });
    const { text } = await stream.rest();
    expect(text).not.toContain('message_stop');
    await stopped();
    expect(warnings.join('\n')).toContain('shutdown: cutting 1 request(s)');
    expect(warnings.join('\n')).not.toContain('waiting up to');
  });

  it('is not there for a gateway that nothing can stop', async () => {
    const gateway = createGateway({
      config: defaultConfig(),
      registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
      transport: (async () => ({
        status: 200,
        headers: {},
        body: '{}',
      })) as Transport,
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/api/shutdown',
      headers: {
        'content-type': 'application/json',
        [CONTROL_HEADER]: 'anything',
      },
      body: '{}',
    });
    expect(res.status).toBe(501);
  });

  it('off loopback wants the access token before anything else', async () => {
    process.env.AIPP_TEST_STOP_ACCESS = 'access-token-value';
    try {
      const config = defaultConfig();
      config.server.host = '0.0.0.0';
      config.server.accessToken = process.env.AIPP_TEST_STOP_ACCESS;
      let asked = 0;
      const gateway = createGateway({
        config,
        registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
        transport: (async () => ({
          status: 200,
          headers: {},
          body: '{}',
        })) as Transport,
        control: {
          token: 'control-token',
          requestStop: () => {
            asked += 1;
          },
        },
      });
      const call = (headers: Record<string, string>) =>
        gateway.handle({
          method: 'POST',
          url: '/api/shutdown',
          headers: { 'content-type': 'application/json', ...headers },
          body: '{}',
        });
      expect((await call({ [CONTROL_HEADER]: 'control-token' })).status).toBe(
        401,
      );
      expect(
        (await call({ 'x-aipp-token': 'access-token-value' })).status,
      ).toBe(403);
      const ok = await call({
        'x-aipp-token': 'access-token-value',
        [CONTROL_HEADER]: 'control-token',
      });
      expect(ok.status).toBe(202);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(asked).toBe(1);
    } finally {
      delete process.env.AIPP_TEST_STOP_ACCESS;
    }
  });
});

describe('stopOnSignal and a stop asked over the port', () => {
  function double() {
    const calls: Array<{ force?: boolean }> = [];
    let listener: ((force: boolean) => void) | undefined;
    const done = gate();
    const runtime = {
      stop: (options: { force?: boolean } = {}) => {
        calls.push(options);
        return done.wait;
      },
      onStopRequest: (l: (force: boolean) => void) => {
        listener = l;
      },
    };
    return { runtime, calls, ask: (force: boolean) => listener?.(force), done };
  }

  it('stops the runtime and ends the wait of the process', async () => {
    const { runtime, calls, ask, done } = double();
    const signals = new EventEmitter();
    let resolved = false;
    const waiting = stopOnSignal(runtime, signals as never).then(() => {
      resolved = true;
    });
    ask(false);
    expect(calls).toEqual([{ force: false }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    done.open();
    await waiting;
    expect(resolved).toBe(true);
  });

  it('forces only when asked to: asking twice is not a second signal', async () => {
    const { runtime, calls, ask, done } = double();
    const signals = new EventEmitter();
    const waiting = stopOnSignal(runtime, signals as never);
    ask(false);
    ask(false);
    expect(calls).toEqual([{ force: false }, { force: false }]);
    ask(true);
    expect(calls[2]).toEqual({ force: true });
    // A signal still counts on its own: the first is not a forced stop.
    signals.emit('SIGINT', 'SIGINT');
    expect(calls[3]).toEqual({ force: false });
    signals.emit('SIGINT', 'SIGINT');
    expect(calls[4]).toEqual({ force: true });
    done.open();
    await waiting;
  });

  it('works for a runtime that cannot be asked over a port', async () => {
    const calls: Array<{ force?: boolean }> = [];
    const signals = new EventEmitter();
    const waiting = stopOnSignal(
      {
        stop: (options = {}) => {
          calls.push(options);
          return Promise.resolve();
        },
      },
      signals as never,
    );
    signals.emit('SIGTERM', 'SIGTERM');
    await waiting;
    expect(calls).toEqual([{ force: false }]);
  });
});

async function stop(args: string[] = [], deps: Record<string, unknown> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['stop', ...args], {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    stop: { home, ...deps },
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('aipp stop', () => {
  it('stops an idle gateway and waits until it is gone', async () => {
    const { port, runtime } = await start();
    const res = await stop();
    expect(res.err).toBe('');
    expect(res.code).toBe(0);
    expect(res.out).toBe(
      `stopping the gateway (pid ${process.pid}, port ${port}): no request is running\nstopped`,
    );
    expect(existsSync(controlFilePath(home))).toBe(false);
    expect(await listening(port)).toBe(false);
    await runtime.stop();
  });

  it('waits for a running request', async () => {
    const { port, runtime, release } = await start();
    const stream = await openStream(port);
    const out: string[] = [];
    const running = runCli(['stop'], {
      io: {
        out: (l) => {
          out.push(l);
          // The command has said what it waits for: let the stream end.
          if (l.includes('waiting for')) setTimeout(release, 300);
        },
        err: (l) => out.push(l),
      },
      stop: { home },
    });
    expect(await running).toBe(0);
    expect(out).toEqual([
      `stopping the gateway (pid ${process.pid}, port ${port}): waiting for 1 running request(s), up to 30 s`,
      'stopped',
    ]);
    expect((await stream.rest()).text).toContain('message_stop');
    await runtime.stop();
  });

  it('--force cuts a running request', async () => {
    const { port, runtime, warnings } = await start();
    const stream = await openStream(port);
    const res = await stop(['--force']);
    expect(res.code).toBe(0);
    expect(res.out).toBe(
      `stopping the gateway (pid ${process.pid}, port ${port}): cutting 1 running request(s)\nstopped`,
    );
    expect((await stream.rest()).text).not.toContain('message_stop');
    expect(warnings.join('\n')).toContain('shutdown: cutting 1 request(s)');
    await runtime.stop();
  });

  it('says so when no gateway is running', async () => {
    const none = await stop();
    expect(none.code).toBe(1);
    expect(none.err).toContain('no running gateway found');
    expect(none.err).toContain(home);

    // A file whose process is gone: the gateway ended without a stop.
    writeControlFile(home, record({ pid: 424242 }));
    const stale = await stop([], { alive: () => false });
    expect(stale.code).toBe(1);
    expect(stale.err).toBe(
      'the gateway of the control file (pid 424242, port 4100) is not running; it ended without an orderly stop',
    );
    // The file is left for the next start to replace.
    expect(existsSync(controlFilePath(home))).toBe(true);
  });

  it('reports a refusal by the gateway', async () => {
    const { runtime, port } = await start();
    try {
      const file = controlFilePath(home);
      const mine = JSON.parse(readFileSync(file, 'utf8')) as ControlRecord;
      writeFileSync(file, JSON.stringify({ ...mine, token: 'f'.repeat(64) }));
      const res = await stop();
      expect(res.code).toBe(1);
      expect(res.err).toContain(
        `the gateway (pid ${process.pid}, port ${port}) refused to stop: the control token is missing or wrong`,
      );
      expect(await listening(port)).toBe(true);
      writeFileSync(file, JSON.stringify(mine));
    } finally {
      await runtime.stop();
    }
  });

  it('sends the token and the force flag where the record says', async () => {
    writeControlFile(home, record({ host: '0.0.0.0', port: 4555 }));
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const res = await stop(['--force'], {
      alive: () => true,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        // The gateway goes away after it answered.
        rmSync(controlFilePath(home));
        return new Response(
          JSON.stringify({
            stopping: true,
            force: true,
            graceSeconds: 30,
            activeRequests: 2,
          }),
          { status: 202 },
        );
      }) as unknown as typeof fetch,
    });
    expect(res.code).toBe(0);
    expect(calls).toHaveLength(1);
    // A gateway bound to every address is called on loopback.
    expect(calls[0].url).toBe('http://127.0.0.1:4555/api/shutdown');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe('{"force":true}');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers[CONTROL_HEADER]).toBe('a'.repeat(64));
    expect(headers['content-type']).toBe('application/json');
    expect(headers['x-aipp-token']).toBeUndefined();
    expect(res.out).toContain('cutting 2 running request(s)');
  });

  it('is not fooled by another program with the old process id (Task 143)', async () => {
    writeControlFile(home, record());
    const res = await stop([], {
      alive: () => true,
      fetch: (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as unknown as typeof fetch,
      sleep: async () => {
        throw new Error('it waited');
      },
    });
    expect(res.code).toBe(1);
  });

  it('waits for a gateway that is already stopping', async () => {
    writeControlFile(home, record());
    let polls = 0;
    const res = await stop([], {
      alive: () => true,
      locked: async () => true,
      fetch: (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as unknown as typeof fetch,
      sleep: async () => {
        polls += 1;
        if (polls === 3) rmSync(controlFilePath(home));
      },
    });
    expect(res.code).toBe(0);
    expect(res.out).toContain(
      'the gateway (pid ' +
        `${process.pid}, port 4100) is not accepting connections (connect ECONNREFUSED); it is probably stopping already. Waiting.`,
    );
    expect(res.out.endsWith('stopped')).toBe(true);
    expect(polls).toBe(3);
  });

  it('counts a gateway that went away while it was asked as stopped', async () => {
    writeControlFile(home, record());
    const res = await stop([], {
      alive: () => true,
      fetch: (async () => {
        rmSync(controlFilePath(home));
        throw new Error('socket hang up');
      }) as unknown as typeof fetch,
    });
    expect(res).toEqual({ code: 0, out: 'stopped', err: '' });
  });

  it('gives up after its timeout, and says what the gateway will do', async () => {
    writeControlFile(home, record());
    let clock = 1_000_000;
    const answer = (async () =>
      new Response(
        JSON.stringify({ stopping: true, graceSeconds: 30, activeRequests: 1 }),
        { status: 202 },
      )) as unknown as typeof fetch;
    const deps = {
      alive: () => true,
      fetch: answer,
      now: () => clock,
      sleep: async () => {
        clock += 1000;
      },
    };
    const started = clock;
    const res = await stop([], deps);
    expect(res.code).toBe(1);
    // The gateway's own grace period plus the margin for its last writes.
    expect(clock - started).toBe((30 + STOP_WAIT_MARGIN_SECONDS) * 1000);
    expect(res.err).toBe(
      `the gateway is still stopping after ${30 + STOP_WAIT_MARGIN_SECONDS} s; it cuts the requests that are still running when its grace period (server.shutdownGraceSeconds) is over`,
    );

    // A forced stop has no grace period to wait for.
    const forcedFrom = clock;
    expect((await stop(['--force'], deps)).code).toBe(1);
    expect(clock - forcedFrom).toBe(STOP_WAIT_MARGIN_SECONDS * 1000);

    // --timeout replaces both.
    const from = clock;
    const short = await stop(['--timeout', '5'], deps);
    expect(short.code).toBe(1);
    expect(clock - from).toBe(5000);
    expect(short.err).toContain('still stopping after 5 s');
  });

  it('a gateway whose process ended counts as stopped, whatever the file says', async () => {
    writeControlFile(home, record());
    let alive = true;
    const res = await stop([], {
      alive: () => alive,
      fetch: (async () => {
        const response = new Response(
          JSON.stringify({
            stopping: true,
            graceSeconds: 30,
            activeRequests: 0,
          }),
          { status: 202 },
        );
        alive = false;
        return response;
      }) as unknown as typeof fetch,
    });
    expect(res.code).toBe(0);
    expect(res.out.endsWith('stopped')).toBe(true);
    expect(existsSync(controlFilePath(home))).toBe(true);
  });

  it('refuses a wrong call', async () => {
    for (const args of [
      ['now'],
      ['--timeout'],
      ['--timeout', '0'],
      ['--hard'],
    ]) {
      const res = await stop(args);
      expect(res.code, args.join(' ')).toBe(2);
      expect(res.err).toBe('usage: aipp stop [--force] [--timeout SECONDS]');
    }
  });
});
