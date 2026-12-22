/**
 * Codex to Amazon Ergo through the Bedrock OpenAI-compatible relay (Task 39).
 *
 * The upstream fixtures are SYNTHESIZED from the documented OpenAI Responses
 * and Chat Completions wire formats, which Bedrock's /openai/v1 endpoint
 * implements. They are not recorded from Bedrock: no live call was made (no
 * approved content or spend limit yet). The owner's live run replaces them;
 * see docs/integrations/bedrock.md.
 */

import { describe, it, expect } from 'vitest';
import {
  createGateway,
  type GatewayResponse,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type {
  Transport,
  TransportOptions,
  TransportRequest,
} from '../../src/providers/types.js';

const env = {
  AWS_BEARER_TOKEN_BEDROCK: 'ABSK-test-key',
  OPENAI_API_KEY: 'sk-openai-envkey',
} as NodeJS.ProcessEnv;

const BASE = 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1';

// Fixture: a completed Responses object with reasoning, as Codex receives it.
const ergoResponse = JSON.stringify({
  id: 'resp_ergo_1',
  object: 'response',
  status: 'completed',
  model: 'us.amazon.ergo-1.0',
  output: [
    {
      type: 'reasoning',
      id: 'rs_1',
      summary: [],
      encrypted_content: 'ergo-enc-1',
    },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'done' }],
    },
  ],
  usage: {
    input_tokens: 1200,
    output_tokens: 300,
    input_tokens_details: { cached_tokens: 1000 },
    output_tokens_details: { reasoning_tokens: 200 },
  },
});

// Fixture: a Chat Completions answer with a tool call.
const ergoToolCall = JSON.stringify({
  id: 'chatcmpl-ergo',
  object: 'chat.completion',
  model: 'us.amazon.ergo-1.0',
  choices: [
    {
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'shell', arguments: '{"cmd":"ls"}' },
          },
        ],
      },
    },
  ],
  usage: { prompt_tokens: 50, completion_tokens: 20 },
});

function harness(
  respond: (
    req: TransportRequest,
    options?: TransportOptions,
  ) => Awaited<ReturnType<Transport>>,
) {
  const sent: TransportRequest[] = [];
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const transport: Transport = async (req, options) => {
    sent.push(req);
    return respond(req, options);
  };
  const gateway = createGateway({
    config: defaultConfig(),
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
  });
  return { gateway, sent, events };
}

/** A Codex-like Responses request, with Codex's own OpenAI credential. */
function codex(body: Record<string, unknown>, signal?: AbortSignal) {
  return {
    method: 'POST',
    url: '/v1/responses',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer sk-proj-codex-client-key',
    },
    body: JSON.stringify({
      model: 'ergo',
      input: [{ type: 'message', role: 'user', content: 'list files' }],
      include: ['reasoning.encrypted_content'],
      max_output_tokens: 8192,
      ...body,
    }),
    signal,
  };
}

async function drain(res: GatewayResponse): Promise<string> {
  let out = '';
  for await (const chunk of res.stream ?? []) {
    out += chunk;
  }
  return out;
}

describe('Codex Responses to Ergo', () => {
  it('reaches Ergo on Bedrock with store:false and correct usage', async () => {
    const { gateway, sent, events } = harness(() => ({
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-amzn-requestid': 'aws-1',
      },
      body: ergoResponse,
    }));
    const res = await gateway.handle(codex({ store: true }));
    expect(res.status).toBe(200);
    expect(res.body).toBe(ergoResponse);

    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`${BASE}/responses`);
    expect(sent[0].headers.authorization).toBe('Bearer ABSK-test-key');
    expect(JSON.stringify(sent[0])).not.toContain('sk-proj-codex-client-key');
    const body = JSON.parse(sent[0].body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'us.amazon.ergo-1.0', store: false });
    // The rewrite is declared, never silent.
    expect(res.headers['x-aipp-transform']).toContain('store');

    expect(events[0]).toMatchObject({
      provider: 'bedrock',
      routedModel: 'us.amazon.ergo-1.0',
      requestedModel: 'ergo',
      providerRequestId: 'aws-1',
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 1000,
      reasoningTokens: 200,
    });
    expect(events[0].routing.credentialClass).toBe('configured');
  });

  it("replays Ergo's own encrypted reasoning on the next turn", async () => {
    // Codex sends session_id, so the first turn records Ergo as the origin.
    // Without a session the issuer is unknown while OpenAI is possible too,
    // and the reasoning is stripped (Task 61.1, session-continuation tests).
    const { gateway, sent } = harness(() => ({
      status: 200,
      headers: {},
      body: ergoResponse,
    }));
    const inSession = (r: ReturnType<typeof codex>) => ({
      ...r,
      headers: { ...r.headers, session_id: 'codex-sess-ergo' },
    });
    await gateway.handle(inSession(codex({})));
    const res = await gateway.handle(
      inSession(
        codex({
          input: [
            { type: 'message', role: 'user', content: 'list files' },
            {
              type: 'reasoning',
              id: 'rs_1',
              summary: [],
              encrypted_content: 'ergo-enc-1',
            },
            { type: 'message', role: 'user', content: 'now delete tmp' },
          ],
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(sent[1].body).toContain('ergo-enc-1');
  });

  it('streams the Responses events through unchanged', async () => {
    const chunks = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_s"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"do"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_s","status":"completed","usage":{"input_tokens":10,"output_tokens":2,"input_tokens_details":{"cached_tokens":0}}}}\n\n',
    ];
    const { gateway, events } = harness((_req, options) => {
      expect(options?.stream).toBe(true);
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: '',
        stream: (async function* () {
          yield* chunks;
        })(),
      };
    });
    const res = await gateway.handle(codex({ stream: true }));
    expect(res.status).toBe(200);
    expect(await drain(res)).toBe(chunks.join(''));
    expect(events[0]).toMatchObject({
      provider: 'bedrock',
      inputTokens: 10,
      outputTokens: 2,
    });
  });

  it('records a malformed stream without usage as uncertain', async () => {
    const chunks = [
      'event: response.created\ndata: {"type":"response.created"}\n\n',
      'data: {not json\n\n',
    ];
    const { gateway, events } = harness(() => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: '',
      stream: (async function* () {
        yield* chunks;
      })(),
    }));
    const res = await gateway.handle(codex({ stream: true }));
    // Task 104: the stream ended without response.completed, so the client
    // is told it failed instead of being left with a stream that just stops.
    let out = '';
    await expect(
      (async () => {
        for await (const chunk of res.stream ?? []) {
          out += chunk;
        }
      })(),
    ).rejects.toMatchObject({ name: 'UpstreamStreamError' });
    expect(out.startsWith(chunks.join(''))).toBe(true);
    expect(out.slice(chunks.join('').length)).toMatch(
      /^event: response\.failed\n/,
    );
    expect(events[0].provider).toBe('bedrock');
    // No usage was reported: the event must not claim zero tokens.
    expect(events[0].inputTokens).toBeNull();
    expect(events[0].provenance).toBe('uncertain');
  });

  it('sends nothing for a client that cancelled before dispatch', async () => {
    const controller = new AbortController();
    controller.abort();
    const { gateway, sent, events } = harness(() => {
      throw new Error('aborted');
    });
    await gateway.handle(codex({}, controller.signal));
    expect(sent.length).toBeLessThanOrEqual(1);
    expect(events[0].outcome).toBe('client_cancelled');
  });

  it('relays a Bedrock throttling error as sent', async () => {
    const throttled =
      '{"error":{"message":"Too many requests","type":"ThrottlingException"}}';
    const { gateway } = harness(() => ({
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '3' },
      body: throttled,
    }));
    const res = await gateway.handle(codex({}));
    expect(res.status).toBe(429);
    expect(res.body).toBe(throttled);
    expect(res.headers['retry-after']).toBe('3');
  });
});

describe('Chat Completions to Ergo', () => {
  it('forwards a tool call verbatim', async () => {
    const { gateway, sent, events } = harness(() => ({
      status: 200,
      headers: {},
      body: ergoToolCall,
    }));
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'ergo-global',
        max_completion_tokens: 8192,
        messages: [{ role: 'user', content: 'list files' }],
        tools: [
          {
            type: 'function',
            function: { name: 'shell', parameters: { type: 'object' } },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe(ergoToolCall);
    expect(sent[0].url).toBe(`${BASE}/chat/completions`);
    expect(JSON.parse(sent[0].body ?? '{}')).not.toHaveProperty('store');
    expect(events[0]).toMatchObject({
      provider: 'bedrock',
      routedModel: 'global.amazon.ergo-1.0',
      inputTokens: 50,
      outputTokens: 20,
    });
  });
});
