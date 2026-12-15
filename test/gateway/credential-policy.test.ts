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
}

/** Drive one request through a gateway whose transport records every call. */
async function run(options: {
  path: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  configure?: (config: Config) => void;
  /** Throw a connection reset on the first N upstream calls. */
  failFirst?: number;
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
      env,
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
  return { status: res.status, body: String(res.body), sent, events };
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

  it('is not used when Chat Completions is translated to Anthropic', async () => {
    const r = await run({
      path: '/v1/chat/completions',
      body: chat('claude-sonnet-4-5'),
      headers: { authorization: `Bearer ${OAT}` },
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
    // First attempt (primary) uses the client key; the retry does not.
    expect(r.sent.length).toBeGreaterThanOrEqual(2);
    expect(r.sent[0].headers['x-api-key']).toBe(ANT_KEY);
    expect(r.sent[1].headers['x-api-key']).toBe('sk-ant-api03-configured');
    expect(r.events[0].routing.credentialClass).toBe('configured');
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

  it('reaches first-party OpenAI on the native Responses route', async () => {
    const r = await run({
      path: '/v1/responses',
      body: { model: 'gpt-4o', input: 'hi' },
      headers: codex,
    });
    expect(r.sent[0].url).toContain('api.openai.com');
    expect(r.sent[0].headers.authorization).toBe(codex.authorization);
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
