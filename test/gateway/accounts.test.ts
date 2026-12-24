/**
 * Several API keys of one provider (Task 129), from the configuration to
 * the key that is sent: rotation on a limit, and what never rotates.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultConfig, type Config } from '../../src/config/index.js';
import { configSchema } from '../../src/config/schema.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-accounts-'));
  vi.stubEnv('AIPP_TEST_KEY_A', 'sk-ant-api03-key-a');
  vi.stubEnv('AIPP_TEST_KEY_B', 'sk-ant-api03-key-b');
  vi.stubEnv('AIPP_TEST_KEY_EMPTY', '');
  vi.stubEnv('AIPP_TEST_KEY_OAT', 'sk-ant-oat01-subscription');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const ref = (name: string) => ({ type: 'env' as const, name });
const OK = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});
const keyOf = (r: TransportRequest) =>
  r.headers['x-api-key'] ?? r.headers.authorization;

/** A runtime whose Anthropic answers `status` for each key in `failing`. */
function runtimeWith(
  failing: Record<string, number>,
  setup: (config: Config) => void = () => undefined,
) {
  const config = defaultConfig();
  config.proxy.enabled = false;
  config.routing.retry.maxRetries = 0;
  (config.providers as Record<string, unknown>).anthropic = {
    credential: ref('AIPP_TEST_KEY_A'),
    accounts: { work: { credential: ref('AIPP_TEST_KEY_B') } },
  };
  setup(config);
  const keys: Array<string | undefined> = [];
  const transport: Transport = async (request) => {
    const key = keyOf(request);
    keys.push(key);
    const status = Object.entries(failing).find(([k]) => key?.includes(k))?.[1];
    return {
      status: status ?? 200,
      headers: { 'content-type': 'application/json' },
      body: status
        ? '{"type":"error","error":{"type":"rate_limit_error","message":"no"}}'
        : OK,
    };
  };
  const runtime = createGatewayRuntime(configSchema.parse(config), {
    home,
    transport,
    startProxy: false,
    warn: () => undefined,
  });
  const send = (headers: Record<string, string> = {}) =>
    runtime.gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
  return { runtime, keys, send };
}

describe('a provider with two keys', () => {
  it.each([429, 401])(
    'serves with the second when the first answers %i',
    async (status) => {
      const { runtime, keys, send } = runtimeWith({ 'key-a': status });
      try {
        expect((await send()).status).toBe(200);
        expect(keys).toEqual(['sk-ant-api03-key-a', 'sk-ant-api03-key-b']);
      } finally {
        await runtime.stop();
      }
    },
  );

  it('uses only the first while it works, and remembers a limit', async () => {
    const works = runtimeWith({});
    await works.send();
    await works.send();
    expect(new Set(works.keys)).toEqual(new Set(['sk-ant-api03-key-a']));
    await works.runtime.stop();

    const limited = runtimeWith({ 'key-a': 429 });
    await limited.send();
    await limited.send();
    // The second request does not try the limited key again.
    expect(limited.keys).toEqual([
      'sk-ant-api03-key-a',
      'sk-ant-api03-key-b',
      'sk-ant-api03-key-b',
    ]);
    await limited.runtime.stop();
  });

  it('gives the error back when every key is limited', async () => {
    const { runtime, keys, send } = runtimeWith({ 'key-a': 429, 'key-b': 429 });
    try {
      expect((await send()).status).toBe(429);
      expect(keys).toHaveLength(2);
    } finally {
      await runtime.stop();
    }
  });

  it('never moves a subscription request onto a key (D-012)', async () => {
    const token = 'sk-ant-oat01-client-token';
    const { runtime, keys, send } = runtimeWith({ oat01: 429 });
    try {
      const headers = { authorization: `Bearer ${token}` };
      expect((await send(headers)).status).toBe(429);
      expect((await send(headers)).status).toBe(429);
      expect(keys).toEqual([`Bearer ${token}`, `Bearer ${token}`]);
      // The plan's limit is not held against the API keys.
      expect((await send()).status).toBe(200);
      expect(keys.at(-1)).toBe('sk-ant-api03-key-a');
    } finally {
      await runtime.stop();
    }
  });

  it("never swaps a client's own key for one of ours", async () => {
    const { runtime, keys, send } = runtimeWith({ 'client-own': 429 });
    try {
      const res = await send({ 'x-api-key': 'sk-ant-api03-client-own' });
      expect(res.status).toBe(429);
      expect(keys).toEqual(['sk-ant-api03-client-own']);
    } finally {
      await runtime.stop();
    }
  });

  it('skips an account the eligibility rules refuse', async () => {
    const { runtime, keys, send } = runtimeWith({ 'key-a': 429 }, (config) => {
      config.routing.eligibility = [
        {
          provider: 'anthropic',
          account: 'work',
          credential: 'configured',
          status: 'disallowed',
        },
      ] as never;
    });
    try {
      expect((await send()).status).toBe(429);
      expect(keys).toEqual(['sk-ant-api03-key-a']);
    } finally {
      await runtime.stop();
    }
  });
});

describe('building the accounts', () => {
  const build = (providers: Record<string, unknown>, env = {}) => {
    const warnings: string[] = [];
    const registry = buildProviderRegistry({
      env: { ...process.env, ...env } as NodeJS.ProcessEnv,
      providers: providers as never,
      warn: (m) => warnings.push(m),
    });
    return { registry, warnings };
  };
  const sent = (registry: ReturnType<typeof build>['registry'], a?: string) =>
    registry.get('acme', a).serializeRequest({
      model: 'm',
      stream: false,
      body: { model: 'm', messages: [] },
      headers: {},
      upstreamProtocol: 'openai_chat',
    });

  it('keeps the base URL and covers providers defined in the configuration', () => {
    const { registry } = build({
      acme: {
        kind: 'openai-compatible',
        baseUrl: 'https://api.acme.test/v1',
        credential: ref('AIPP_TEST_KEY_A'),
        accounts: { second: { credential: ref('AIPP_TEST_KEY_B') } },
      },
    });
    expect(registry.accounts('acme')).toEqual(['default', 'second']);
    for (const [account, key] of [
      [undefined, 'key-a'],
      ['default', 'key-a'],
      ['second', 'key-b'],
      ['unknown', 'key-a'],
    ] as const) {
      const request = sent(registry, account);
      expect(request.url).toContain('https://api.acme.test/v1');
      expect(request.headers.authorization, account).toContain(key);
    }
    expect(registry.accounts('openai')).toEqual([]);
  });

  it('starts with the first label when the provider has no key of its own', () => {
    const { registry } = build(
      {
        openai: { accounts: { only: { credential: ref('AIPP_TEST_KEY_B') } } },
      },
      { OPENAI_API_KEY: '' },
    );
    expect(registry.accounts('openai')).toEqual(['only']);
  });

  it('refuses an empty key and a subscription token, by its config path', () => {
    const account = (name: string) => () =>
      build({ anthropic: { accounts: { x: { credential: ref(name) } } } });
    expect(account('AIPP_TEST_KEY_EMPTY')).toThrow(
      'providers.anthropic.accounts.x.credential resolved to an empty value',
    );
    expect(account('AIPP_TEST_KEY_OAT')).toThrow('takes an API key only');
    expect(account('AIPP_TEST_KEY_OAT')).not.toThrow('oat01');
  });

  it('says so when the provider takes no key', () => {
    const { warnings } = build({
      ollama: { accounts: { x: { credential: ref('AIPP_TEST_KEY_A') } } },
    });
    expect(warnings.join()).toContain('"ollama" takes no API key');
  });

  it('takes a reference and a plain label only', () => {
    const valid = (accounts: unknown) =>
      configSchema.safeParse({ providers: { openai: { accounts } } }).success;
    expect(valid({ work_2: { credential: ref('X') } })).toBe(true);
    for (const bad of [
      { default: { credential: ref('X') } },
      { Work: { credential: ref('X') } },
      { 'a b': { credential: ref('X') } },
      { work: { credential: 'sk-inline' } },
      { work: { key: 'sk-inline' } },
      { work: {} },
    ]) {
      expect(valid(bad), Object.keys(bad)[0]).toBe(false);
    }
  });
});
