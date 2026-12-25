/**
 * Native route fidelity (Task 35; PRD v2.3 6.1).
 *
 * Acceptance: bodies with unknown fields, odd key order and whitespace arrive
 * upstream byte-identical on an untransformed route; every transformed route
 * carries x-aipp-transform. Upstream errors and approved rate-limit headers
 * are relayed on native routes. Outbound bytes are captured at the transport,
 * the last step before the network.
 */

import { describe, it, expect } from 'vitest';
import {
  createGateway,
  surfaceErrorBody,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import {
  jsonEqual,
  nativeBody,
  relayedHeaders,
  TRANSFORM_HEADER,
  repeatsField,
} from '../../src/gateway/native-fidelity.js';
import { buildFixture } from '../fixtures/tools/recorder.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;

const anthropicOk = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});
const chatOk = JSON.stringify({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'ok' },
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});
const responsesOk = JSON.stringify({
  id: 'resp_1',
  object: 'response',
  status: 'completed',
  output: [],
  usage: { input_tokens: 3, output_tokens: 1 },
});

function okFor(url: string): string {
  if (url.includes('/responses')) return responsesOk;
  if (url.includes('/chat/completions')) return chatOk;
  if (url.includes('count_tokens')) return '{"input_tokens":3}';
  return anthropicOk;
}

function harness(
  respond: (req: TransportRequest) => {
    status: number;
    headers?: Record<string, string>;
    body?: string;
  } = () => ({ status: 200 }),
  config: Config = attestNoTraining(allowChinaHosted(defaultConfig())),
) {
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    const r = respond(req);
    return {
      status: r.status,
      headers: r.headers ?? {},
      body: r.body ?? okFor(req.url),
    };
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
  });
  return { gateway, sent };
}

function post(url: string, body: string): GatewayRequest {
  return {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    body,
  };
}

// Unknown fields, odd key order, odd whitespace and a number spelling that a
// re-serialization would change (2.50 -> 2.5).
const odd = (model: string, rest: string) =>
  `{ "zzz_unknown" : {"b":1, "a":[1, 2.50]},\n\t"model":"${model}",${rest} }`;

const SURFACES = [
  {
    name: 'messages',
    url: '/v1/messages',
    body: odd(
      'claude-haiku-4-5',
      ' "max_tokens":64 , "messages":[{"role":"user","content":"hi"}]',
    ),
  },
  {
    name: 'count_tokens',
    url: '/v1/messages/count_tokens',
    body: odd(
      'claude-haiku-4-5',
      '"messages":[{"role":"user","content":"hi"}]',
    ),
  },
  {
    name: 'responses',
    url: '/v1/responses',
    body: odd('gpt-4o', '  "input":"hi"'),
  },
  {
    name: 'chat',
    url: '/v1/chat/completions',
    body: odd('gpt-4o', '"messages":[{"role":"user","content":"hi"}]'),
  },
];

describe('byte preservation on untransformed native routes', () => {
  it.each(SURFACES)('$name forwards the client bytes unchanged', async (s) => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(post(s.url, s.body));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toBe(s.body);
    expect(res.headers[TRANSFORM_HEADER]).toBeUndefined();

    // The recorder's raw-byte mode proves the same without storing content.
    const fixture = buildFixture({
      route: s.url,
      request: { method: 'POST', url: s.url },
      bytes: { inbound: s.body, outbound: sent[0].body },
    });
    expect(fixture.bytes?.identical).toBe(true);
    expect(JSON.stringify(fixture)).not.toContain('zzz_unknown');
  });
});

describe('declared transformations', () => {
  it('an alias rewrite is sent re-serialized and declared', async () => {
    const { gateway, sent } = harness();
    const body = odd(
      'sonnet',
      '"max_tokens":64,"messages":[{"role":"user","content":"hi"}]',
    );
    const res = await gateway.handle(post('/v1/messages', body));
    expect(res.status).toBe(200);
    expect(sent[0].body).not.toBe(body);
    expect(JSON.parse(sent[0].body ?? '')).toMatchObject({
      model: 'claude-sonnet-4-6',
      zzz_unknown: { b: 1, a: [1, 2.5] },
    });
    expect(res.headers[TRANSFORM_HEADER]).toBe('model(alias)');
    const fixture = buildFixture({
      route: '/v1/messages',
      request: { method: 'POST', url: '/v1/messages' },
      bytes: { inbound: body, outbound: sent[0].body },
    });
    expect(fixture.bytes?.identical).toBe(false);
  });

  it('a translated route always declares the protocol change', async () => {
    const { gateway } = harness();
    const res = await gateway.handle(
      post(
        '/v1/messages',
        JSON.stringify({
          model: 'glm-5.2',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(anthropic->openai_chat)',
    );
  });

  it('a translated route declares images moved out of a tool result (Task 97)', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post(
        '/v1/messages',
        JSON.stringify({
          model: 'glm-5.2',
          max_tokens: 64,
          messages: [
            { role: 'user', content: 'look' },
            {
              role: 'assistant',
              content: [
                { type: 'tool_use', id: 'toolu_1', name: 'Shot', input: {} },
              ],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'toolu_1',
                  content: [
                    {
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: 'image/png',
                        data: 'QUJD',
                      },
                    },
                  ],
                },
                { type: 'text', text: 'describe it' },
              ],
            },
          ],
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(anthropic->openai_chat), tool_result_images(moved)',
    );
    const roles = (
      JSON.parse(sent[0].body ?? '{}') as { messages: { role: string }[] }
    ).messages.map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'user']);
  });

  const searching = (model: string) =>
    JSON.stringify({
      model,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'search the web' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    });

  it('refuses an Anthropic server tool on a translated route (Task 97)', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post('/v1/messages', searching('glm-5.2')),
    );
    expect(res.status).toBe(400);
    expect(res.body).toContain('web_search_20250305');
    expect(res.body).toContain('aipp never emulates them');
    // Not a continuation problem: the advice for those would mislead.
    expect(res.body).not.toContain('onBoundState');
    expect(sent).toHaveLength(0);
  });

  it('still sends an Anthropic server tool to Anthropic, untouched', async () => {
    const { gateway, sent } = harness();
    const body = searching('claude-haiku-4-5');
    const res = await gateway.handle(post('/v1/messages', body));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toBe(body);
  });

  it('never falls back from Anthropic to a translated hop with one', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'claude-haiku-4-5',
      'glm-5.2',
    ];
    const { gateway, sent } = harness(
      (req) =>
        req.url.includes('anthropic.com')
          ? { status: 429, body: '{}' }
          : { status: 200 },
      config,
    );
    const res = await gateway.handle(
      post('/v1/messages', searching('claude-haiku-4-5')),
    );
    expect(res.status).toBe(429);
    expect(sent.every((r) => r.url.includes('anthropic.com'))).toBe(true);
  });

  it('a fallback hop declares the model change with its trigger', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'claude-haiku-4-5',
      'glm-5.2',
    ];
    const { gateway } = harness(
      (req) =>
        req.url.includes('anthropic.com')
          ? { status: 429, body: '{}' }
          : { status: 200 },
      config,
    );
    const res = await gateway.handle(
      post(
        '/v1/messages',
        JSON.stringify({
          model: 'claude-haiku-4-5',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(anthropic->openai_chat)',
    );
  });
});

describe('Responses requests newer than this gateway (Task 99)', () => {
  const newer = (model: string) =>
    `{"model":"${model}","reasoning":{"effort":"xhigh"},` +
    '"tools":[{"type":"custom","name":"apply_patch"}],' +
    '"input":[{"role":"user","content":"patch it"},' +
    '{"type":"custom_tool_call","call_id":"c1","name":"apply_patch","input":"x"},' +
    '{"type":"custom_tool_call_output","call_id":"c1","output":"ok"}]}';

  it('reach a native OpenAI route byte for byte', async () => {
    const { gateway, sent } = harness();
    const body = newer('gpt-4o');
    const res = await gateway.handle(post('/v1/responses', body));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toBe(body);
  });

  it('are refused on a translated route, naming what cannot be translated', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(post('/v1/responses', newer('glm-5.2')));
    expect(res.status).toBe(400);
    const error = (JSON.parse(res.body) as { error: Record<string, string> })
      .error;
    expect(error.code).toBe('unsupported_on_translated_route');
    expect(error.message).toContain('reasoning effort "xhigh"');
    expect(error.message).toContain('tool type "custom"');
    expect(error.message).toContain('input item type "custom_tool_call"');
    expect(sent).toHaveLength(0);
  });

  it('a schema and a PDF reach an OpenAI model behind the Responses API (Task 125)', async () => {
    const { gateway, sent } = harness();
    const schema = { type: 'object', properties: { a: { type: 'string' } } };
    const res = await gateway.handle(
      post(
        '/v1/messages',
        JSON.stringify({
          model: 'gpt-6.2-sol',
          max_tokens: 50,
          output_config: { format: { type: 'json_schema', schema } },
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'document',
                  title: 'a.pdf',
                  source: {
                    type: 'base64',
                    media_type: 'application/pdf',
                    data: 'JVBERg==',
                  },
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(sent[0].url).toContain('/responses');
    const body = JSON.parse(sent[0].body ?? '{}') as Record<string, unknown>;
    expect(body.text).toEqual({
      format: { type: 'json_schema', name: 'response', schema },
    });
    expect(body.input).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'input_file',
            filename: 'a.pdf',
            file_data: 'data:application/pdf;base64,JVBERg==',
          },
        ],
      },
    ]);
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(anthropic->openai_responses)',
    );
  });

  it('a translated Responses route declares what it left out', async () => {
    const { gateway } = harness();
    const res = await gateway.handle(
      post(
        '/v1/responses',
        JSON.stringify({
          model: 'glm-5.2',
          input: 'hi',
          // Z.ai's endpoint takes no schema, only plain JSON mode.
          text: { format: { type: 'json_schema', name: 'a', schema: {} } },
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(openai_responses->openai_chat), text.format(dropped)',
    );
  });
});

describe('a thinking request on a translated Messages route (Task 101)', () => {
  const ask = (thinking: unknown, model = 'glm-5.2') =>
    post(
      '/v1/messages',
      JSON.stringify({
        model,
        max_tokens: 4096,
        ...(thinking === undefined ? {} : { thinking }),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );

  it('is mapped for GLM when it carries a budget, and not declared', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      ask({ type: 'enabled', budget_tokens: 2000 }),
    );
    expect(JSON.parse(sent[0].body ?? '{}')).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'low',
    });
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(anthropic->openai_chat)',
    );
  });

  it('is declared when no control of the provider stands for it', async () => {
    const { gateway, sent } = harness();
    // Adaptive thinking has no GLM mapping.
    const res = await gateway.handle(ask({ type: 'adaptive' }));
    expect(sent[0].body).not.toContain('thinking');
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(anthropic->openai_chat), thinking_control(dropped)',
    );
  });

  it('declares nothing when thinking is off or absent', async () => {
    for (const thinking of [undefined, { type: 'disabled' }]) {
      const { gateway } = harness();
      const res = await gateway.handle(ask(thinking));
      expect(res.headers[TRANSFORM_HEADER]).toBe(
        'protocol(anthropic->openai_chat)',
      );
    }
  });
});

describe('a Responses request for a Claude model (Task 100)', () => {
  const body = JSON.stringify({ model: 'claude-haiku-4-5', input: 'hi' });

  it('is refused: before, a chat-shaped body went to /v1/messages', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(post('/v1/responses', body));
    expect(res.status).toBe(400);
    const error = (JSON.parse(res.body) as { error: Record<string, string> })
      .error;
    expect(error.code).toBe('unsupported_on_translated_route');
    expect(error.message).toContain(
      'anthropic cannot serve /v1/responses (no translation to the Messages API)',
    );
    expect(error.message).toContain('/v1/chat/completions');
    // Nothing reaches Anthropic in a shape it does not speak.
    expect(sent).toHaveLength(0);
  });

  it('goes to the next model of a cascade that can serve the surface', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'claude-haiku-4-5',
      'glm-5.2',
    ];
    const { gateway, sent } = harness(undefined, config);
    const res = await gateway.handle(post('/v1/responses', body));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).not.toContain('anthropic.com');
    expect(res.headers[TRANSFORM_HEADER]).toContain(
      'protocol(openai_responses->openai_chat)',
    );
  });
});

describe('thinking nobody signed, replayed by the client (Task 100)', () => {
  const history = (model: string) =>
    JSON.stringify({
      model,
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'reasoning from a chat upstream' },
            { type: 'text', text: 'hello' },
          ],
        },
        { role: 'user', content: 'again' },
      ],
    });

  it('is removed before a native Anthropic hop, and declared', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post('/v1/messages', history('claude-haiku-4-5')),
    );
    expect(res.status).toBe(200);
    const forwarded = JSON.parse(sent[0].body ?? '{}') as {
      messages: Array<{ content: unknown }>;
    };
    expect(forwarded.messages[1].content).toEqual([
      { type: 'text', text: 'hello' },
    ]);
    expect(sent[0].body).not.toContain('signature');
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'messages(continuation), unsigned_thinking(dropped)',
    );
  });

  it('is declared on a translated hop too', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(post('/v1/messages', history('glm-5.2')));
    expect(res.status).toBe(200);
    expect(sent[0].body).not.toContain('reasoning from a chat upstream');
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(anthropic->openai_chat), unsigned_thinking(dropped)',
    );
  });
});

describe('chat requests on an Anthropic route (Task 99)', () => {
  const chat = (extra: Record<string, unknown>) =>
    JSON.stringify({
      model: 'claude-haiku-4-5',
      messages: [{ role: 'user', content: 'hi' }],
      ...extra,
    });

  it('applies the configured default cap and declares it', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.protocols.chatDefaultMaxTokens = 12000;
    const { gateway, sent } = harness(undefined, config);
    const res = await gateway.handle(post('/v1/chat/completions', chat({})));
    expect(res.status).toBe(200);
    expect(
      (JSON.parse(sent[0].body ?? '{}') as { max_tokens: number }).max_tokens,
    ).toBe(12000);
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(openai_chat->anthropic), max_tokens(default)',
    );
  });

  it('honours max_completion_tokens and declares dropped controls', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post(
        '/v1/chat/completions',
        chat({
          max_completion_tokens: 9000,
          response_format: { type: 'json_object' },
        }),
      ),
    );
    expect(
      (JSON.parse(sent[0].body ?? '{}') as { max_tokens: number }).max_tokens,
    ).toBe(9000);
    expect(res.headers[TRANSFORM_HEADER]).toBe(
      'protocol(openai_chat->anthropic), response_format(dropped)',
    );
  });
});

describe('errors before a surface handler runs (Task 99)', () => {
  const get = (url: string): GatewayRequest => ({
    method: 'GET',
    url,
    headers: {},
    body: '',
  });

  it('an unknown OpenAI-style path answers in the OpenAI envelope', async () => {
    const { gateway } = harness();
    const res = await gateway.handle(get('/v1/chat/nope'));
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      error: {
        message: 'No route for GET /v1/chat/nope',
        type: 'not_found_error',
        param: null,
        code: null,
      },
    });
  });

  it('any other unknown path keeps the Anthropic envelope', async () => {
    const { gateway } = harness();
    const res = await gateway.handle(get('/v1/nope'));
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      type: 'error',
      error: { type: 'not_found_error', message: 'No route for GET /v1/nope' },
    });
  });

  it('picks the envelope by path for a body that is too large', () => {
    const openai = JSON.parse(
      surfaceErrorBody('/v1/responses', 'invalid_request_error', 'too large'),
    ) as { type?: string; error: { type: string; code: null } };
    expect(openai.type).toBeUndefined();
    expect(openai.error).toMatchObject({
      type: 'invalid_request_error',
      code: null,
    });
    const anthropic = JSON.parse(
      surfaceErrorBody('/v1/messages', 'invalid_request_error', 'too large'),
    ) as { type: string };
    expect(anthropic.type).toBe('error');
    // The Codex pass-through speaks the OpenAI dialect too.
    expect(
      (
        JSON.parse(
          surfaceErrorBody(
            '/backend-api/codex/responses',
            'invalid_request_error',
            'x',
          ),
        ) as { type?: string }
      ).type,
    ).toBeUndefined();
  });
});

describe('upstream error and header relay on native routes', () => {
  const limits = {
    'anthropic-ratelimit-requests-remaining': '7',
    'x-ratelimit-remaining-tokens': '900',
    'retry-after': '12',
    'set-cookie': 'session=secret',
    'x-internal-routing': 'node-3',
  };

  it.each([
    {
      name: 'messages',
      url: '/v1/messages',
      body: SURFACES[0].body,
      error:
        '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}',
    },
    {
      name: 'responses',
      url: '/v1/responses',
      body: SURFACES[2].body,
      error:
        '{"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"quota"}}',
    },
    {
      name: 'chat',
      url: '/v1/chat/completions',
      body: SURFACES[3].body,
      error:
        '{"error":{"type":"insufficient_quota","code":"insufficient_quota","message":"quota"}}',
    },
  ])('$name relays status, body and allowlisted headers', async (s) => {
    const { gateway } = harness(() => ({
      status: 429,
      headers: { ...limits, 'content-type': 'application/json' },
      body: s.error,
    }));
    const res = await gateway.handle(post(s.url, s.body));
    expect(res.status).toBe(429);
    expect(res.body).toBe(s.error);
    expect(res.headers['retry-after']).toBe('12');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['x-internal-routing']).toBeUndefined();
  });

  it('redacts a credential the provider echoes in its error', async () => {
    const key = 'sk-ant-api03-OPERATORKEY0123456789';
    const { gateway } = harness(() => ({
      status: 401,
      body: JSON.stringify({
        type: 'error',
        error: {
          type: 'authentication_error',
          message: `invalid x-api-key ${key}`,
        },
      }),
    }));
    const res = await gateway.handle(post('/v1/messages', SURFACES[0].body));
    expect(res.status).toBe(401);
    expect(res.body).not.toContain(key);
    // Still the provider's own JSON error, only the secret replaced.
    expect(JSON.parse(res.body)).toMatchObject({
      error: { type: 'authentication_error' },
    });
  });

  it('relays rate-limit headers on a native success', async () => {
    const { gateway } = harness(() => ({ status: 200, headers: limits }));
    const res = await gateway.handle(post('/v1/messages', SURFACES[0].body));
    expect(res.status).toBe(200);
    expect(res.headers['anthropic-ratelimit-requests-remaining']).toBe('7');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['content-type']).toBe('application/json');
  });

  it('keeps the gateway envelope on a translated route', async () => {
    const { gateway } = harness(() => ({
      status: 400,
      body: '{"error":{"message":"zai says no","code":"1214"}}',
    }));
    const res = await gateway.handle(
      post(
        '/v1/messages',
        JSON.stringify({
          model: 'glm-5.2',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ),
    );
    // The gateway's envelope, in the client's protocol; the provider's own
    // body is not relayed, only its message (Task 54.6).
    expect(JSON.parse(res.body)).toMatchObject({
      type: 'error',
      error: { message: 'Upstream error 400: zai says no' },
    });
    expect(res.body).not.toContain('1214');
  });
});

describe('a body that names a field twice (Task 142)', () => {
  it.each([
    ['{"model":"a","model":"b"}', true],
    ['{"model":"a" , "m\\u006fdel" : "b"}', true],
    ['{"a":{"x":1,"x":2},"b":[{"x":1}]}', false],
    ['{"a":"\\"a\\":1, \\\\","b":"a","c":"b"}', false],
    ['{}', false],
  ])('%s: %s', (text, expected) => {
    JSON.parse(text);
    expect(repeatsField(text)).toBe(expected);
  });

  it('is sent on with the value that was checked, and no other', () => {
    const twice = '{"model":"dear","x":1,"model":"cheap"}';
    const out = nativeBody(twice, '{"model":"cheap","x":1}');
    expect(out.preserved).toBe(false);
    expect(out.body).not.toContain('dear');
    const once = '{ "model": "cheap", "x": 1 }';
    expect(nativeBody(once, '{"model":"cheap","x":1}').body).toBe(once);
  });
});

describe('native-fidelity helpers', () => {
  it('compares JSON structurally, ignoring key order only', () => {
    expect(jsonEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(jsonEqual({ a: null }, { a: {} })).toBe(false);
    expect(jsonEqual([], {})).toBe(false);
  });

  it('labels changed fields with their cause, sorted', () => {
    const out = nativeBody(
      '{"model":"a","tools":[1],"x":1}',
      '{"model":"b","tools":[],"x":1,"y":2}',
      { model: 'downgrade', tools: 'policy' },
    );
    expect(out.preserved).toBe(false);
    expect(out.transforms).toEqual(['model(downgrade)', 'tools(policy)', 'y']);
  });

  it('never preserves an unparseable original', () => {
    expect(nativeBody('{bad', '{}').transforms).toEqual(['body']);
  });

  it('relays only allowlisted headers, lower-cased', () => {
    expect(
      relayedHeaders({
        'Retry-After': '3',
        'X-RateLimit-Limit-Requests': '10',
        Server: 'x',
      }),
    ).toEqual({ 'retry-after': '3', 'x-ratelimit-limit-requests': '10' });
  });
});
