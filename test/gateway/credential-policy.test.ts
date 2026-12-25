/**
 * Client-credential policy (Task 33; D-012).
 *
 * A matrix over credential mode x token type x route kind, driven through the
 * real gateway and adapters, asserting on the auth headers each upstream
 * request actually carried.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import {
  classifyClientCredential,
  headersForHop,
} from '../../src/gateway/credential-policy.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-configured',
  OPENAI_API_KEY: 'sk-openai-configured',
  ZAI_API_KEY: 'zai-configured',
} as NodeJS.ProcessEnv;

const OAT = 'sk-ant-oat01-subscription-token';
const ANT_KEY = 'sk-ant-api03-client-key';
const OTHER = 'client-other-key';

const anthropicBody = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
};
const chatBody = {
  id: 'c1',
  object: 'chat.completion',
  model: 'gpt-4o',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'ok' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
};
const responsesBody = {
  id: 'resp_1',
  object: 'response',
  status: 'completed',
  model: 'gpt-4o',
  output: [],
  usage: { input_tokens: 3, output_tokens: 1 },
};

interface Run {
  status: number;
  body: string;
  sent: TransportRequest[];
  events: CanonicalUsageEvent[];
  headers: Record<string, string>;
}

/** Drive one request through a gateway whose transport records every call. */
async function run(options: {
  path: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  configure?: (config: Config) => void;
  /** Throw a connection reset on the first N upstream calls. */
  failFirst?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<Run> {
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  config.routing.retry.baseDelayMs = 0;
  config.routing.retry.jitter = false;
  options.configure?.(config);
  const sent: TransportRequest[] = [];
  let calls = 0;
  const transport: Transport = async (req) => {
    sent.push(req);
    calls += 1;
    if (calls <= (options.failFirst ?? 0)) {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }
    const body = req.url.endsWith('/messages')
      ? anthropicBody
      : req.url.endsWith('/responses')
        ? responsesBody
        : chatBody;
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    };
  };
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
    registry: buildProviderRegistry({
      env: options.env ?? env,
      providers: config.providers as Record<string, never>,
    }),
    transport,
    sinks,
    sleep: async () => undefined,
  });
  const res = await gateway.handle({
    method: 'POST',
    url: options.path,
    headers: { 'content-type': 'application/json', ...options.headers },
    body: JSON.stringify(options.body),
  });
  return {
    status: res.status,
    body: String(res.body),
    sent,
    events,
    headers: res.headers,
  };
}

const messages = (model: string) => ({
  model,
  max_tokens: 16,
  messages: [{ role: 'user', content: 'hi' }],
});
const chat = (model: string) => ({
  model,
  messages: [{ role: 'user', content: 'hi' }],
});

/** Every header value a request carried, for "never sent" assertions. */
function allHeaderValues(sent: TransportRequest[]): string {
  return sent.map((r) => Object.values(r.headers).join('\n')).join('\n');
}

function setMode(config: Config, provider: string, mode: string): void {
  const providers = config.providers as Record<string, unknown>;
  providers[provider] = {
    enabled: true,
    allowPrivateNetwork: false,
    ...(providers[provider] as object | undefined),
    credentialMode: mode,
  };
}

describe('classifyClientCredential', () => {
  it.each([
    [{ authorization: `Bearer ${OAT}` }, 'anthropic-subscription'],
    [{ 'x-api-key': OAT }, 'anthropic-subscription'],
    [{ authorization: 'Bearer x', 'x-api-key': OAT }, 'anthropic-subscription'],
    [{ 'x-api-key': ANT_KEY }, 'anthropic-key'],
    [
      { authorization: 'Bearer eyJhbGciOi', 'chatgpt-account-id': 'acct' },
      'chatgpt',
    ],
    [{ authorization: `Bearer ${OTHER}` }, 'other'],
    [{ 'x-goog-api-key': 'g' }, 'other'],
    [{}, 'none'],
  ])('%o -> %s', (headers, kind) => {
    expect(classifyClientCredential(headers)).toBe(kind);
  });

  it('strips every credential header when the credential may not travel', () => {
    const out = headersForHop(
      {
        authorization: `Bearer ${OAT}`,
        'x-api-key': OAT,
        'chatgpt-account-id': 'a',
        'anthropic-beta': 'b',
      },
      'anthropic-subscription',
      { provider: 'openai', native: false, primary: true },
      'client-passthrough',
    );
    expect(out.headers).toEqual({ 'anthropic-beta': 'b' });
    expect(out.credentialClass).toBe('configured');
  });
});

describe('Anthropic subscription credential (OD-2)', () => {
  it('reaches Anthropic on the native primary route', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
    });
    expect(r.status).toBe(200);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0].headers.authorization).toBe(`Bearer ${OAT}`);
    expect(r.sent[0].headers['x-api-key']).toBeUndefined();
    expect(r.events[0].routing.credentialClass).toBe('subscription');
  });

  it('is never sent to another provider on a translated route', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('gpt-4o'),
      headers: { authorization: `Bearer ${OAT}` },
    });
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0].url).toContain('api.openai.com');
    expect(r.sent[0].headers.authorization).toBe('Bearer sk-openai-configured');
    expect(allHeaderValues(r.sent)).not.toContain(OAT);
    expect(r.events[0].routing.credentialClass).toBe('configured');
  });

  it('is not replaced by the paid key when Chat Completions is translated to Anthropic (Task 141)', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
    });
    expect(r.sent).toHaveLength(0);
    expect(r.status).toBe(403);
    expect(r.body).toMatch(/billed per token/);
  });

  it('is replaced there when the operator chose the configured key', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
      configure: (c) => setMode(c, 'anthropic', 'configured'),
    });
    expect(r.sent[0].url).toContain('api.anthropic.com');
    expect(r.sent[0].headers['x-api-key']).toBe('sk-ant-api03-configured');
    expect(allHeaderValues(r.sent)).not.toContain(OAT);
  });

  it('is never retried or failed over: a failure is final', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
      failFirst: 1,
      configure: (c) => {
        c.routing.mode = 'cascade';
        (c.routing.cascade as Record<string, unknown>).models = [
          'claude-sonnet-4-5',
          'gpt-4o',
        ];
      },
    });
    expect(r.sent).toHaveLength(1);
    expect(r.status).toBeGreaterThanOrEqual(500);
  });

  it('keeps the requested model: no routing rewrite on the pinned route', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
      configure: (c) => {
        c.routing.mode = 'cascade';
        (c.routing.cascade as Record<string, unknown>).models = ['gpt-4o'];
      },
    });
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0].url).toContain('api.anthropic.com');
    expect(JSON.parse(r.sent[0].body ?? '{}').model).toBe('claude-sonnet-4-5');
  });

  it('is refused with an explanation when passthrough is turned off', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
      configure: (c) => {
        (c.providers as Record<string, unknown>).anthropic = {
          enabled: true,
          allowPrivateNetwork: false,
          subscriptionPassthrough: false,
        };
      },
    });
    expect(r.sent).toHaveLength(0);
    expect(r.status).toBe(403);
    expect(r.body).toMatch(/subscriptionPassthrough/);
  });

  it('is ignored in configured mode', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
      configure: (c) => setMode(c, 'anthropic', 'configured'),
    });
    expect(r.sent[0].headers['x-api-key']).toBe('sk-ant-api03-configured');
    expect(allHeaderValues(r.sent)).not.toContain(OAT);
  });
});

describe('client API keys', () => {
  it('forwards an Anthropic key on the native primary hop only', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { 'x-api-key': ANT_KEY },
      failFirst: 1,
    });
    // The retry uses the client's key again: the operator does not pay for
    // the client's dropped connection (Task 141).
    expect(r.sent.length).toBeGreaterThanOrEqual(2);
    expect(r.sent[0].headers['x-api-key']).toBe(ANT_KEY);
    expect(r.sent[1].headers['x-api-key']).toBe(ANT_KEY);
    expect(r.events[0].routing.credentialClass).toBe('client');
  });

  it('never sends an Anthropic key to another provider', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('gpt-4o'),
      headers: { 'x-api-key': ANT_KEY },
    });
    expect(allHeaderValues(r.sent)).not.toContain(ANT_KEY);
  });

  it('uses the configured key in configured mode', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { 'x-api-key': ANT_KEY },
      configure: (c) => setMode(c, 'anthropic', 'configured'),
    });
    expect(r.sent[0].headers['x-api-key']).toBe('sk-ant-api03-configured');
    expect(r.events[0].routing.credentialClass).toBe('configured');
  });

  it('forwards another key on a native chat route in passthrough mode', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('gpt-4o'),
      headers: { authorization: `Bearer ${OTHER}` },
    });
    expect(r.sent[0].headers.authorization).toBe(`Bearer ${OTHER}`);
    expect(r.events[0].routing.credentialClass).toBe('client');
  });

  it('keeps another key at home when routing moves the request to another vendor (Task 54.2)', async () => {
    // The client asked for an OpenAI model with a key whose vendor cannot be
    // told from its shape; the operator's override sends gpt-4o to Z.ai.
    // The key was meant for OpenAI, so Z.ai must not receive it.
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('gpt-4o'),
      headers: { authorization: `Bearer ${OTHER}` },
      configure: (c) => {
        c.models.overrides = { 'gpt-4o': 'glm-4.7' };
      },
    });
    expect(r.sent).toHaveLength(1);
    expect(r.events[0].provider).toBe('zai');
    expect(allHeaderValues(r.sent)).not.toContain(OTHER);
    expect(r.events[0].routing.credentialClass).toBe('configured');
  });

  it('forwards another key to the vendor of the model the client named (Task 54.2)', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('glm-4.7'),
      headers: { authorization: `Bearer ${OTHER}` },
    });
    expect(r.events[0].provider).toBe('zai');
    expect(r.sent[0].headers.authorization).toBe(`Bearer ${OTHER}`);
  });

  it('ignores another key when the provider is in configured mode', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('gpt-4o'),
      headers: { authorization: `Bearer ${OTHER}` },
      configure: (c) => setMode(c, 'openai', 'configured'),
    });
    expect(r.sent[0].headers.authorization).toBe('Bearer sk-openai-configured');
  });
});

describe('ChatGPT-login credential (Codex)', () => {
  const codex = {
    authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.chatgpt',
    'chatgpt-account-id': 'acct_1',
  };

  it('goes to no provider API and is not replaced by the paid key (Task 141)', async () => {
    const r = await run({
      path: '/v1/responses',
      body: { model: 'gpt-4o', input: 'hi' },
      headers: codex,
    });
    expect(r.sent).toHaveLength(0);
    expect(r.status).toBe(403);
    expect(r.body).toMatch(/aipp connect codex/);
  });

  it('is never sent to a non-OpenAI provider', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('claude-sonnet-4-5'),
      headers: codex,
    });
    expect(allHeaderValues(r.sent)).not.toContain('eyJhbGciOiJSUzI1NiJ9');
    expect(allHeaderValues(r.sent)).not.toContain('acct_1');
  });
});

describe('whose key is really sent (Task 141)', () => {
  /** What a hop would have been allowed to send, by record. */
  const noRecordFor = (provider: string) => (c: Config) => {
    c.routing.contentUse = c.routing.contentUse.filter(
      (r) => r.provider !== provider && r.provider !== '*',
    );
  };

  it('does not let a placeholder key skip the content-use rule', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('groq/llama-3.3-70b'),
      headers: { authorization: 'Bearer dummy' },
      env: { ...env, GROQ_API_KEY: 'groq-configured' },
      configure: noRecordFor('groq'),
    });
    expect(r.status).toBe(403);
    expect(r.sent).toHaveLength(0);
  });

  it('counts a key in a header the provider does not read as absent', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('gpt-4o'),
      headers: { 'x-api-key': 'dummy-key' },
    });
    expect(r.sent[0].headers.authorization).toBe('Bearer sk-openai-configured');
    expect(r.events[0].routing.credentialClass).toBe('configured');
    expect(r.headers['x-aipp-credential']).toBe('configured');
  });

  it('says nothing when the key the client sent was used, or none was sent', async () => {
    const own = await run({
      path: '/v1/chat/completions',
      body: chat('gpt-4o'),
      headers: { authorization: `Bearer ${OTHER}` },
    });
    const none = await run({
      path: '/v1/chat/completions',
      body: chat('gpt-4o'),
      headers: {},
    });
    expect(own.headers['x-aipp-credential']).toBeUndefined();
    expect(none.headers['x-aipp-credential']).toBeUndefined();
  });

  it('keeps a key with the vendor of the body when a header names another model', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('gpt-4o'),
      headers: { authorization: `Bearer ${OTHER}`, 'x-aipp-model': 'glm-4.7' },
    });
    expect(r.events[0].provider).toBe('zai');
    expect(allHeaderValues(r.sent)).not.toContain(OTHER);
  });

  it('sends Anthropic only the header that holds an Anthropic key', async () => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { 'x-api-key': ANT_KEY, authorization: `Bearer ${OTHER}` },
    });
    expect(r.sent[0].headers['x-api-key']).toBe(ANT_KEY);
    expect(allHeaderValues(r.sent)).not.toContain(OTHER);
  });

  it('knows a ChatGPT login by its issuer', () => {
    const token = (claims: object) =>
      `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    const kind = (claims: object) =>
      classifyClientCredential({ authorization: `Bearer ${token(claims)}` });
    expect(kind({ iss: 'https://auth.openai.com' })).toBe('chatgpt');
    expect(kind({ iss: 'https://login.example.com' })).toBe('other');
  });

  it.each([
    ['https://llm-proxy.example.com/v1', 0],
    ['http://127.0.0.1:9999/v1', 1],
    ['https://api.anthropic.com/v1', 1],
  ])('sends a subscription token to %s: %i time(s)', async (baseUrl, times) => {
    const r = await run({
      path: '/v1/messages',
      body: messages('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
      configure: (c) => {
        (c.providers as Record<string, unknown>).anthropic = {
          enabled: true,
          allowPrivateNetwork: true,
          baseUrl,
        };
      },
    });
    expect(r.sent).toHaveLength(times);
    expect(r.status).toBe(times === 0 ? 403 : 200);
  });

  it('does not count tokens on the paid key for a plan', async () => {
    const r = await run({
      path: '/v1/messages/count_tokens',
      body: messages('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
      configure: (c) => {
        (c.providers as Record<string, unknown>).anthropic = {
          enabled: true,
          allowPrivateNetwork: false,
          baseUrl: 'https://llm-proxy.example.com/v1',
        };
      },
    });
    expect(r.status).toBe(403);
    expect(r.sent).toHaveLength(0);
  });

  it('refuses a subscription token as the key of a custom provider', () => {
    expect(() =>
      buildProviderRegistry({
        env: { MINE: OAT },
        providers: {
          mine: {
            enabled: true,
            kind: 'openai-compatible',
            baseUrl: 'https://mine.example/v1',
            credential: { type: 'env', name: 'MINE' },
          } as never,
        },
      }),
    ).toThrow(/subscription token/);
  });

  it('refuses a subscription token configured as a key', () => {
    expect(() =>
      buildProviderRegistry({ env: { ANTHROPIC_API_KEY: OAT }, providers: {} }),
    ).toThrow(/subscription token/);
  });
});
