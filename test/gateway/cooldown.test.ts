/**
 * Circuit breaker in the request path (epic AIPP-10, subtask 10.4;
 * FR-ROUTE-011; Task 106).
 *
 * What is skipped, for how long, what the client is told, and what is never
 * skipped. The upstream is a fake transport that counts its calls per
 * provider and model; the clock is the test's.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayDeps,
  type GatewayRequest,
  type GatewayResponse,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import type { Config } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type {
  Transport,
  TransportRequest,
  TransportResponse,
} from '../../src/providers/types.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  ZAI_API_KEY: 'zk',
  OPENAI_API_KEY: 'sk-openai-envkey',
  DEEPSEEK_API_KEY: 'sk-deepseek-envkey',
} as NodeJS.ProcessEnv;

const anthropicOk = JSON.stringify({
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});

const chatOk = JSON.stringify({
  id: 'chat-ok',
  choices: [
    { finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});

function baseConfig(): Config {
  return attestNoTraining(allowChinaHosted(defaultConfig()));
}

function cascade(models: string[], allowedFails?: number): Config {
  const config = baseConfig();
  config.routing.mode = 'cascade';
  (config.routing.cascade as Record<string, unknown>).models = models;
  if (allowedFails !== undefined) {
    config.routing.cooldown.allowedFails = allowedFails;
  }
  return config;
}

function messages(
  model: string,
  headers: Record<string, string> = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model,
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };
}

/** Which provider and model an upstream request was for. */
function target(req: TransportRequest): string {
  const provider = req.url.includes('anthropic.com')
    ? 'anthropic'
    : req.url.includes('deepseek')
      ? 'deepseek'
      : req.url.includes('openai.com')
        ? 'openai'
        : 'zai';
  const model = (JSON.parse(req.body ?? '{}') as { model?: string }).model;
  return `${provider}:${model ?? '?'}`;
}

type Answer = TransportResponse | Error;

/**
 * A gateway over a transport that answers by provider and model. `answer`
 * returns the response, or an error to throw.
 */
function harness(
  answer: (key: string, req: TransportRequest) => Answer | Promise<Answer>,
  options: { config?: Config; extra?: Partial<GatewayDeps> } = {},
) {
  const calls: string[] = [];
  const events: CanonicalUsageEvent[] = [];
  let t = 1_800_000_000_000;
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const transport: Transport = async (req) => {
    const key = target(req);
    calls.push(key);
    const result = await answer(key, req);
    if (result instanceof Error) {
      throw result;
    }
    return result;
  };
  const gateway = createGateway({
    config: options.config ?? baseConfig(),
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
    outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
    now: () => t,
    sleep: async () => undefined,
    random: () => 0.5,
    ...options.extra,
  });
  return {
    gateway,
    calls,
    events,
    advance: (ms: number) => {
      t += ms;
    },
    count: (key: string) => calls.filter((c) => c === key).length,
  };
}

const ok = (body: string): TransportResponse => ({
  status: 200,
  headers: {},
  body,
});
const status = (
  code: number,
  headers: Record<string, string> = {},
): TransportResponse => ({
  status: code,
  headers,
  body: '{"error":{"message":"upstream said no"}}',
});

function errorType(res: GatewayResponse): string | undefined {
  return (JSON.parse(res.body) as { error?: { type?: string } }).error?.type;
}

const SONNET = 'anthropic:claude-sonnet-4-5';
const HAIKU = 'anthropic:claude-haiku-4-5';

describe('provider cooldown skip', () => {
  it('skips a cooling provider on the next request without dispatching to it', async () => {
    const h = harness(
      (key) => (key.startsWith('anthropic') ? status(429) : ok(chatOk)),
      { config: cascade(['claude-sonnet-4-5', 'glm-5.2']) },
    );
    // First request: the 429 opens the breaker, glm serves the request.
    const r1 = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(r1.status).toBe(200);
    expect(h.count(SONNET)).toBe(1);
    expect(h.calls).toHaveLength(2);

    // Second request: anthropic is cooling and is skipped entirely.
    const r2 = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(r2.status).toBe(200);
    expect(h.count(SONNET)).toBe(1); // NOT dispatched again
    expect(h.calls).toHaveLength(3);
  });
});

describe('a rate limit (429)', () => {
  it('is believed at once, for the time the provider named', async () => {
    let limited = true;
    const h = harness(() =>
      limited ? status(429, { 'Retry-After': '7' }) : ok(anthropicOk),
    );
    const first = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(first.status).toBe(429);
    expect(h.count(SONNET)).toBe(1);

    // No second and third call to count to a threshold: refused locally.
    h.advance(2_000);
    const second = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(h.count(SONNET)).toBe(1);
    expect(second.status).toBe(429);
    expect(errorType(second)).toBe('rate_limit_error');
    expect(second.headers['retry-after']).toBe('5'); // 7 s minus the 2 gone
    expect(second.body).toContain('rate limited claude-sonnet-4-5');
    expect(h.events.at(-1)?.outcome).toBe('provider_rate_limited');

    // When the time has passed the provider is called again.
    limited = false;
    h.advance(5_000);
    const third = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(third.status).toBe(200);
    expect(h.count(SONNET)).toBe(2);
  });

  it('waits rateLimitSeconds when the provider named no time', async () => {
    const config = baseConfig();
    config.routing.cooldown.rateLimitSeconds = 30;
    const h = harness(() => status(429), { config });
    await h.gateway.handle(messages('claude-sonnet-4-5'));
    const refused = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(h.count(SONNET)).toBe(1);
    expect(refused.headers['retry-after']).toBe('30');
  });

  it('reads the reset of an empty bucket when there is no retry-after', async () => {
    const h = harness(() =>
      status(429, {
        'anthropic-ratelimit-requests-remaining': '0',
        'anthropic-ratelimit-requests-reset': new Date(
          1_800_000_000_000 + 12_000,
        ).toISOString(),
      }),
    );
    await h.gateway.handle(messages('claude-sonnet-4-5'));
    const refused = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(refused.headers['retry-after']).toBe('12');
  });

  it('does not block another model of the same provider', async () => {
    const h = harness((key) =>
      key === SONNET ? status(429) : ok(anthropicOk),
    );
    await h.gateway.handle(messages('claude-sonnet-4-5'));
    const other = await h.gateway.handle(messages('claude-haiku-4-5'));
    expect(other.status).toBe(200);
    expect(h.count(HAIKU)).toBe(1);
    // Before Task 106 the breaker was per provider: haiku was skipped too.
  });

  it('tries another account of the same provider before another provider', async () => {
    let n = 0;
    const h = harness(
      (key) => {
        n += 1;
        return key.startsWith('anthropic') && n === 1
          ? status(429)
          : ok(key.startsWith('anthropic') ? anthropicOk : chatOk);
      },
      {
        config: cascade(['claude-sonnet-4-5', 'glm-5.2']),
        extra: {
          accountsFor: (p) => (p === 'anthropic' ? ['acct-a', 'acct-b'] : []),
        },
      },
    );
    const res = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(res.status).toBe(200);
    // The second account has its own quota: glm was never needed.
    expect(h.calls).toEqual([SONNET, SONNET]);
    expect(h.events[0].routing.accountLabel).toBe('acct-b');

    // Only the first account is cooling: the next request skips it.
    await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(h.calls).toEqual([SONNET, SONNET, SONNET]);
    expect(h.events[1].routing.accountLabel).toBe('acct-b');
  });
});

describe('an overloaded model (529, 503)', () => {
  it('fails over at once, without trying another account', async () => {
    const h = harness(
      (key) => (key.startsWith('anthropic') ? status(529) : ok(chatOk)),
      {
        config: cascade(['claude-sonnet-4-5', 'glm-5.2']),
        extra: {
          accountsFor: (p) => (p === 'anthropic' ? ['acct-a', 'acct-b'] : []),
        },
      },
    );
    const res = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(res.status).toBe(200);
    // The model is overloaded for every account: straight to glm.
    expect(h.calls).toEqual([SONNET, 'zai:glm-5.2']);
  });

  it('opens after the failure threshold, for that model only', async () => {
    const h = harness((key) =>
      key === SONNET ? status(529) : ok(anthropicOk),
    );
    for (let i = 0; i < 3; i += 1) {
      const res = await h.gateway.handle(messages('claude-sonnet-4-5'));
      expect(res.status).toBe(529); // the provider's own answer, relayed
    }
    expect(h.count(SONNET)).toBe(3);

    const refused = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(h.count(SONNET)).toBe(3); // not dispatched
    expect(refused.status).toBe(529);
    expect(errorType(refused)).toBe('overloaded_error');
    expect(refused.headers['retry-after']).toBe('120');
    expect(refused.body).toContain('cooling down after repeated failures');
    expect(h.events.at(-1)?.outcome).toBe('provider_overloaded');

    const other = await h.gateway.handle(messages('claude-haiku-4-5'));
    expect(other.status).toBe(200);
  });

  it('believes a 503 that names a time, for the whole model', async () => {
    const h = harness((key) =>
      key === SONNET ? status(503, { 'retry-after': '40' }) : ok(anthropicOk),
    );
    await h.gateway.handle(messages('claude-sonnet-4-5'));
    const refused = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(h.count(SONNET)).toBe(1);
    expect(refused.headers['retry-after']).toBe('40');
  });
});

describe('an unreachable provider', () => {
  it('is skipped for every model once its connections keep failing', async () => {
    const refused = Object.assign(new Error('refused'), {
      code: 'ECONNREFUSED',
    });
    const h = harness((key) =>
      key.startsWith('anthropic') ? refused : ok(chatOk),
    );
    // One request: the first try and two retries, three failures.
    const first = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(first.status).toBeGreaterThanOrEqual(500);
    expect(h.count(SONNET)).toBe(3);

    // Nothing was sent, so it is the endpoint: another model is skipped too.
    const other = await h.gateway.handle(messages('claude-haiku-4-5'));
    expect(h.count(HAIKU)).toBe(0);
    expect(other.headers['retry-after']).toBe('120');
  });
});

describe('the half-open probe', () => {
  it('lets one request through and holds the others until it reports', async () => {
    let mode: 'limited' | 'held' | 'ok' = 'limited';
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness(async () => {
      if (mode === 'limited') {
        return status(429, { 'retry-after': '5' });
      }
      if (mode === 'held') {
        await held;
      }
      return ok(anthropicOk);
    });
    await h.gateway.handle(messages('claude-sonnet-4-5'));
    h.advance(5_000);

    mode = 'held';
    const probe = h.gateway.handle(messages('claude-sonnet-4-5'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.count(SONNET)).toBe(2); // the probe is out

    const waiting = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(h.count(SONNET)).toBe(2); // held back, not a second probe
    expect(waiting.status).toBe(529);
    expect(waiting.headers['retry-after']).toBeDefined();

    release();
    expect((await probe).status).toBe(200);
    mode = 'ok';
    const after = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(after.status).toBe(200);
    expect(h.count(SONNET)).toBe(3);
  });
});

describe('a probe answered with a client error', () => {
  it('closes the breaker: the provider is answering again', async () => {
    let mode: 'limited' | 'bad-request' | 'ok' = 'limited';
    const h = harness(() =>
      mode === 'limited'
        ? status(429, { 'retry-after': '5' })
        : mode === 'bad-request'
          ? status(400)
          : ok(anthropicOk),
    );
    await h.gateway.handle(messages('claude-sonnet-4-5'));
    h.advance(5_000);
    mode = 'bad-request';
    const probe = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(probe.status).toBe(400);
    // Not held for a probe that already came back.
    mode = 'ok';
    const next = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(next.status).toBe(200);
    expect(h.count(SONNET)).toBe(3);
  });
});

describe('a pinned subscription route', () => {
  const subscription = {
    authorization: 'Bearer sk-ant-oat01-subscriptiontoken000000',
  };

  it('is never refused by the breaker: every request reaches Anthropic', async () => {
    const h = harness(() => status(429, { 'retry-after': '3600' }));
    for (let i = 0; i < 4; i += 1) {
      const res = await h.gateway.handle(
        messages('claude-sonnet-4-5', subscription),
      );
      // Anthropic's own refusal, with its own retry-after, every time.
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('3600');
      expect(res.body).toContain('upstream said no');
    }
    expect(h.count(SONNET)).toBe(4);
  });

  it('does not make an API-key request wait for the subscription limit', async () => {
    const h = harness((_key, req) =>
      String(req.headers.authorization ?? '').includes('sk-ant-oat01')
        ? status(429, { 'retry-after': '3600' })
        : ok(anthropicOk),
    );
    await h.gateway.handle(messages('claude-sonnet-4-5', subscription));
    // Another credential has another quota.
    const res = await h.gateway.handle(messages('claude-sonnet-4-5'));
    expect(res.status).toBe(200);
    expect(h.count(SONNET)).toBe(2);
  });
});

describe('retry-after on a translated error', () => {
  it('reaches a Messages client whose request went to a chat upstream', async () => {
    const h = harness(() => status(429, { 'Retry-After': '9' }));
    const res = await h.gateway.handle(messages('glm-5.2'));
    expect(res.status).toBe(429);
    expect(errorType(res)).toBe('rate_limit_error');
    expect(res.headers['retry-after']).toBe('9');
  });

  it('reaches a chat client whose request went to Anthropic', async () => {
    const h = harness(() => status(429, { 'retry-after': '11' }));
    const res = await h.gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('11');
  });

  it('reaches a Responses client whose request went to a chat upstream', async () => {
    const h = harness(() =>
      status(429, {
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '13s',
      }),
    );
    const res = await h.gateway.handle({
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek', input: 'hello' }),
    });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('13');
  });

  it('is not invented when the provider named no time', async () => {
    const h = harness(() => status(500));
    const res = await h.gateway.handle(messages('glm-5.2'));
    expect(res.headers['retry-after']).toBeUndefined();
  });
});
