/**
 * Client disconnect accounting (Task 32.3; PRD v2.3 section 6.2, errata E-01).
 *
 * A stream the client abandons is not a success. It is recorded as
 * `client_cancelled` with usage labelled `abort-estimated`: the output the
 * client saw is estimated from the relayed text, which is an estimate and not
 * a bound (hidden reasoning and unrelayed tokens are billed too).
 */

import { describe, it, expect } from 'vitest';
import type { ServerResponse } from 'node:http';
import {
  createGateway,
  writeResponse,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { defaultConfig } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport } from '../../src/providers/types.js';
import { DEFAULT_LIABILITY_SETTINGS } from '../../src/ops/budget/liability.js';

const env = { ANTHROPIC_API_KEY: 'sk-ant-api03-envkey' } as NodeJS.ProcessEnv;

function frame(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

const TEXT = 'x'.repeat(300);

function upstreamFrames(withStartUsage: boolean): string[] {
  return [
    frame('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        ...(withStartUsage
          ? { usage: { input_tokens: 50, output_tokens: 1 } }
          : {}),
      },
    }),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: TEXT },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 120 },
    }),
    frame('message_stop', { type: 'message_stop' }),
  ];
}

function harness(
  frames: string[],
  failAfter?: number,
  config = attestNoTraining(defaultConfig()),
) {
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const transport = (async () => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'request-id': 'req_s' },
    body: '',
    stream: (async function* () {
      for (const [i, f] of frames.entries()) {
        if (i === failAfter) {
          throw new Error('upstream socket reset');
        }
        yield f;
      }
    })(),
  })) as Transport;
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
  });
  return { gateway, events };
}

const request: GatewayRequest = {
  method: 'POST',
  url: '/v1/messages',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-5',
    max_tokens: 512,
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }),
};

/** Read `n` chunks of the client stream, then disconnect. */
async function readThenDisconnect(
  stream: AsyncIterable<string>,
  n: number,
): Promise<void> {
  let seen = 0;
  for await (const _ of stream) {
    seen += 1;
    if (seen >= n) {
      break; // calls return() on the pipeline, like a client disconnect
    }
  }
}

describe('client disconnect accounting', () => {
  it('records a fully read stream as a success with observed usage', async () => {
    const { gateway, events } = harness(upstreamFrames(true));
    const res = await gateway.handle(request);
    await readThenDisconnect(res.stream!, Number.MAX_SAFE_INTEGER);
    expect(events).toHaveLength(1);
    expect(events[0].success).toBe(true);
    expect(events[0].outcome).toBe('success');
    expect(events[0].provenance).toBe('observed');
    expect(events[0].outputTokens).toBe(120);
  });

  it('records a disconnect as client_cancelled with abort-estimated usage', async () => {
    const { gateway, events } = harness(upstreamFrames(true));
    const res = await gateway.handle(request);
    // Stop after the text delta, before message_delta reports final output.
    await readThenDisconnect(res.stream!, 3);
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e.success).toBe(false);
    expect(e.outcome).toBe('client_cancelled');
    expect(e.provenance).toBe('abort-estimated');
    expect(e.inputTokens).toBe(50); // reported on message_start
    expect(e.outputTokens).toBe(
      Math.ceil(TEXT.length / DEFAULT_LIABILITY_SETTINGS.charsPerToken),
    );
  });

  it('estimates with the configured budget.admission.charsPerToken (Q6)', async () => {
    // One characters-per-token setting serves admission and abort estimates.
    const config = attestNoTraining(defaultConfig());
    config.budget.admission.charsPerToken = 2;
    const { gateway, events } = harness(
      upstreamFrames(true),
      undefined,
      config,
    );
    const res = await gateway.handle(request);
    await readThenDisconnect(res.stream!, 3);
    const expected = Math.ceil(TEXT.length / 2);
    expect(expected).not.toBe(Math.ceil(TEXT.length / 3)); // the test can fail
    expect(events[0].provenance).toBe('abort-estimated');
    expect(events[0].outputTokens).toBe(expected);
  });

  it('keeps usage uncertain when a cancelled stream reported nothing', async () => {
    const { gateway, events } = harness(upstreamFrames(false));
    const res = await gateway.handle(request);
    await readThenDisconnect(res.stream!, 1);
    const [e] = events;
    expect(e.outcome).toBe('client_cancelled');
    expect(e.provenance).toBe('uncertain');
    expect(e.inputTokens).toBeNull();
  });

  it('records a client that left before the first byte as cancelled', async () => {
    const { gateway, events } = harness(upstreamFrames(true));
    const res = await gateway.handle(request);
    const controller = new AbortController();
    controller.abort();
    const fakeRes = {
      writableEnded: false,
      end: () => undefined,
    } as unknown as ServerResponse;
    await writeResponse(fakeRes, res, controller.signal);
    // Without stepping the pipeline its finally never runs: no event at all.
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe('client_cancelled');
  });
});

/**
 * A transport like the real one: the client's abort signal cancels the
 * upstream fetch, so the next upstream read fails (Task 54.3). The tests above
 * stop reading with `break`, which never exercises that failure.
 */
function abortingHarness(frames: string[]) {
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const transport: Transport = async (_req, options) => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: '',
    stream: (async function* () {
      for (const f of frames) {
        if (options?.signal?.aborted) {
          throw Object.assign(new Error('This operation was aborted'), {
            name: 'AbortError',
          });
        }
        yield f;
      }
    })(),
  });
  const gateway = createGateway({
    config: attestNoTraining(defaultConfig()),
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
  });
  return { gateway, events };
}

describe('a client that leaves after the final event (Task 54.14)', () => {
  // Found live: Codex closes the connection as soon as response.completed
  // arrives, before the upstream body ends, and every Codex call was recorded
  // as client_cancelled with abort-estimated usage although it had finished.
  it('records an Anthropic stream read through message_stop as a success', async () => {
    const frames = upstreamFrames(true);
    const { gateway, events } = harness(frames);
    const res = await gateway.handle(request);
    await readThenDisconnect(res.stream!, frames.length); // stops before EOF
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe('success');
    expect(events[0].provenance).toBe('observed');
    expect(events[0].outputTokens).toBe(120);
  });

  it('records a Responses stream read through response.completed as a success', async () => {
    const events: CanonicalUsageEvent[] = [];
    const sinks = new EventSinkRegistry();
    sinks.register({
      name: 'capture',
      onLogicalRequestFinal: (e) => {
        events.push(e);
      },
    });
    const responsesFrames = [
      frame('response.created', {
        type: 'response.created',
        response: { id: 'resp_1', status: 'in_progress' },
      }),
      frame('response.output_text.delta', {
        type: 'response.output_text.delta',
        delta: 'PONG',
      }),
      frame('response.completed', {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          status: 'completed',
          usage: { input_tokens: 6160, output_tokens: 163 },
        },
      }),
    ];
    const transport = (async () => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: (async function* () {
        yield* responsesFrames;
        yield '\n'; // the upstream body is still open after the final event
      })(),
    })) as Transport;
    const gateway = createGateway({
      config: attestNoTraining(defaultConfig()),
      registry: buildProviderRegistry({
        env: { OPENAI_API_KEY: 'sk-openai-envkey' } as NodeJS.ProcessEnv,
      }),
      transport,
      sinks,
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-nano',
        stream: true,
        input: [{ type: 'message', role: 'user', content: 'hi' }],
      }),
    });
    await readThenDisconnect(res.stream!, responsesFrames.length);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe('success');
    expect(events[0].provenance).toBe('observed');
    expect(events[0].inputTokens).toBe(6160);
  });
});

describe('a translated stream the client leaves after the final event (Task 54.14)', () => {
  it('records Codex on a chat provider as a success', async () => {
    const events: CanonicalUsageEvent[] = [];
    const sinks = new EventSinkRegistry();
    sinks.register({
      name: 'capture',
      onLogicalRequestFinal: (e) => {
        events.push(e);
      },
    });
    const chat = [
      'data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"PONG"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":40,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ];
    const transport = (async () => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: (async function* () {
        yield* chat;
      })(),
    })) as Transport;
    const gateway = createGateway({
      // DeepSeek is China-hosted (Task 69): opted in like other fixtures.
      config: attestNoTraining(allowChinaHosted(defaultConfig())),
      registry: buildProviderRegistry({
        env: { DEEPSEEK_API_KEY: 'sk-deepseek-envkey' } as NodeJS.ProcessEnv,
      }),
      transport,
      sinks,
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        input: [{ type: 'message', role: 'user', content: 'hi' }],
      }),
    });
    // Read up to and including response.completed, then hang up.
    let seen = '';
    for await (const chunk of res.stream!) {
      seen += chunk;
      if (seen.includes('response.completed')) {
        break;
      }
    }
    expect(seen).toContain('response.completed');
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe('success');
    expect(events[0].provenance).toBe('observed');
  });
});

describe('client disconnect that aborts the upstream (Task 54.3)', () => {
  it('records the aborted upstream read as client_cancelled', async () => {
    const { gateway, events } = abortingHarness(upstreamFrames(true));
    const controller = new AbortController();
    const res = await gateway.handle({ ...request, signal: controller.signal });
    let seen = 0;
    await expect(
      (async () => {
        for await (const _ of res.stream!) {
          seen += 1;
          if (seen === 3) {
            controller.abort(); // the client's socket closed
          }
        }
      })(),
    ).rejects.toMatchObject({
      name: 'UpstreamStreamError',
      cause: expect.objectContaining({
        message: expect.stringMatching(/aborted/),
      }),
    });
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe('client_cancelled');
    expect(events[0].provenance).toBe('abort-estimated');
  });

  it('records a client gone before the first byte as client_cancelled', async () => {
    const { gateway, events } = abortingHarness(upstreamFrames(true));
    const controller = new AbortController();
    const res = await gateway.handle({ ...request, signal: controller.signal });
    controller.abort();
    const fakeRes = {
      writableEnded: false,
      end: () => undefined,
    } as unknown as ServerResponse;
    await writeResponse(fakeRes, res, controller.signal);
    expect(events).toHaveLength(1);
    expect(events[0].outcome).toBe('client_cancelled');
  });
});

describe('upstream stream failure accounting (Task 32.6)', () => {
  async function drain(stream: AsyncIterable<string>): Promise<void> {
    try {
      for await (const _ of stream) {
        // read everything the gateway relays
      }
    } catch {
      // writeResponse swallows this; the event is what matters here
    }
  }

  it('records a stream that broke mid-way as provider_stream_error', async () => {
    // Fails after message_start and the text delta, before message_delta.
    const { gateway, events } = harness(upstreamFrames(true), 3);
    const res = await gateway.handle(request);
    await drain(res.stream!);
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e.success).toBe(false);
    expect(e.outcome).toBe('provider_stream_error');
    expect(e.provenance).toBe('abort-estimated');
    expect(e.inputTokens).toBe(50);
    expect(e.outputTokens).toBe(
      Math.ceil(TEXT.length / DEFAULT_LIABILITY_SETTINGS.charsPerToken),
    );
  });

  it('records an in-stream Anthropic error event as provider_stream_error', async () => {
    const frames = upstreamFrames(true).slice(0, 3);
    frames.push(
      frame('error', {
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded' },
      }),
    );
    const { gateway, events } = harness(frames);
    const res = await gateway.handle(request);
    await drain(res.stream!);
    const [e] = events;
    expect(e.success).toBe(false);
    expect(e.outcome).toBe('provider_stream_error');
    expect(e.provenance).toBe('abort-estimated');
  });
});
