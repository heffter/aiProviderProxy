/**
 * Request override headers (Task 119): a caller names a model, leaves the
 * cache out, turns fallback off or keeps dynamic routing to observing,
 * for one request or for the rest of a session.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayDeps,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { forwardHeaders } from '../../src/gateway/codex-passthrough.js';
import {
  MAX_OVERRIDE_MODEL_CHARS,
  SessionOverrideStore,
  overridesActive,
  overridesNotice,
  readOverrides,
  type RequestOverrideSettings,
} from '../../src/gateway/request-overrides.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { configSchema } from '../../src/config/schema.js';
import { isHotSetting } from '../../src/config/reload.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type {
  Transport,
  TransportRequest,
  TransportResponse,
} from '../../src/providers/types.js';
import { ResponseCache } from '../../src/ops/cache/index.js';

const ALL: RequestOverrideSettings = {
  enabled: true,
  allow: ['model', 'cache', 'fallback', 'dynamic'],
};

describe('readOverrides', () => {
  it('leaves a request without override headers alone', () => {
    const headers = {
      'content-type': 'application/json',
      'x-aipp-project': 'p',
    };
    const reading = readOverrides(headers, ALL);
    expect(reading).toEqual({ ok: true, remember: false, headers });
    // The same object: nothing was copied.
    expect(reading.ok && reading.headers).toBe(headers);
  });

  it('reads each header and removes it', () => {
    const reading = readOverrides(
      {
        'X-Aipp-Model': ' claude-haiku-4-5 ',
        'x-aipp-cache': 'Bypass',
        'x-aipp-fallback': 'off',
        'x-aipp-dynamic': 'shadow',
        'x-aipp-override-scope': 'session',
        'x-aipp-project': 'p',
        authorization: 'Bearer k',
      },
      ALL,
    );
    expect(reading).toEqual({
      ok: true,
      remember: true,
      overrides: {
        model: 'claude-haiku-4-5',
        noCache: true,
        noFallback: true,
        shadowOnly: true,
        ignored: [],
        scope: 'request',
      },
      headers: { 'x-aipp-project': 'p', authorization: 'Bearer k' },
    });
  });

  it('refuses a value it does not understand', () => {
    const bad: Array<Record<string, string>> = [
      { 'x-aipp-cache': 'yes' },
      { 'x-aipp-cache': '' },
      { 'x-aipp-fallback': 'on' },
      { 'x-aipp-dynamic': 'live' },
      { 'x-aipp-model': '  ' },
      { 'x-aipp-model': 'm'.repeat(MAX_OVERRIDE_MODEL_CHARS + 1) },
      { 'x-aipp-override-scope': 'forever' },
    ];
    for (const headers of bad) {
      const reading = readOverrides(headers, ALL);
      expect(reading.ok, Object.keys(headers)[0]).toBe(false);
      expect(!reading.ok && reading.error).toContain(Object.keys(headers)[0]);
    }
    expect(
      readOverrides(
        { 'x-aipp-model': 'm'.repeat(MAX_OVERRIDE_MODEL_CHARS) },
        ALL,
      ).ok,
    ).toBe(true);
    // A refused value is refused also when the kind is not allowed.
    expect(
      readOverrides({ 'x-aipp-cache': 'yes' }, { enabled: false, allow: [] })
        .ok,
    ).toBe(false);
  });

  it('ignores what the settings do not allow, and says so', () => {
    const headers = { 'x-aipp-model': 'm', 'x-aipp-cache': 'bypass' };
    const off = readOverrides(headers, { enabled: false, allow: ALL.allow });
    expect(off.ok && off.overrides).toEqual({
      ignored: ['model', 'cache'],
      scope: 'request',
    });
    expect(off.ok && off.headers).toEqual({});
    const some = readOverrides(headers, { enabled: true, allow: ['cache'] });
    expect(some.ok && some.overrides).toEqual({
      noCache: true,
      ignored: ['model'],
      scope: 'request',
    });
  });
});

describe('overridesNotice', () => {
  it('names what was applied and what was ignored', () => {
    expect(overridesNotice(undefined)).toBeUndefined();
    expect(overridesNotice({ ignored: [], scope: 'request' })).toBeUndefined();
    expect(
      overridesNotice({
        model: 'claude-haiku-4-5',
        noCache: true,
        noFallback: true,
        shadowOnly: true,
        ignored: [],
        scope: 'session',
      }),
    ).toBe(
      'model=claude-haiku-4-5, cache=bypass, fallback=off, dynamic=shadow; scope=session',
    );
    expect(overridesNotice({ ignored: ['model'], scope: 'request' })).toBe(
      'model=ignored; scope=request',
    );
  });

  it('knows when overrides change nothing', () => {
    expect(overridesActive(undefined)).toBe(false);
    expect(overridesActive({ ignored: ['model'], scope: 'request' })).toBe(
      false,
    );
    for (const one of [
      { model: 'm' },
      { noCache: true },
      { noFallback: true },
      { shadowOnly: true },
    ]) {
      expect(overridesActive({ ...one, ignored: [], scope: 'request' })).toBe(
        true,
      );
    }
  });
});

describe('SessionOverrideStore', () => {
  const store = (maxEntries = 10) => {
    const clock = { t: 1000 };
    return {
      clock,
      s: new SessionOverrideStore({
        ttlMs: 100,
        maxEntries,
        now: () => clock.t,
      }),
    };
  };
  const keep = {
    noCache: true,
    ignored: ['model' as const],
    scope: 'request' as const,
  };

  it("keeps overrides for a session, marked as the session's", () => {
    const { s } = store();
    s.remember('a', keep);
    expect(s.get('a')).toEqual({
      noCache: true,
      ignored: [],
      scope: 'session',
    });
    expect(s.get('b')).toBeUndefined();
  });

  it('forgets them when replaced by nothing', () => {
    const { s } = store();
    s.remember('a', keep);
    s.remember('a', { ignored: [], scope: 'request' });
    expect(s.get('a')).toBeUndefined();
  });

  it('expires an unused session and keeps a used one', () => {
    const { s, clock } = store();
    s.remember('a', keep);
    clock.t += 100;
    expect(s.get('a')).toBeDefined();
    clock.t += 100;
    expect(s.get('a')).toBeDefined();
    clock.t += 101;
    expect(s.get('a')).toBeUndefined();
  });

  it('holds no more sessions than its limit', () => {
    const { s } = store(2);
    s.remember('a', keep);
    s.remember('b', keep);
    s.remember('c', keep);
    expect(s.get('a')).toBeUndefined();
    expect(s.get('b')).toBeDefined();
    expect(s.get('c')).toBeDefined();
  });
});

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;
const OAT = 'sk-ant-oat01-subscription-token';

const anthropicOk = JSON.stringify({
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});
const chatOk = JSON.stringify({
  id: 'c1',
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

type Respond = (req: TransportRequest) => TransportResponse;
const ok = (): TransportResponse => ({ status: 200, headers: {}, body: '' });
const overloaded = (): TransportResponse => ({
  status: 529,
  headers: { 'content-type': 'application/json' },
  body: '{"type":"error","error":{"type":"x","message":"upstream"}}',
});

function harness(
  options: {
    respond?: Respond;
    config?: Config;
    deps?: Partial<GatewayDeps>;
  } = {},
) {
  const sent: TransportRequest[] = [];
  const finals: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      finals.push(e);
    },
  });
  const transport: Transport = async (req) => {
    sent.push(req);
    const r = (options.respond ?? ok)(req);
    return {
      ...r,
      body:
        r.body ||
        (req.url.includes('/chat/completions') ? chatOk : anthropicOk),
    };
  };
  const gateway = createGateway({
    config:
      options.config ?? attestNoTraining(allowChinaHosted(defaultConfig())),
    registry: buildProviderRegistry({ env }),
    transport,
    sleep: async () => {},
    ...options.deps,
    sinks,
  });
  const sentModel = (i = -1) =>
    (JSON.parse(sent.at(i)?.body ?? '{}') as { model?: string }).model;
  return { gateway, sent, finals, sentModel };
}

function messages(
  headers: Record<string, string> = {},
  content = 'hi',
  model = 'claude-sonnet-4-5',
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      temperature: 0,
      messages: [{ role: 'user', content }],
    }),
  };
}

const errorOf = (res: { body: unknown }) =>
  (JSON.parse(String(res.body)) as { error: { type: string; message: string } })
    .error;

describe('x-aipp-model', () => {
  it('routes the request to the named model and says so', async () => {
    const { gateway, sent, finals, sentModel } = harness();
    const res = await gateway.handle(
      messages({ 'x-aipp-model': 'claude-haiku-4-5' }),
    );
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sentModel()).toBe('claude-haiku-4-5');
    expect(res.headers['x-aipp-overrides']).toBe(
      'model=claude-haiku-4-5; scope=request',
    );
    expect(finals[0]).toMatchObject({
      requestedModel: 'claude-sonnet-4-5',
      routedModel: 'claude-haiku-4-5',
      routing: { policy: 'override', reason: 'named in x-aipp-model' },
    });
  });

  it('is not rewritten by the routing mode', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.mode = 'complexity';
    (config.routing.complexity as Record<string, unknown>).simple = 'glm-5.2';
    const plain = harness({ config });
    await plain.gateway.handle(messages());
    expect(plain.sent[0].url).toContain('z.ai');

    const named = harness({ config });
    await named.gateway.handle(
      messages({ 'x-aipp-model': 'claude-haiku-4-5' }),
    );
    expect(named.sent[0].url).toContain('anthropic.com');
    expect(named.sentModel()).toBe('claude-haiku-4-5');
  });

  it("can name a model of another provider, on the gateway's key", async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(messages({ 'x-aipp-model': 'glm-5.2' }));
    expect(res.status).toBe(200);
    expect(sent[0].url).toContain('z.ai');
  });

  it('refuses an unknown model before anything is sent', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      messages({ 'x-aipp-model': 'no-such-model' }),
    );
    expect(res.status).toBe(400);
    expect(errorOf(res)).toEqual({
      type: 'invalid_request_error',
      message: 'Unknown model "no-such-model" in x-aipp-model',
    });
    expect(sent).toEqual([]);
  });

  it("works on the chat surface, with that surface's error shape", async () => {
    const { gateway, sent, sentModel } = harness();
    const chat = (headers: Record<string, string>): GatewayRequest => ({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    const res = await gateway.handle(
      chat({ 'x-aipp-model': 'claude-haiku-4-5' }),
    );
    expect(res.status).toBe(200);
    expect(sentModel()).toBe('claude-haiku-4-5');
    expect(res.headers['x-aipp-overrides']).toContain('model=claude-haiku-4-5');
    const bad = await gateway.handle(chat({ 'x-aipp-fallback': 'maybe' }));
    expect(bad.status).toBe(400);
    expect(errorOf(bad).message).toBe('x-aipp-fallback must be "off"');
    expect(sent).toHaveLength(1);
  });
});

describe('x-aipp-model on a subscription credential', () => {
  const sub = { authorization: `Bearer ${OAT}` };

  it('may name another model of the same provider', async () => {
    const { gateway, sent, sentModel } = harness();
    const res = await gateway.handle(
      messages({ ...sub, 'x-aipp-model': 'claude-haiku-4-5' }),
    );
    expect(res.status).toBe(200);
    expect(sentModel()).toBe('claude-haiku-4-5');
    expect(sent[0].url).toContain('anthropic.com');
    expect(sent[0].headers.authorization).toBe(`Bearer ${OAT}`);
  });

  it('may not move the request to another provider', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      messages({ ...sub, 'x-aipp-model': 'glm-5.2' }),
    );
    expect(res.status).toBe(400);
    expect(errorOf(res).message).toBe(
      'x-aipp-model cannot move a subscription request to another provider (zai)',
    );
    expect(sent).toEqual([]);
  });
});

describe('x-aipp-fallback', () => {
  const cascade = () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'claude-sonnet-4-5',
      'glm-5.2',
    ];
    return config;
  };
  const failAnthropic: Respond = (req) =>
    req.url.includes('anthropic.com') ? overloaded() : ok();

  it("off returns the first choice's failure instead of falling back", async () => {
    const withFallback = harness({ config: cascade(), respond: failAnthropic });
    const fell = await withFallback.gateway.handle(messages());
    expect(fell.status).toBe(200);
    expect(withFallback.sent.some((r) => r.url.includes('z.ai'))).toBe(true);

    const without = harness({ config: cascade(), respond: failAnthropic });
    const res = await without.gateway.handle(
      messages({ 'x-aipp-fallback': 'off' }),
    );
    expect(res.status).toBe(529);
    expect(without.sent.every((r) => r.url.includes('anthropic.com'))).toBe(
      true,
    );
    expect(res.headers['x-aipp-overrides']).toBe('fallback=off; scope=request');
  });
});

describe('x-aipp-cache', () => {
  const cache = () =>
    new ResponseCache(
      {
        enabled: true,
        maxSizeMb: 100,
        defaultTtlSeconds: 3600,
        onlyWhenDeterministic: true,
      },
      { database: new Database(':memory:') },
    );

  it('bypass neither reads nor fills the cache', async () => {
    const { gateway, sent } = harness({ deps: { cache: cache() } });
    const bypass = { 'x-aipp-cache': 'bypass' };
    // Not filled by a bypassing request.
    await gateway.handle(messages(bypass));
    const second = await gateway.handle(messages());
    expect(sent).toHaveLength(2);
    expect(second.headers['x-aipp-cache']).toBeUndefined();
    // Filled now: a plain request is served from it, a bypassing one is not.
    const third = await gateway.handle(messages());
    expect(third.headers['x-aipp-cache']).toBe('hit');
    expect(sent).toHaveLength(2);
    const fourth = await gateway.handle(messages(bypass));
    expect(fourth.headers['x-aipp-cache']).toBeUndefined();
    expect(fourth.headers['x-aipp-overrides']).toBe(
      'cache=bypass; scope=request',
    );
    expect(sent).toHaveLength(3);
  });
});

describe('override headers and the rest of the gateway', () => {
  it('are never sent upstream', async () => {
    const { gateway, sent } = harness();
    await gateway.handle(
      messages({
        'x-aipp-model': 'claude-haiku-4-5',
        'x-aipp-cache': 'bypass',
        'x-aipp-fallback': 'off',
        'x-aipp-dynamic': 'shadow',
        'x-aipp-override-scope': 'request',
      }),
    );
    const names = Object.keys(sent[0].headers).map((k) => k.toLowerCase());
    expect(names.filter((k) => k.startsWith('x-aipp-'))).toEqual([]);
  });

  it('are not forwarded by the Codex pass-through either', () => {
    const out = forwardHeaders(
      {
        'x-aipp-model': 'gpt-5',
        'X-Aipp-Project': 'p',
        'x-aipp-session-id': 's',
        'chatgpt-account-id': 'acct',
        'user-agent': 'codex',
      },
      0,
    );
    expect(Object.keys(out).sort()).toEqual([
      'chatgpt-account-id',
      'user-agent',
    ]);
  });

  it('are ignored, and reported as ignored, when turned off', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.requestOverrides.enabled = false;
    const { gateway, sent, sentModel } = harness({ config });
    const res = await gateway.handle(
      messages({ 'x-aipp-model': 'claude-haiku-4-5' }),
    );
    expect(res.status).toBe(200);
    expect(sentModel()).toBe('claude-sonnet-4-5');
    expect(res.headers['x-aipp-overrides']).toBe(
      'model=ignored; scope=request',
    );
    expect(Object.keys(sent[0].headers)).not.toContain('x-aipp-model');
  });

  it('honour only the kinds the settings allow', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.requestOverrides.allow = ['fallback'];
    const { gateway, sentModel } = harness({ config });
    const res = await gateway.handle(
      messages({
        'x-aipp-model': 'claude-haiku-4-5',
        'x-aipp-fallback': 'off',
      }),
    );
    expect(sentModel()).toBe('claude-sonnet-4-5');
    expect(res.headers['x-aipp-overrides']).toBe(
      'fallback=off, model=ignored; scope=request',
    );
  });

  it('leave a plain request without the response header', async () => {
    const { gateway } = harness();
    const res = await gateway.handle(messages());
    expect(res.headers['x-aipp-overrides']).toBeUndefined();
  });

  it('are on by default, with every kind allowed, and change without a restart', () => {
    expect(defaultConfig().routing.requestOverrides).toEqual({
      enabled: true,
      allow: ['model', 'cache', 'fallback', 'dynamic'],
    });
    expect(
      configSchema.safeParse({
        routing: { requestOverrides: { allow: ['budget'] } },
      }).success,
    ).toBe(false);
    expect(isHotSetting('routing.requestOverrides')).toBe(true);
  });
});

describe('x-aipp-override-scope: session', () => {
  const session = { 'x-claude-code-session-id': 'sess-1' };

  it('keeps the overrides for later requests of the session', async () => {
    const { gateway, sentModel } = harness();
    const first = await gateway.handle(
      messages({
        ...session,
        'x-aipp-model': 'claude-haiku-4-5',
        'x-aipp-override-scope': 'session',
      }),
    );
    expect(first.headers['x-aipp-overrides']).toBe(
      'model=claude-haiku-4-5; scope=session',
    );
    const second = await gateway.handle(messages(session, 'again'));
    expect(sentModel()).toBe('claude-haiku-4-5');
    expect(second.headers['x-aipp-overrides']).toBe(
      'model=claude-haiku-4-5; scope=session',
    );
    // Another session, and a request without one, are not affected.
    await gateway.handle(
      messages({ 'x-claude-code-session-id': 'sess-2' }, 'other'),
    );
    expect(sentModel()).toBe('claude-sonnet-4-5');
    await gateway.handle(messages({}, 'none'));
    expect(sentModel()).toBe('claude-sonnet-4-5');
  });

  it('lets one request differ, and is cleared by an empty set', async () => {
    const { gateway, sentModel } = harness();
    await gateway.handle(
      messages({
        ...session,
        'x-aipp-model': 'claude-haiku-4-5',
        'x-aipp-override-scope': 'session',
      }),
    );
    // Headers on a request replace the session's for that request only.
    const once = await gateway.handle(
      messages({ ...session, 'x-aipp-fallback': 'off' }, 'once'),
    );
    expect(sentModel()).toBe('claude-sonnet-4-5');
    expect(once.headers['x-aipp-overrides']).toBe(
      'fallback=off; scope=request',
    );
    await gateway.handle(messages(session, 'back'));
    expect(sentModel()).toBe('claude-haiku-4-5');

    const cleared = await gateway.handle(
      messages({ ...session, 'x-aipp-override-scope': 'session' }, 'clear'),
    );
    expect(cleared.headers['x-aipp-overrides']).toBeUndefined();
    expect(sentModel()).toBe('claude-sonnet-4-5');
    await gateway.handle(messages(session, 'after'));
    expect(sentModel()).toBe('claude-sonnet-4-5');
  });

  it('needs a session', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      messages({
        'x-aipp-model': 'claude-haiku-4-5',
        'x-aipp-override-scope': 'session',
      }),
    );
    expect(res.status).toBe(400);
    expect(errorOf(res).message).toBe(
      'x-aipp-override-scope: session needs a session id header',
    );
    expect(sent).toEqual([]);
  });
});

describe('a named model and the session pin', () => {
  const session = { 'x-claude-code-session-id': 'pinned' };
  const SIMPLE = 'hi';
  const COMPLEX = 'design a distributed system architecture and implement it';
  const complexity = () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.mode = 'complexity';
    (config.routing.complexity as Record<string, unknown>).complex = 'glm-5.2';
    (config.routing.complexity as Record<string, unknown>).simple =
      'claude-sonnet-4-5';
    return config;
  };

  it('does not replace the pin of a session', async () => {
    const { gateway, finals } = harness({ config: complexity() });
    await gateway.handle(messages(session, SIMPLE));
    await gateway.handle(
      messages({ ...session, 'x-aipp-model': 'claude-haiku-4-5' }, SIMPLE),
    );
    await gateway.handle(messages(session, COMPLEX));
    expect(finals.map((e) => e.routedModel)).toEqual([
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      // Still pinned to the first model, not to the named one and not
      // re-routed by complexity.
      'claude-sonnet-4-5',
    ]);
  });

  it('is not taken as the pin when it serves the first turn', async () => {
    const { gateway, finals } = harness({ config: complexity() });
    await gateway.handle(
      messages({ ...session, 'x-aipp-model': 'claude-haiku-4-5' }, SIMPLE),
    );
    await gateway.handle(messages(session, COMPLEX));
    expect(finals.map((e) => `${e.provider}/${e.routedModel}`)).toEqual([
      'anthropic/claude-haiku-4-5',
      'zai/glm-5.2',
    ]);
  });

  it('is not overridden by a pin', async () => {
    const { gateway, finals } = harness({ config: complexity() });
    await gateway.handle(messages(session, COMPLEX));
    await gateway.handle(
      messages({ ...session, 'x-aipp-model': 'claude-haiku-4-5' }, COMPLEX),
    );
    expect(finals.map((e) => e.provider)).toEqual(['zai', 'anthropic']);
  });
});

describe('a named model and a routing policy rule', () => {
  it('is not rewritten by the rule: the request is the more specific word', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.policy.enforce = true;
    const routingPolicy = {
      version: 1,
      tasks: { review: { preferred: 'claude-opus-4-6' } },
    } as const;
    const review = { 'x-aipp-task-type': 'review' };

    const ruled = harness({ config, deps: { routingPolicy } });
    await ruled.gateway.handle(messages(review));
    expect(ruled.sentModel()).toBe('claude-opus-4-6');

    const named = harness({ config, deps: { routingPolicy } });
    await named.gateway.handle(
      messages({ ...review, 'x-aipp-model': 'claude-haiku-4-5' }),
    );
    expect(named.sentModel()).toBe('claude-haiku-4-5');
    expect(named.finals[0].routing.policy).toBe('override');
  });
});

describe('explain with override headers', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hi' }],
  };

  it('shows the route the override gives', () => {
    const { gateway } = harness();
    const plain = gateway.explain({ surface: 'anthropic_messages', body });
    expect(plain?.overrides).toBeUndefined();
    expect(plain?.hops[0].model).toBe('claude-sonnet-4-5');
    const named = gateway.explain({
      surface: 'anthropic_messages',
      body,
      headers: { 'x-aipp-model': 'claude-haiku-4-5', 'x-aipp-fallback': 'off' },
    });
    expect(named?.overrides).toBe(
      'model=claude-haiku-4-5, fallback=off; scope=request',
    );
    expect(named?.policy).toBe('override');
    expect(named?.hops.map((h) => h.model)).toEqual(['claude-haiku-4-5']);
  });

  it('refuses what a request would be refused for', () => {
    const { gateway } = harness();
    expect(() =>
      gateway.explain({
        surface: 'anthropic_messages',
        body,
        headers: { 'x-aipp-model': 'no-such-model' },
      }),
    ).toThrow('Unknown model "no-such-model" in x-aipp-model');
    expect(() =>
      gateway.explain({
        surface: 'anthropic_messages',
        body,
        headers: {
          authorization: `Bearer ${OAT}`,
          'x-aipp-model': 'glm-5.2',
        },
      }),
    ).toThrow('cannot move a subscription request');
  });
});
