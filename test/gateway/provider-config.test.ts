/**
 * The providers.<id> config block is live (Task 24).
 *
 * credential (env or file reference), baseUrl and enabled used to be validated
 * and then ignored. These tests drive the real registry builder and assert on
 * the outbound request each adapter builds.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { createGateway } from '../../src/gateway/server.js';
import { ProviderRegistryError } from '../../src/providers/registry.js';
import { defaultConfig } from '../../src/config/schema.js';
import {
  planRoute,
  type RoutePlannerContext,
} from '../../src/routing/engine.js';
import { buildModelRegistry } from '../../src/models/builtin.js';
import type { Transport } from '../../src/providers/types.js';

const env = {
  OPENAI_API_KEY: 'sk-openai-envkey',
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  MY_OPENAI_KEY: 'sk-openai-configured',
} as NodeJS.ProcessEnv;

const dir = mkdtempSync(join(tmpdir(), 'aipp-provider-config-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function entry(over: Record<string, unknown>) {
  return { enabled: true, allowPrivateNetwork: false, ...over };
}

const chat = { model: 'gpt-4o', stream: false, body: {} };

describe('providers.<id>.credential (24.1)', () => {
  it('keeps the provider env var when no credential is configured', () => {
    const registry = buildProviderRegistry({ env, providers: {} });
    const req = registry.get('openai').serializeRequest(chat);
    expect(req.headers.authorization).toBe('Bearer sk-openai-envkey');
  });

  it('uses an env-referenced credential instead of the default env var', () => {
    const registry = buildProviderRegistry({
      env,
      providers: {
        openai: entry({ credential: { type: 'env', name: 'MY_OPENAI_KEY' } }),
      },
    });
    const req = registry.get('openai').serializeRequest(chat);
    expect(req.headers.authorization).toBe('Bearer sk-openai-configured');
  });

  it('uses a file-referenced credential', () => {
    const path = join(dir, 'anthropic.key');
    writeFileSync(path, 'sk-ant-api03-fromfile\n', 'utf8');
    const registry = buildProviderRegistry({
      env,
      providers: {
        anthropic: entry({ credential: { type: 'file', path } }),
      },
    });
    const req = registry.get('anthropic').serializeRequest({
      model: 'claude-sonnet-4-5',
      stream: false,
      body: {},
    });
    expect(req.headers['x-api-key']).toBe('sk-ant-api03-fromfile');
  });

  it('leaves client header precedence unchanged (task 33 owns it)', () => {
    const registry = buildProviderRegistry({
      env,
      providers: {
        openai: entry({ credential: { type: 'env', name: 'MY_OPENAI_KEY' } }),
      },
    });
    const req = registry.get('openai').serializeRequest({
      ...chat,
      headers: { authorization: 'Bearer client-key' },
    });
    expect(req.headers.authorization).toBe('Bearer client-key');
  });

  it('uses an entry of a dotenv secrets file (Task 76)', () => {
    const path = join(dir, 'secrets.env');
    writeFileSync(
      path,
      'ANTHROPIC_API_KEY=sk-ant-api03-fromdotenv\nZAI_API_KEY=\n',
      'utf8',
    );
    const warnings: string[] = [];
    const registry = buildProviderRegistry({
      env,
      providers: {
        anthropic: entry({
          credential: { type: 'dotenv', path, name: 'ANTHROPIC_API_KEY' },
        }),
        // Not filled in yet: a warning, not a failed startup.
        zai: entry({
          credential: { type: 'dotenv', path, name: 'ZAI_API_KEY' },
        }),
      },
      warn: (m) => warnings.push(m),
    });
    const req = registry.get('anthropic').serializeRequest({
      model: 'claude-sonnet-4-5',
      stream: false,
      body: {},
    });
    expect(req.headers['x-api-key']).toBe('sk-ant-api03-fromdotenv');
    expect(warnings).toEqual([
      expect.stringMatching(/providers\.zai\.credential.*ZAI_API_KEY.*empty/),
    ]);
  });

  it('fails startup when a referenced credential is empty', () => {
    expect(() =>
      buildProviderRegistry({
        env,
        providers: {
          openai: entry({
            credential: { type: 'env', name: 'NOT_SET_ANYWHERE' },
          }),
        },
      }),
    ).toThrow(/providers\.openai\.credential/);
  });

  it('warns about a config entry for a provider that has no adapter', () => {
    const warnings: string[] = [];
    buildProviderRegistry({
      env,
      providers: { nosuchprovider: entry({}) },
      warn: (m) => warnings.push(m),
    });
    expect(warnings.join('\n')).toMatch(/providers\.nosuchprovider/);
  });
});

describe('providers.<id>.baseUrl (24.2)', () => {
  const registry = buildProviderRegistry({
    env,
    providers: {
      openai: entry({ baseUrl: 'https://llm-proxy.example.com/v1' }),
    },
  });

  it('sends requests to the configured base URL', () => {
    const req = registry.get('openai').serializeRequest(chat);
    expect(req.url).toBe('https://llm-proxy.example.com/v1/chat/completions');
  });

  it('reports the configured base URL', () => {
    expect(registry.get('openai').resolveBaseUrl()).toBe(
      'https://llm-proxy.example.com/v1',
    );
  });

  it('health-checks the configured base URL', async () => {
    const urls: string[] = [];
    const transport = (async (r: { url: string }) => {
      urls.push(r.url);
      return { status: 200, headers: {}, body: '' };
    }) as unknown as Transport;
    await registry.get('openai').healthCheck?.(transport);
    expect(urls[0]).toBe('https://llm-proxy.example.com/v1/models');
  });
});

describe('providers.<id>.enabled (24.3)', () => {
  const registry = buildProviderRegistry({
    env,
    providers: { openai: entry({ enabled: false }) },
  });

  it('rejects a disabled provider with an actionable message', () => {
    expect(() => registry.get('openai')).toThrow(ProviderRegistryError);
    expect(() => registry.get('openai')).toThrow(/providers\.openai\.enabled/);
    expect(registry.has('openai')).toBe(false);
    expect(registry.ids()).not.toContain('openai');
  });

  it('drops a disabled provider from the fallback candidates', () => {
    const config = defaultConfig();
    const ctx: RoutePlannerContext = {
      routing: {
        ...config.routing,
        mode: 'cascade',
        cascade: { enabled: true, models: ['claude-sonnet-4-5', 'gpt-4o'] },
      } as RoutePlannerContext['routing'],
      overrides: config.models.overrides,
      registry: buildModelRegistry(),
      disabledProviders: new Set(['openai']),
    };
    const d = planRoute(
      {
        requestedModel: 'claude-sonnet-4-5',
        messages: [{ role: 'user', text: 'hi' }],
        requiredCapabilities: [],
      },
      ctx,
    );
    expect(d!.fallbacks.map((c) => c.provider)).not.toContain('openai');
  });

  it('answers a request for a disabled provider without dispatching', async () => {
    let dispatched = 0;
    const gateway = createGateway({
      config: defaultConfig(),
      registry,
      transport: (async () => {
        dispatched += 1;
        return { status: 200, headers: {}, body: '{}' };
      }) as Transport,
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(dispatched).toBe(0);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(String(res.body)).toMatch(/disabled/);
  });
});
