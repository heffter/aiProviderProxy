/**
 * Claude on Bedrock and on Vertex through the gateway (Task 107).
 *
 * A Messages client asks for a Claude model on another platform. The
 * request must leave as that platform's call (URL, body, credential), the
 * answer must come back as Anthropic's own, and no client credential may
 * travel. The upstream is a fake transport; Bedrock's stream is built from
 * real event-stream frames.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayRequest,
  type GatewayResponse,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Config } from '../../src/config/index.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import { encodeEventStreamMessage } from '../../src/providers/bedrock/index.js';
import { GOOGLE_TOKEN_URL } from '../../src/providers/vertex/index.js';
import type {
  Transport,
  TransportOptions,
  TransportRequest,
  TransportResponse,
} from '../../src/providers/types.js';

const SUBSCRIPTION = 'sk-ant-oat01-client-subscription-token';
const BEDROCK_SONNET = 'us.anthropic.claude-sonnet-5-5';

let dir: string;
let googleFile: string;
let emptyHome: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-platforms-'));
  emptyHome = join(dir, 'home');
  googleFile = join(dir, 'sa.json');
  writeFileSync(
    googleFile,
    JSON.stringify({
      type: 'service_account',
      project_id: 'my-project-123',
      client_email: 'aipp@my-project-123.iam.gserviceaccount.com',
      private_key: generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      }).privateKey,
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const message = {
  id: 'msg_platform',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-5-5',
  content: [{ type: 'text', text: 'hello from another cloud' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 40 },
};

const streamEvents: Record<string, unknown>[] = [
  {
    type: 'message_start',
    message: {
      id: 'msg_stream',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [],
      usage: { input_tokens: 12, output_tokens: 1 },
    },
  },
  {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'streamed' },
  },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 7 },
  },
  {
    type: 'message_stop',
    'amazon-bedrock-invocationMetrics': { inputTokenCount: 12 },
  },
];

function frame(event: Record<string, unknown>): Uint8Array {
  return encodeEventStreamMessage(
    { ':message-type': 'event', ':event-type': 'chunk' },
    new TextEncoder().encode(
      JSON.stringify({
        bytes: Buffer.from(JSON.stringify(event)).toString('base64'),
      }),
    ),
  );
}

/** A Bedrock streaming answer: frames, then an optional exception. */
function bedrockStream(
  events: Record<string, unknown>[],
  exception?: string,
): TransportResponse {
  async function* bytes() {
    for (const e of events) {
      yield frame(e);
    }
    if (exception) {
      yield encodeEventStreamMessage(
        { ':message-type': 'exception', ':exception-type': exception },
        new TextEncoder().encode('{"message":"the model stopped"}'),
      );
    }
  }
  return {
    status: 200,
    headers: { 'content-type': 'application/vnd.amazon.eventstream' },
    body: '',
    bytes: bytes(),
  };
}

function sseOf(events: Record<string, unknown>[]): TransportResponse {
  async function* text() {
    for (const e of events) {
      yield `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`;
    }
  }
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: '',
    stream: text(),
  };
}

interface Sent {
  request: TransportRequest;
  options?: TransportOptions;
}

function harness(
  answer: (req: TransportRequest) => TransportResponse | Error,
  options: {
    env?: NodeJS.ProcessEnv;
    config?: (config: Config) => void;
  } = {},
) {
  const sent: Sent[] = [];
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const transport: Transport = async (request, opts) => {
    sent.push({ request, options: opts });
    if (request.url === GOOGLE_TOKEN_URL) {
      return {
        status: 200,
        headers: {},
        body: '{"access_token":"ya29.gateway-token","expires_in":3600}',
      };
    }
    const result = answer(request);
    if (result instanceof Error) {
      throw result;
    }
    return result;
  };
  const config = defaultConfig();
  config.providers.vertex = {
    ...config.providers.vertex,
    credentialsFile: googleFile,
  } as never;
  options.config?.(config);
  const env = options.env ?? {
    ANTHROPIC_API_KEY: 'sk-ant-api03-gateway-key',
    AWS_BEARER_TOKEN_BEDROCK: 'ABSK-gateway-key',
    HOME: emptyHome,
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({
      env: env as NodeJS.ProcessEnv,
      providers: config.providers as never,
    }),
    transport,
    sinks,
    outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
    sleep: async () => undefined,
  });
  /** The calls to the model, without the token exchange. */
  const calls = () => sent.filter((s) => s.request.url !== GOOGLE_TOKEN_URL);
  return { gateway, sent, calls, events };
}

function messages(
  model: string,
  over: { stream?: boolean; headers?: Record<string, string> } = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...over.headers,
    },
    body: JSON.stringify({
      model,
      max_tokens: 128,
      ...(over.stream ? { stream: true } : {}),
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };
}

async function read(res: GatewayResponse): Promise<string> {
  let out = res.body;
  for await (const chunk of res.stream ?? []) {
    out += chunk;
  }
  return out;
}

const everything = (s: Sent) =>
  `${s.request.url} ${Object.entries(s.request.headers).flat().join(' ')} ${s.request.body ?? ''}`;

describe('Claude on Bedrock', () => {
  it('sends InvokeModel and relays the Anthropic answer', async () => {
    const h = harness(() => ({
      status: 200,
      headers: { 'x-amzn-requestid': 'aws-req-7' },
      body: JSON.stringify(message),
    }));
    const res = await h.gateway.handle(messages(BEDROCK_SONNET));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(message);

    expect(h.calls()).toHaveLength(1);
    const { request } = h.calls()[0];
    expect(request.url).toBe(
      `https://bedrock-runtime.us-east-1.amazonaws.com/model/${BEDROCK_SONNET}/invoke`,
    );
    expect(JSON.parse(request.body ?? '')).toEqual({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(request.headers.authorization).toBe('Bearer ABSK-gateway-key');

    // What changed in the body is declared, as on every native route.
    expect(res.headers['x-aipp-transform']).toContain('anthropic_version');
    expect(res.headers['x-aipp-transform']).toContain('model');
    expect(res.headers['request-id']).toBe('aws-req-7');
    // AWS's own headers are not passed off as Anthropic's.
    expect(res.headers['x-amzn-requestid']).toBeUndefined();

    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      provider: 'bedrock',
      routedModel: BEDROCK_SONNET,
      outcome: 'success',
      inputTokens: 12,
      outputTokens: 5,
      cacheReadTokens: 40,
      providerRequestId: 'aws-req-7',
    });
    expect(h.events[0].upstreamProtocol).toBe('anthropic');
  });

  it('turns the event stream into Anthropic server-sent events', async () => {
    const h = harness(() => bedrockStream(streamEvents));
    const res = await h.gateway.handle(
      messages(BEDROCK_SONNET, { stream: true }),
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const body = await read(res);

    const { request, options } = h.calls()[0];
    expect(request.url.endsWith('/invoke-with-response-stream')).toBe(true);
    expect(JSON.parse(request.body ?? '').stream).toBeUndefined();
    expect(options?.stream).toBe(true);
    expect(options?.byteStreamType).toBe('application/vnd.amazon.eventstream');

    const names = [...body.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(names).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(body).toContain('"text":"streamed"');
    expect(body).not.toContain('amazon-bedrock-invocationMetrics');
    expect(h.events[0]).toMatchObject({
      provider: 'bedrock',
      outcome: 'success',
      inputTokens: 12,
      outputTokens: 7,
    });
  });

  it('reports a stream that Bedrock ends with an exception as failed', async () => {
    const h = harness(() =>
      bedrockStream(streamEvents.slice(0, 3), 'modelStreamErrorException'),
    );
    const res = await h.gateway.handle(
      messages(BEDROCK_SONNET, { stream: true }),
    );
    const body = await read(res).catch((e: Error) => `threw: ${e.message}`);
    expect(body).toContain('event: error');
    expect(body).not.toContain('event: message_stop');
    expect(h.events[0].outcome).not.toBe('success');
  });

  it('answers a Bedrock error in the Anthropic error format', async () => {
    const h = harness(() => ({
      status: 429,
      headers: {
        'x-amzn-errortype': 'ThrottlingException',
        'retry-after': '4',
      },
      body: '{"message":"Too many requests, please wait before trying again."}',
    }));
    const res = await h.gateway.handle(messages(BEDROCK_SONNET));
    expect(res.status).toBe(429);
    expect(JSON.parse(res.body)).toMatchObject({
      type: 'error',
      error: { type: 'rate_limit_error' },
    });
    expect(res.headers['retry-after']).toBe('4');
    expect(res.headers['x-amzn-errortype']).toBeUndefined();
    expect(h.events[0]).toMatchObject({
      provider: 'bedrock',
      outcome: 'provider_rate_limited',
    });
  });

  it('never sends the client credential to AWS', async () => {
    const h = harness(() => ({
      status: 200,
      headers: {},
      body: JSON.stringify(message),
    }));
    const variants: Record<string, string>[] = [
      {
        authorization: `Bearer ${SUBSCRIPTION}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      { 'x-api-key': 'sk-ant-api03-client-own-key' },
    ];
    for (const headers of variants) {
      const res = await h.gateway.handle(messages(BEDROCK_SONNET, { headers }));
      expect(res.status).toBe(200);
    }
    expect(h.calls()).toHaveLength(2);
    for (const call of h.calls()) {
      expect(everything(call)).not.toContain('sk-ant-');
      expect(everything(call)).not.toContain('oauth-2025-04-20');
      expect(call.request.headers.authorization).toBe(
        'Bearer ABSK-gateway-key',
      );
      expect(call.request.url).toContain('amazonaws.com');
    }
    expect(h.events.map((e) => e.routing.credentialClass)).toEqual([
      'configured',
      'configured',
    ]);
  });

  it('signs with SigV4 when only AWS keys are configured', async () => {
    const h = harness(
      () => ({ status: 200, headers: {}, body: JSON.stringify(message) }),
      {
        env: {
          AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE',
          AWS_SECRET_ACCESS_KEY: 'example-secret',
          HOME: emptyHome,
        },
      },
    );
    const res = await h.gateway.handle(messages(BEDROCK_SONNET));
    expect(res.status).toBe(200);
    const { request } = h.calls()[0];
    expect(request.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request, /,
    );
    expect(everything(h.calls()[0])).not.toContain('example-secret');
  });

  it('sends nothing when no AWS credential can be found', async () => {
    const h = harness(
      () => ({ status: 200, headers: {}, body: JSON.stringify(message) }),
      {
        env: {
          HOME: emptyHome,
          USERPROFILE: emptyHome,
          AWS_SHARED_CREDENTIALS_FILE: join(dir, 'no-such-file'),
        },
      },
    );
    const res = await h.gateway.handle(messages(BEDROCK_SONNET));
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).error.type).toBe('authentication_error');
    expect(h.sent).toHaveLength(0);
    expect(h.events[0].outcome).toBe('provider_auth_error');
  });

  it('serves a request that Anthropic refused as overloaded', async () => {
    const h = harness(
      (req) =>
        req.url.includes('api.anthropic.com')
          ? {
              status: 529,
              headers: {},
              body: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
            }
          : { status: 200, headers: {}, body: JSON.stringify(message) },
      {
        config: (config) => {
          config.routing.mode = 'cascade';
          (config.routing.cascade as Record<string, unknown>).models = [
            'claude-sonnet-5-5',
            BEDROCK_SONNET,
          ];
        },
      },
    );
    const res = await h.gateway.handle(messages('claude-sonnet-5-5'));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(message);
    expect(h.calls().map((c) => new URL(c.request.url).host)).toEqual([
      'api.anthropic.com',
      'bedrock-runtime.us-east-1.amazonaws.com',
    ]);
    // Anthropic got the gateway's Anthropic key; AWS got only its own.
    expect(h.calls()[0].request.headers['x-api-key']).toBe(
      'sk-ant-api03-gateway-key',
    );
    expect(everything(h.calls()[1])).not.toContain('sk-ant-');
    expect(h.events[0]).toMatchObject({ provider: 'bedrock' });
    expect(h.events[0].routing.fallbackFrom).toBe('claude-sonnet-5-5');
  });
});

describe('Claude on Vertex', () => {
  const allowVertex = (config: Config) => {
    attestNoTraining(config);
  };

  it('is refused until its content-use policy is stated', async () => {
    const h = harness(() => ({
      status: 200,
      headers: {},
      body: JSON.stringify(message),
    }));
    const res = await h.gateway.handle(messages('vertex/claude-sonnet-5-5'));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.sent).toHaveLength(0);
  });

  it('fetches a Google token and sends rawPredict', async () => {
    const h = harness(
      () => ({ status: 200, headers: {}, body: JSON.stringify(message) }),
      { config: allowVertex },
    );
    const res = await h.gateway.handle(
      messages('vertex/claude-sonnet-5-5', {
        headers: {
          authorization: `Bearer ${SUBSCRIPTION}`,
          'anthropic-beta': 'oauth-2025-04-20,context-1m-2025-08-07',
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(message);

    expect(h.sent[0].request.url).toBe(GOOGLE_TOKEN_URL);
    const { request } = h.calls()[0];
    expect(request.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-project-123/' +
        'locations/global/publishers/anthropic/models/claude-sonnet-5-5:rawPredict',
    );
    expect(JSON.parse(request.body ?? '')).toEqual({
      anthropic_version: 'vertex-2023-10-16',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(request.headers.authorization).toBe('Bearer ya29.gateway-token');
    expect(request.headers['anthropic-beta']).toBe('context-1m-2025-08-07');
    expect(everything(h.calls()[0])).not.toContain('sk-ant-');
    expect(h.events[0]).toMatchObject({
      provider: 'vertex',
      routedModel: 'claude-sonnet-5-5',
      inputTokens: 12,
      outputTokens: 5,
    });

    // The token is reused by the next request.
    await h.gateway.handle(messages('vertex/claude-sonnet-5-5'));
    expect(
      h.sent.filter((s) => s.request.url === GOOGLE_TOKEN_URL),
    ).toHaveLength(1);
  });

  it('relays the stream, which is already Anthropic server-sent events', async () => {
    const events = streamEvents.map((e) =>
      e.type === 'message_stop' ? { type: 'message_stop' } : e,
    );
    const h = harness(() => sseOf(events), { config: allowVertex });
    const res = await h.gateway.handle(
      messages('vertex/claude-sonnet-5-5', { stream: true }),
    );
    const body = await read(res);
    expect(h.calls()[0].request.url.endsWith(':streamRawPredict')).toBe(true);
    expect(JSON.parse(h.calls()[0].request.body ?? '').stream).toBe(true);
    expect(body).toContain('event: message_stop');
    expect(body).toContain('"text":"streamed"');
    expect(h.events[0]).toMatchObject({
      provider: 'vertex',
      outcome: 'success',
      outputTokens: 7,
    });
  });

  it("answers Google's quota error in the Anthropic error format", async () => {
    const h = harness(
      () => ({
        status: 429,
        headers: {},
        body: '{"error":{"code":429,"message":"Resource exhausted, please try again later.","status":"RESOURCE_EXHAUSTED"}}',
      }),
      { config: allowVertex },
    );
    const res = await h.gateway.handle(messages('vertex/claude-sonnet-5-5'));
    expect(res.status).toBe(429);
    expect(JSON.parse(res.body)).toMatchObject({
      type: 'error',
      error: { type: 'rate_limit_error' },
    });
    expect(res.body).toContain('Resource exhausted');
  });

  it('sends nothing to the model when the token exchange fails', async () => {
    const h = harness(
      () => ({ status: 200, headers: {}, body: JSON.stringify(message) }),
      {
        config: (config) => {
          allowVertex(config);
          (config.providers.vertex as Record<string, unknown>).credentialsFile =
            join(dir, 'missing.json');
          (config.providers.vertex as Record<string, unknown>).project =
            'my-project-123';
        },
      },
    );
    const res = await h.gateway.handle(messages('vertex/claude-sonnet-5-5'));
    expect(res.status).toBe(401);
    expect(h.sent).toHaveLength(0);
    expect(h.events[0].outcome).toBe('provider_auth_error');
  });
});

describe('the route preview', () => {
  it('shows a Bedrock Claude hop as native, with what the body changes', () => {
    const h = harness(() => new Error('the preview sends nothing'));
    const preview = h.gateway.explain({
      surface: 'anthropic_messages',
      body: {
        model: BEDROCK_SONNET,
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(preview?.hops[0]).toMatchObject({
      provider: 'bedrock',
      model: BEDROCK_SONNET,
      native: true,
      credentialClass: 'configured',
    });
    expect(preview?.hops[0].transforms).toContain('anthropic_version');
    expect(preview?.hops[0].transforms.join(' ')).not.toContain('protocol(');
    expect(h.sent).toHaveLength(0);
  });

  it('still shows Ergo on Bedrock as a translated hop', () => {
    const h = harness(() => new Error('the preview sends nothing'));
    const preview = h.gateway.explain({
      surface: 'anthropic_messages',
      body: {
        model: 'ergo',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(preview?.hops[0]).toMatchObject({
      provider: 'bedrock',
      native: false,
    });
    expect(preview?.hops[0].transforms.join(' ')).toContain('protocol(');
  });
});

describe('a conversation with signed thinking that moves to another platform', () => {
  // A second turn: the first answer, with its signed thinking block, came
  // from Anthropic itself.
  const secondTurn = (): GatewayRequest => ({
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: BEDROCK_SONNET,
      max_tokens: 128,
      messages: [
        { role: 'user', content: 'first' },
        {
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: 'let me think',
              signature: 'sig-issued-by-anthropic',
            },
            { type: 'text', text: 'answer' },
          ],
        },
        { role: 'user', content: 'second' },
      ],
    }),
  });
  const ok = (): TransportResponse => ({
    status: 200,
    headers: {},
    body: JSON.stringify(message),
  });

  it('is refused under the reject policy, with nothing sent', async () => {
    const h = harness(ok, {
      config: (config) => {
        config.routing.continuation.onBoundState = 'reject';
      },
    });
    const res = await h.gateway.handle(secondTurn());
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body).toContain('signed thinking');
    expect(h.sent).toHaveLength(0);
  });

  it('drops the block and says so under the transform policy', async () => {
    const h = harness(ok, {
      config: (config) => {
        config.routing.continuation.onBoundState = 'transform';
      },
    });
    const res = await h.gateway.handle(secondTurn());
    expect(res.status).toBe(200);
    const sentBody = h.calls()[0].request.body ?? '';
    expect(sentBody).not.toContain('sig-issued-by-anthropic');
    expect(sentBody).not.toContain('let me think');
    expect(sentBody).toContain('"text":"answer"');
    expect(res.headers['x-aipp-transform']).toContain('thinking');
  });
});

describe('Claude on Bedrock for a chat client (Task 144)', () => {
  const chat = (stream: boolean): GatewayRequest => ({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: `bedrock/${BEDROCK_SONNET}`,
      max_tokens: 16,
      stream,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  const attested = {
    config: (config: Config) => void attestNoTraining(config),
  };

  it('asks for the model in its own format and answers as a chat', async () => {
    const { gateway, calls, events } = harness(
      () => ({ status: 200, headers: {}, body: JSON.stringify(message) }),
      attested,
    );
    const res = await gateway.handle(chat(false));
    expect(res.status).toBe(200);
    expect(calls()[0].request.url).toMatch(/\/model\/.*claude.*\/invoke$/);
    expect(calls()[0].request.url).not.toContain('chat/completions');
    const body = JSON.parse(res.body) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(body.choices[0].message.content).toBe('hello from another cloud');
    expect(events[0].inputTokens).toBe(12);
    expect(events[0].cacheReadTokens).toBe(40);
  });

  it('streams it too', async () => {
    const { gateway, calls } = harness(
      () => bedrockStream(streamEvents),
      attested,
    );
    const res = await gateway.handle(chat(true));
    let text = '';
    for await (const chunk of res.stream ?? []) {
      text += chunk;
    }
    expect(calls()[0].request.url).toContain('invoke-with-response-stream');
    expect(text).toContain('streamed');
    expect(text).toContain('[DONE]');
  });

  it('is no route for the Responses surface', async () => {
    const { gateway, calls } = harness(() => new Error('called'), attested);
    const res = await gateway.handle({
      ...chat(false),
      url: '/v1/responses',
      body: JSON.stringify({ model: `bedrock/${BEDROCK_SONNET}`, input: 'hi' }),
    });
    expect(res.status).toBe(400);
    expect(calls()).toHaveLength(0);
  });
});
