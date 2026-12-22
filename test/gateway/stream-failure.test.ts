/**
 * Mid-stream failures, success recorded at the end of a stream, and upstream
 * timeouts (Task 104).
 *
 * The streams here fail the way real ones do: the upstream iterator throws
 * after some chunks (a reset or an idle timeout), or simply ends without its
 * terminal event (a truncated body).
 */

import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createGateway,
  writeResponse,
  type GatewayDeps,
  type GatewayRequest,
  type GatewayResponse,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportOptions } from '../../src/providers/types.js';
import {
  relayWithFailure,
  streamFailureFrame,
  UpstreamStreamError,
  UpstreamTruncatedError,
} from '../../src/gateway/stream-failure.js';
import { SseFrameTooLargeError } from '../../src/gateway/sse.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
  DEEPSEEK_API_KEY: 'sk-deepseek-envkey',
} as NodeJS.ProcessEnv;

const ANTHROPIC_STREAM = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4","usage":{"input_tokens":31,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":47}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

const CHAT_STREAM = [
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"deepseek-chat","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hel"},"finish_reason":null}]}\n\n',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
  'data: [DONE]\n\n',
];

const RESPONSES_STREAM = [
  'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n',
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hel"}\n\n',
  'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":3,"output_tokens":1,"total_tokens":4}}}\n\n',
];

/** An undici-shaped timeout, as fetch reports it. */
function undiciTimeout(code: string): Error {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error('timeout'), { code }),
  });
}

interface Upstream {
  transport: Transport;
  calls: { count: number; options: Array<TransportOptions | undefined> };
}

/**
 * A streaming upstream that yields `chunks` and then, when `failure` is
 * given, throws it; otherwise the stream just ends.
 */
function upstream(chunks: string[], failure?: unknown): Upstream {
  const calls: Upstream['calls'] = { count: 0, options: [] };
  const transport: Transport = async (_req, options) => {
    calls.count += 1;
    calls.options.push(options);
    async function* body(): AsyncIterable<string> {
      for (const chunk of chunks) {
        yield chunk;
      }
      if (failure !== undefined) {
        throw failure;
      }
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: body(),
    };
  };
  return { transport, calls };
}

function baseConfig(): Config {
  return attestNoTraining(allowChinaHosted(defaultConfig()));
}

function harness(
  transport: Transport,
  config: Config = baseConfig(),
  extra: Partial<GatewayDeps> = {},
) {
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
    outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
    ...extra,
  });
  return { gateway, events };
}

function post(
  url: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): GatewayRequest {
  return {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  };
}

const messagesPost = (
  model: string,
  extra: Record<string, unknown> = {},
  signal?: AbortSignal,
) =>
  post(
    '/v1/messages',
    {
      model,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      ...extra,
    },
    signal,
  );

const chatPost = (model: string, extra: Record<string, unknown> = {}) =>
  post('/v1/chat/completions', {
    model,
    messages: [{ role: 'user', content: 'hi' }],
    ...extra,
  });

const responsesPost = (model: string, extra: Record<string, unknown> = {}) =>
  post('/v1/responses', { model, input: 'hello', ...extra });

/** Read a stream to its end; what arrived and what it threw, if anything. */
async function read(
  res: GatewayResponse,
): Promise<{ sse: string; error: unknown }> {
  let sse = '';
  try {
    for await (const chunk of res.stream ?? []) {
      sse += chunk;
    }
  } catch (error) {
    return { sse, error };
  }
  return { sse, error: undefined };
}

/** The last SSE record of a transcript: its event name and parsed data. */
function lastRecord(sse: string): { event: string; data: unknown } {
  const block = sse.trimEnd().split('\n\n').at(-1) ?? '';
  let event = '';
  let data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice('event: '.length);
    else if (line.startsWith('data: ')) data = line.slice('data: '.length);
  }
  return { event, data: JSON.parse(data) as unknown };
}

describe('streamFailureFrame', () => {
  const reset = Object.assign(new Error('read ECONNRESET 10.1.2.3:443'), {
    code: 'ECONNRESET',
  });

  it('writes an Anthropic error event for the Messages surface', () => {
    const frame = streamFailureFrame('messages', reset);
    expect(frame.startsWith('event: error\ndata: ')).toBe(true);
    expect(frame.endsWith('\n\n')).toBe(true);
    expect(lastRecord(frame).data).toMatchObject({
      type: 'error',
      error: { type: 'api_error' },
    });
  });

  it('writes an error chunk without [DONE] for the chat surface', () => {
    const frame = streamFailureFrame('chat', reset);
    expect(frame).not.toContain('[DONE]');
    expect(lastRecord(frame)).toMatchObject({
      event: '',
      data: {
        error: { type: 'server_error', code: 'provider_stream_error' },
      },
    });
  });

  it('writes response.failed for the Responses surface', () => {
    expect(lastRecord(streamFailureFrame('responses', reset))).toMatchObject({
      event: 'response.failed',
      data: {
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'server_error' } },
      },
    });
  });

  it('names a timeout as one, on each surface', () => {
    const idle = undiciTimeout('UND_ERR_BODY_TIMEOUT');
    expect(lastRecord(streamFailureFrame('messages', idle)).data).toMatchObject(
      { error: { type: 'timeout_error' } },
    );
    expect(lastRecord(streamFailureFrame('chat', idle)).data).toMatchObject({
      error: { code: 'provider_timeout' },
    });
    expect(streamFailureFrame('responses', idle)).toContain('idle timeout');
  });

  it('distinguishes a truncated stream and an oversized frame', () => {
    expect(
      streamFailureFrame('messages', new UpstreamTruncatedError()),
    ).toContain('closed the stream before the response was complete');
    expect(
      streamFailureFrame('messages', new SseFrameTooLargeError(10)),
    ).toContain('too large to relay');
  });

  it('never repeats the upstream error text', () => {
    // The cause can hold internal hosts and addresses.
    for (const surface of ['messages', 'chat', 'responses'] as const) {
      const frame = streamFailureFrame(surface, reset);
      expect(frame).not.toContain('10.1.2.3');
      expect(frame).not.toContain('ECONNRESET');
    }
  });
});

describe('relayWithFailure', () => {
  async function* chunks(
    items: string[],
    failure?: unknown,
  ): AsyncIterable<string> {
    yield* items;
    if (failure !== undefined) {
      throw failure;
    }
  }

  it('passes a healthy stream through and reports the first chunk once', async () => {
    let first = 0;
    const out: string[] = [];
    for await (const chunk of relayWithFailure(
      'chat',
      chunks(['a', 'b', 'c']),
      () => {
        first += 1;
      },
    )) {
      out.push(chunk);
    }
    expect(out).toEqual(['a', 'b', 'c']);
    expect(first).toBe(1);
  });

  it('does not report a first chunk for a stream that produced none', async () => {
    let first = 0;
    const iterator = relayWithFailure(
      'chat',
      chunks([], new Error('boom')),
      () => {
        first += 1;
      },
    );
    await expect(
      (async () => {
        for await (const _ of iterator) {
          // nothing
        }
      })(),
    ).rejects.toBeInstanceOf(UpstreamStreamError);
    expect(first).toBe(0);
  });

  it('ends a failed stream with the error frame, then throws', async () => {
    const cause = new Error('boom');
    const out: string[] = [];
    let thrown: unknown;
    try {
      for await (const chunk of relayWithFailure(
        'messages',
        chunks(['a'], cause),
      )) {
        out.push(chunk);
      }
    } catch (error) {
      thrown = error;
    }
    expect(out).toHaveLength(2);
    expect(out[0]).toBe('a');
    expect(out[1].startsWith('event: error\n')).toBe(true);
    expect(thrown).toBeInstanceOf(UpstreamStreamError);
    expect((thrown as UpstreamStreamError).cause).toBe(cause);
    expect((thrown as UpstreamStreamError).code).toBe(
      'AIPP_UPSTREAM_STREAM_FAILED',
    );
  });

  it('writes no error frame when the consumer stops reading', async () => {
    const out: string[] = [];
    for await (const chunk of relayWithFailure(
      'messages',
      chunks(['a', 'b'], new Error('never reached')),
    )) {
      out.push(chunk);
      break; // the client hung up
    }
    expect(out).toEqual(['a']);
  });
});

describe('a stream that fails midway, per surface', () => {
  const reset = new Error('upstream connection reset mid-stream');

  const cases: Array<{
    name: string;
    request: GatewayRequest;
    chunks: string[];
    expectFrame: (record: { event: string; data: unknown }) => void;
  }> = [
    {
      name: 'Messages, relayed verbatim',
      request: messagesPost('claude-sonnet-4', { stream: true }),
      chunks: ANTHROPIC_STREAM.slice(0, 3),
      expectFrame: (r) => {
        expect(r.event).toBe('error');
        expect(r.data).toMatchObject({ type: 'error' });
      },
    },
    {
      name: 'Messages, translated from a chat upstream',
      request: messagesPost('deepseek', { stream: true }),
      chunks: CHAT_STREAM.slice(0, 2),
      expectFrame: (r) => {
        expect(r.event).toBe('error');
        expect(r.data).toMatchObject({ type: 'error' });
      },
    },
    {
      name: 'Chat Completions, relayed verbatim',
      request: chatPost('deepseek', { stream: true }),
      chunks: CHAT_STREAM.slice(0, 2),
      expectFrame: (r) => {
        expect(r.data).toMatchObject({ error: { type: 'server_error' } });
      },
    },
    {
      name: 'Chat Completions, translated from an Anthropic upstream',
      request: chatPost('claude-sonnet-4', { stream: true }),
      chunks: ANTHROPIC_STREAM.slice(0, 3),
      expectFrame: (r) => {
        expect(r.data).toMatchObject({ error: { type: 'server_error' } });
      },
    },
    {
      name: 'Responses, relayed verbatim',
      request: responsesPost('gpt-4o', { stream: true }),
      chunks: RESPONSES_STREAM.slice(0, 2),
      expectFrame: (r) => {
        expect(r.event).toBe('response.failed');
      },
    },
    {
      name: 'Responses, translated from a chat upstream',
      request: responsesPost('deepseek', { stream: true }),
      chunks: CHAT_STREAM.slice(0, 2),
      expectFrame: (r) => {
        expect(r.event).toBe('response.failed');
      },
    },
  ];

  for (const c of cases) {
    it(`${c.name}: a thrown upstream error ends with the error frame`, async () => {
      const { transport, calls } = upstream(c.chunks, reset);
      const { gateway, events } = harness(transport);
      const res = await gateway.handle(c.request);
      expect(res.status).toBe(200);
      const { sse, error } = await read(res);
      c.expectFrame(lastRecord(sse));
      expect(error).toBeInstanceOf(UpstreamStreamError);
      // Bytes had gone out: no second dispatch.
      expect(calls.count).toBe(1);
      expect(events).toHaveLength(1);
      expect(events[0].success).toBe(false);
      expect(events[0].outcome).toBe('provider_stream_error');
    });

    it(`${c.name}: a stream that just stops ends with the error frame`, async () => {
      const { transport } = upstream(c.chunks);
      const { gateway, events } = harness(transport);
      const res = await gateway.handle(c.request);
      const { sse, error } = await read(res);
      c.expectFrame(lastRecord(sse));
      expect(sse).not.toContain('[DONE]');
      expect(sse).not.toContain('message_stop');
      expect(sse).not.toContain('response.completed');
      expect(error).toBeInstanceOf(UpstreamStreamError);
      expect(events[0].success).toBe(false);
      expect(events[0].outcome).toBe('provider_stream_error');
    });
  }

  it('relays a complete stream of each surface untouched by any error frame', async () => {
    for (const [request, chunks] of [
      [messagesPost('claude-sonnet-4', { stream: true }), ANTHROPIC_STREAM],
      [chatPost('deepseek', { stream: true }), CHAT_STREAM],
      [responsesPost('gpt-4o', { stream: true }), RESPONSES_STREAM],
    ] as const) {
      const { gateway, events } = harness(upstream([...chunks]).transport);
      const { sse, error } = await read(await gateway.handle(request));
      expect(error).toBeUndefined();
      expect(sse).not.toContain('"error"');
      expect(sse).not.toContain('response.failed');
      expect(events[0].success).toBe(true);
    }
  });

  it('relays the upstream own error event without adding a second one', async () => {
    const frames = [
      ...ANTHROPIC_STREAM.slice(0, 3),
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
    ];
    const { gateway, events } = harness(upstream(frames).transport);
    const { sse, error } = await read(
      await gateway.handle(messagesPost('claude-sonnet-4', { stream: true })),
    );
    expect(sse).toBe(frames.join(''));
    expect(error).toBeUndefined();
    expect(events[0].outcome).toBe('provider_stream_error');
  });
});

describe('success is recorded when the stream ends, not at the headers', () => {
  /** A config whose cooldown trips on the first failure. */
  function tripOnFirstFailure(): Config {
    const config = baseConfig();
    config.routing.cooldown.allowedFails = 1;
    return config;
  }

  it('counts a stream that died against the provider', async () => {
    const { transport, calls } = upstream(
      ANTHROPIC_STREAM.slice(0, 3),
      new Error('reset'),
    );
    const { gateway } = harness(transport, tripOnFirstFailure());
    await read(
      await gateway.handle(messagesPost('claude-sonnet-4', { stream: true })),
    );
    expect(calls.count).toBe(1);
    // The provider is now cooling down: the next request is not sent.
    const next = await gateway.handle(messagesPost('claude-sonnet-4'));
    expect(calls.count).toBe(1);
    expect(next.status).toBeGreaterThanOrEqual(500);
  });

  it('does not count a stream the client abandoned', async () => {
    const { transport, calls } = upstream(ANTHROPIC_STREAM);
    const { gateway, events } = harness(transport, tripOnFirstFailure());
    const res = await gateway.handle(
      messagesPost('claude-sonnet-4', { stream: true }),
    );
    for await (const _ of res.stream!) {
      break; // the client hung up after the first chunk
    }
    expect(events[0].outcome).toBe('client_cancelled');
    await read(
      await gateway.handle(messagesPost('claude-sonnet-4', { stream: true })),
    );
    expect(calls.count).toBe(2);
  });

  it('reports nothing until the stream has been read to its end', async () => {
    const { gateway, events } = harness(upstream(ANTHROPIC_STREAM).transport);
    const res = await gateway.handle(
      messagesPost('claude-sonnet-4', { stream: true }),
    );
    expect(events).toHaveLength(0);
    await read(res);
    expect(events).toHaveLength(1);
    expect(events[0].success).toBe(true);
    expect(events[0].outcome).toBe('success');
  });

  it('measures time to first token and latency over the whole stream', async () => {
    // A clock that advances 10 ms on every reading: the first chunk and the
    // end of the stream must each be later than the one before.
    let t = 0;
    const gate: { release?: () => void } = {};
    const held = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    const transport: Transport = async () => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: (async function* () {
        yield ANTHROPIC_STREAM[0];
        await held;
        yield* ANTHROPIC_STREAM.slice(1);
      })(),
    });
    const { gateway, events } = harness(transport, baseConfig(), {
      clock: {
        mono: () => (t += 10),
        wall: () => new Date(1_700_000_000_000 + t).toISOString(),
      },
    } as Partial<GatewayDeps>);
    const res = await gateway.handle(
      messagesPost('claude-sonnet-4', { stream: true }),
    );
    const iterator = res.stream![Symbol.asyncIterator]();
    await iterator.next();
    const afterFirstChunk = t;
    gate.release?.();
    while (!(await iterator.next()).done) {
      // drain
    }
    const [e] = events;
    expect(e.timeToFirstTokenMs).toBeDefined();
    expect(e.timeToFirstTokenMs!).toBeLessThanOrEqual(afterFirstChunk);
    // Before Task 104 the attempt was closed at the headers, so its latency
    // could not exceed the time to the first chunk.
    expect(e.latencyMs).toBeGreaterThan(e.timeToFirstTokenMs!);
  });
});

describe('upstream timeouts', () => {
  it('passes the adapter defaults to the transport', async () => {
    const { transport, calls } = upstream(ANTHROPIC_STREAM);
    const { gateway } = harness(transport);
    await read(
      await gateway.handle(messagesPost('claude-sonnet-4', { stream: true })),
    );
    expect(calls.options[0]?.timeouts).toEqual({
      connectMs: 10_000,
      firstByteMs: 300_000,
      requestMs: 600_000,
      streamIdleMs: 120_000,
    });
  });

  it('lets providers.<id>.timeouts override single values', async () => {
    const config = baseConfig();
    (
      config.providers as Record<string, { timeouts?: Record<string, number> }>
    ).anthropic = {
      ...(config.providers as Record<string, object>).anthropic,
      timeouts: { firstByteMs: 45_000, streamIdleMs: 30_000 },
    };
    const { transport, calls } = upstream(ANTHROPIC_STREAM);
    const { gateway } = harness(transport, config);
    await read(
      await gateway.handle(messagesPost('claude-sonnet-4', { stream: true })),
    );
    expect(calls.options[0]?.timeouts).toEqual({
      connectMs: 10_000,
      firstByteMs: 45_000,
      requestMs: 600_000,
      streamIdleMs: 30_000,
    });
  });

  function failingWith(failure: unknown) {
    const calls = { count: 0 };
    const delays: number[] = [];
    const transport: Transport = async () => {
      calls.count += 1;
      throw failure;
    };
    const h = harness(transport, baseConfig(), {
      sleep: async (ms) => {
        delays.push(ms);
      },
      random: () => 0.5,
    });
    return { ...h, calls, delays };
  }

  for (const code of ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']) {
    it(`does not retry after ${code}: the request was sent`, async () => {
      const { gateway, calls, delays, events } = failingWith(
        undiciTimeout(code),
      );
      const res = await gateway.handle(messagesPost('claude-sonnet-4'));
      expect(calls.count).toBe(1);
      expect(delays).toEqual([]);
      expect(res.status).toBe(500);
      expect(events[0].success).toBe(false);
    });
  }

  it('still retries a connect timeout: nothing was sent', async () => {
    const { gateway, calls, delays } = failingWith(
      undiciTimeout('UND_ERR_CONNECT_TIMEOUT'),
    );
    const config = baseConfig();
    await gateway.handle(messagesPost('claude-sonnet-4'));
    expect(calls.count).toBe(1 + config.routing.retry.maxRetries);
    expect(delays).toHaveLength(config.routing.retry.maxRetries);
  });

  it('does not fall back to another model after a sent request timed out', async () => {
    const config = baseConfig();
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'claude-sonnet-4',
      'deepseek',
    ];
    const urls: string[] = [];
    const transport: Transport = async (req) => {
      urls.push(req.url);
      throw undiciTimeout('UND_ERR_HEADERS_TIMEOUT');
    };
    const { gateway } = harness(transport, config, {
      sleep: async () => undefined,
    });
    const res = await gateway.handle(messagesPost('claude-sonnet-4'));
    expect(urls).toHaveLength(1);
    expect(res.status).toBe(500);
  });
});

describe('a client that leaves during the retry backoff', () => {
  it('ends the request without sleeping out the backoff or retrying', async () => {
    const controller = new AbortController();
    let calls = 0;
    const transport: Transport = async () => {
      calls += 1;
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    };
    let slept = false;
    const { gateway } = harness(transport, baseConfig(), {
      // A backoff that never ends on its own: only the abort can end it.
      sleep: () => {
        slept = true;
        queueMicrotask(() => controller.abort());
        return new Promise<void>(() => undefined);
      },
      random: () => 0.5,
    });
    const res = await gateway.handle(
      messagesPost('claude-sonnet-4', {}, controller.signal),
    );
    expect(slept).toBe(true);
    expect(calls).toBe(1);
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe('writeResponse after a mid-stream failure', () => {
  let server: Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function serve(response: () => GatewayResponse): Promise<string> {
    server = createServer((_req, res) => {
      const controller = new AbortController();
      void writeResponse(res, response(), controller.signal);
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/`;
  }

  /** Read a body chunk by chunk; the text received and the read error. */
  async function consume(
    url: string,
  ): Promise<{ text: string; error: unknown }> {
    const res = await fetch(url);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          return { text, error: undefined };
        }
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      return { text, error };
    }
  }

  it('delivers the error frame and then cuts the connection', async () => {
    const url = await serve(() => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: relayWithFailure(
        'messages',
        (async function* () {
          yield ANTHROPIC_STREAM[0];
          throw new Error('reset');
        })(),
      ),
    }));
    const { text, error } = await consume(url);
    expect(text.startsWith(ANTHROPIC_STREAM[0])).toBe(true);
    expect(text).toContain('event: error\n');
    // The body never got its final chunk marker: the client sees a response
    // cut short, not a complete one.
    expect(error).toBeDefined();
  });

  it('still ends a healthy stream cleanly', async () => {
    const url = await serve(() => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: relayWithFailure(
        'messages',
        (async function* () {
          yield* ANTHROPIC_STREAM;
        })(),
      ),
    }));
    const { text, error } = await consume(url);
    expect(text).toBe(ANTHROPIC_STREAM.join(''));
    expect(error).toBeUndefined();
  });
});
