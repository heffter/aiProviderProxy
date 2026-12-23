/**
 * Task 114: the configuration can define an OpenAI-compatible provider.
 * Before, a `providers.<id>` entry without an adapter was ignored and a
 * new service needed a code change.
 */

import { describe, it, expect } from 'vitest';
import {
  buildProviderRegistry,
  customProviderKeyEnv,
  providerKeyEnv,
} from '../../src/gateway/providers.js';
import { createGateway } from '../../src/gateway/server.js';
import { configSchema, defaultConfig } from '../../src/config/schema.js';
import { egressPolicyForConfig } from '../../src/runtime/composition.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

const BASE = 'https://llm.acme.example/v1';
const acme = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  allowPrivateNetwork: false,
  kind: 'openai-compatible' as const,
  baseUrl: BASE,
  ...over,
});
const chat = { model: 'model-x', stream: false, body: { model: 'model-x' } };

describe('a provider defined in config', () => {
  it('is registered and sends Chat Completions to its base URL', () => {
    const registry = buildProviderRegistry({
      env: { AIPP_PROVIDER_ACME_API_KEY: 'acme-key' },
      providers: { acme: acme({ displayName: 'Acme AI' }) },
    });
    expect(registry.has('acme')).toBe(true);
    expect(registry.isCustom('acme')).toBe(true);
    expect(registry.isCustom('openai')).toBe(false);
    const adapter = registry.get('acme');
    expect(adapter.displayName).toBe('Acme AI');
    expect(adapter.upstreamProtocols).toEqual(['openai_chat']);
    const req = adapter.serializeRequest(chat);
    expect(req.url).toBe(`${BASE}/chat/completions`);
    expect(req.headers.authorization).toBe('Bearer acme-key');
    expect(registry.hasKey('acme')).toBe(true);
  });

  it('is named by its id when no display name is given', () => {
    const registry = buildProviderRegistry({
      env: {},
      providers: { acme: acme() },
    });
    expect(registry.get('acme').displayName).toBe('acme');
    // No key anywhere: registered, sends no credential, not keyed.
    expect(
      registry.get('acme').serializeRequest(chat).headers.authorization,
    ).toBeUndefined();
    expect(registry.hasKey('acme')).toBe(false);
  });

  it('takes its key from a credential reference', () => {
    const registry = buildProviderRegistry({
      env: { MY_ACME_KEY: 'from-reference' },
      providers: {
        acme: acme({ credential: { type: 'env', name: 'MY_ACME_KEY' } }),
      },
    });
    expect(
      registry.get('acme').serializeRequest(chat).headers.authorization,
    ).toBe('Bearer from-reference');
    expect(registry.hasKey('acme')).toBe(true);
  });

  it('has the OpenAI-compatible capabilities unless the entry says otherwise', () => {
    const plain = buildProviderRegistry({
      env: {},
      providers: { acme: acme() },
    });
    expect(plain.get('acme').capabilities).toEqual({
      streaming: true,
      tools: true,
      vision: false,
      promptCaching: false,
      reasoning: false,
    });
    const set = buildProviderRegistry({
      env: {},
      providers: {
        acme: acme({ capabilities: { vision: true, tools: false } }),
      },
    });
    expect(set.get('acme').capabilities).toMatchObject({
      streaming: true,
      tools: false,
      vision: true,
    });
  });

  it('never sends a client credential there unless the entry opts in', () => {
    const withClient = {
      ...chat,
      headers: { authorization: 'Bearer client-secret' },
    };
    const closed = buildProviderRegistry({
      env: { AIPP_PROVIDER_ACME_API_KEY: 'acme-key' },
      providers: { acme: acme() },
    });
    expect(
      closed.get('acme').serializeRequest(withClient).headers.authorization,
    ).toBe('Bearer acme-key');
    const noKey = buildProviderRegistry({
      env: {},
      providers: { acme: acme() },
    });
    expect(
      noKey.get('acme').serializeRequest(withClient).headers.authorization,
    ).toBeUndefined();
    const open = buildProviderRegistry({
      env: { AIPP_PROVIDER_ACME_API_KEY: 'acme-key' },
      providers: { acme: acme({ credentialMode: 'client-passthrough' }) },
    });
    expect(
      open.get('acme').serializeRequest(withClient).headers.authorization,
    ).toBe('Bearer client-secret');
  });

  it('can be switched off like any provider', () => {
    const registry = buildProviderRegistry({
      env: {},
      providers: { acme: acme({ enabled: false }) },
    });
    expect(registry.has('acme')).toBe(false);
    expect(() => registry.get('acme')).toThrow(/providers\.acme\.enabled/);
  });

  it('an entry without kind is still ignored, and the warning says how to define it', () => {
    const warnings: string[] = [];
    const registry = buildProviderRegistry({
      env: {},
      providers: { acme: { enabled: true, baseUrl: BASE } },
      warn: (m) => warnings.push(m),
    });
    expect(registry.has('acme')).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('providers.acme.kind to "openai-compatible"');
  });

  it('kind on a built-in provider changes nothing and is reported', () => {
    const warnings: string[] = [];
    const registry = buildProviderRegistry({
      env: { OPENAI_API_KEY: 'sk-real' },
      providers: {
        openai: acme({ displayName: 'Not OpenAI', baseUrl: undefined }),
      },
      warn: (m) => warnings.push(m),
    });
    const adapter = registry.get('openai');
    expect(adapter.displayName).toBe('OpenAI');
    expect(adapter.upstreamProtocols).toContain('openai_responses');
    expect(registry.isCustom('openai')).toBe(false);
    expect(warnings.join('\n')).toContain(
      'providers.openai.kind is set, but "openai" is a built-in provider',
    );
  });

  it('names its key variable from the id', () => {
    expect(customProviderKeyEnv('acme')).toBe('AIPP_PROVIDER_ACME_API_KEY');
    expect(customProviderKeyEnv('my-llm_2')).toBe(
      'AIPP_PROVIDER_MY_LLM_2_API_KEY',
    );
    const map = providerKeyEnv({ acme: acme(), other: { enabled: true } });
    expect(map.acme).toBe('AIPP_PROVIDER_ACME_API_KEY');
    expect(map.other).toBeUndefined();
    expect(map.openai).toBe('OPENAI_API_KEY');
    // A built-in keeps its own variable even with kind set.
    expect(providerKeyEnv({ openai: acme() }).openai).toBe('OPENAI_API_KEY');
  });
});

describe('the config schema for a defined provider', () => {
  const parse = (providers: unknown) => configSchema.safeParse({ providers });

  it('accepts a complete entry', () => {
    const result = parse({
      acme: {
        kind: 'openai-compatible',
        baseUrl: BASE,
        displayName: 'Acme',
        capabilities: { vision: true },
      },
    });
    expect(result.success).toBe(true);
  });

  it('requires a base URL', () => {
    const result = parse({ acme: { kind: 'openai-compatible' } });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(
      'providers.acme.baseUrl is required',
    );
  });

  it('refuses an id that cannot be a model prefix', () => {
    for (const id of ['Acme', 'a/b', '9lives', 'x'.repeat(40)]) {
      const result = parse({
        [id]: { kind: 'openai-compatible', baseUrl: BASE },
      });
      expect(result.success, id).toBe(false);
    }
    expect(
      parse({ 'my-llm_2': { kind: 'openai-compatible', baseUrl: BASE } })
        .success,
    ).toBe(true);
  });

  it('refuses an unknown kind and an unknown capability', () => {
    expect(parse({ acme: { kind: 'anthropic', baseUrl: BASE } }).success).toBe(
      false,
    );
    expect(
      parse({
        acme: {
          kind: 'openai-compatible',
          baseUrl: BASE,
          capabilities: { telepathy: true },
        },
      }).success,
    ).toBe(false);
  });
});

describe('egress for a defined provider', () => {
  const policyFor = (over: Record<string, unknown>) => {
    const config = defaultConfig();
    const providers = config.providers as Record<string, unknown>;
    providers.acme = acme(over);
    const registry = buildProviderRegistry({
      env: {},
      providers: config.providers,
    });
    return egressPolicyForConfig(config, registry).allowedOrigins;
  };

  it('does not open a private address because a provider was defined there', () => {
    const origins = policyFor({ baseUrl: 'http://10.1.2.3:8000/v1' });
    expect(origins.has('10.1.2.3:8000')).toBe(false);
    // The built-in Ollama default is still there.
    expect(origins.has('127.0.0.1:11434')).toBe(true);
  });

  it('opens it with allowPrivateNetwork', () => {
    const origins = policyFor({
      baseUrl: 'http://10.1.2.3:8000/v1',
      allowPrivateNetwork: true,
    });
    expect(origins.has('10.1.2.3:8000')).toBe(true);
  });
});

describe('a request for a defined provider', () => {
  const answer = {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'model-x',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'hello from acme' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  };

  /**
   * @param declared Whether the operator also recorded what the provider
   *   does with content and where it is, as the routing policy requires.
   */
  function harness(
    declared = true,
    adjust: (config: ReturnType<typeof defaultConfig>) => void = () =>
      undefined,
  ) {
    const sent: TransportRequest[] = [];
    const transport: Transport = async (req) => {
      sent.push(req);
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(answer),
      };
    };
    const config = defaultConfig();
    (config.providers as Record<string, unknown>).acme = acme();
    if (declared) {
      config.routing.contentUse.push({
        provider: 'acme',
        use: 'no-training',
        evidence: 'contract',
      });
      config.routing.dataRegion.providers.acme = 'eu';
    }
    adjust(config);
    const gateway = createGateway({
      config,
      registry: buildProviderRegistry({
        env: { AIPP_PROVIDER_ACME_API_KEY: 'acme-key' },
        providers: config.providers,
      }),
      transport,
    });
    return { gateway, sent };
  }

  it('is refused until the operator records what it does with content', async () => {
    // Defining a provider does not waive the routing policy: with no
    // content-use record the request is not sent anywhere.
    const { gateway, sent } = harness(false);
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'acme/model-x',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(403);
    expect(String(res.body)).toContain('content-use:unknown:acme');
    expect(sent).toHaveLength(0);
  });

  it('is served on the chat surface as <id>/<model>', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'acme/model-x',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status, String(res.body)).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${BASE}/chat/completions`);
    expect(sent[0]?.headers.authorization).toBe('Bearer acme-key');
    // The provider gets its own model name, without the prefix.
    expect(JSON.parse(sent[0]?.body ?? '{}').model).toBe('model-x');
    expect(String(res.body)).toContain('hello from acme');
  });

  it('does not make every prefix a provider', async () => {
    // One defined provider must not turn "<anything>/<model>" into a route.
    const { gateway, sent } = harness();
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'nosuch/model-x',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(400);
    expect(String(res.body)).toContain('Unknown model');
    expect(sent).toHaveLength(0);
  });

  it('can be the target of a model override', async () => {
    const { gateway, sent } = harness(true, (config) => {
      config.models.overrides = { 'house-model': 'acme/model-x' };
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'house-model',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status, String(res.body)).toBe(200);
    expect(sent[0]?.url).toBe(`${BASE}/chat/completions`);
  });

  it('can be a tier of complexity routing, which the engine resolves', async () => {
    const { gateway, sent } = harness(true, (config) => {
      config.routing.mode = 'complexity';
      config.routing.complexity = {
        simple: 'acme/model-x',
        moderate: 'acme/model-x',
        complex: 'acme/model-x',
      };
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status, String(res.body)).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${BASE}/chat/completions`);
    expect(JSON.parse(sent[0]?.body ?? '{}').model).toBe('model-x');
  });

  it('is served on the Messages surface through translation', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'acme/model-x',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status, String(res.body)).toBe(200);
    expect(sent[0]?.url).toBe(`${BASE}/chat/completions`);
    const body = JSON.parse(String(res.body)) as {
      type: string;
      content: Array<{ text?: string }>;
    };
    expect(body.type).toBe('message');
    expect(body.content[0]?.text).toBe('hello from acme');
  });
});
