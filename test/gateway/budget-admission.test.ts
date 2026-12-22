/**
 * Soft spend admission on every surface (Task 36).
 *
 * Acceptance: Responses and Chat traffic is budgeted; each dispatched hop
 * holds a reservation that its usage event settles; a busy ledger yields an
 * overload response; nothing is sent for a refused or departed client.
 */

import { describe, it, expect, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import {
  BudgetManager,
  DEFAULT_UNPRICED_SETTINGS,
  BudgetSink,
  type BudgetConfig,
} from '../../src/ops/budget/index.js';
import {
  estimateInputTokens,
  maxOutputTokens,
} from '../../src/ops/budget/liability.js';
import { applySqlitePragmas } from '../../src/ops/sqlite.js';
import { fixedPricing, inOut, snapshotOf } from '../ops/pricing-fixture.js';

const dir = mkdtempSync(join(tmpdir(), 'aipp-admission-'));
const opened: Database.Database[] = [];
afterAll(() => {
  for (const db of opened) if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;

// $1/$5 per 1M for haiku, $2.5/$10 for gpt-4o, $1/$1 for glm-5.2.
const PRICING = fixedPricing(
  snapshotOf([
    ...inOut('anthropic', 'claude-haiku-4-5', 1, 5),
    ...inOut('openai', 'gpt-4o', 2.5, 10),
    ...inOut('zai', 'glm-5.2', 1, 1),
  ]),
);

const anthropicOk = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1000, output_tokens: 100 },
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
  usage: { prompt_tokens: 1000, completion_tokens: 100 },
});
const responsesOk = JSON.stringify({
  id: 'r1',
  object: 'response',
  status: 'completed',
  output: [],
  usage: { input_tokens: 1000, output_tokens: 100 },
});

function budgetConfig(over: Partial<BudgetConfig> = {}): BudgetConfig {
  return {
    enabled: true,
    dailyUsd: 100,
    hourlyUsd: 100,
    perRequestUsd: 10,
    onBreach: 'block',
    downgradeTo: 'claude-haiku-4-5',
    alertThresholds: [],
    ...over,
  };
}

function harness(
  options: {
    budget?: BudgetConfig;
    database?: Database.Database;
    config?: Config;
    respond?: (req: TransportRequest) => { status: number; body?: string };
  } = {},
) {
  const budget = new BudgetManager(options.budget ?? budgetConfig(), {
    database: options.database ?? new Database(':memory:'),
    pricing: PRICING,
  });
  const sinks = new EventSinkRegistry();
  sinks.register(new BudgetSink(budget));
  const events: CanonicalUsageEvent[] = [];
  sinks.register({
    name: 'capture',
    onAttemptFinal: (e) => {
      events.push(e);
    },
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    const r = options.respond?.(req) ?? { status: 200 };
    const body =
      r.body ??
      (req.url.includes('/responses')
        ? responsesOk
        : req.url.includes('/chat/completions')
          ? chatOk
          : anthropicOk);
    return { status: r.status, headers: {}, body };
  };
  const gateway = createGateway({
    config:
      options.config ?? attestNoTraining(allowChinaHosted(defaultConfig())),
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
    budget,
  });
  return { gateway, budget, sent, events, sinks };
}

const messages = (
  model = 'claude-haiku-4-5',
  extra: Record<string, unknown> = {},
): GatewayRequest => ({
  method: 'POST',
  url: '/v1/messages',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model,
    max_tokens: 1000,
    messages: [{ role: 'user', content: 'hi' }],
    ...extra,
  }),
});
const responses = (): GatewayRequest => ({
  method: 'POST',
  url: '/v1/responses',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'gpt-4o',
    input: 'hi',
    max_output_tokens: 1000,
  }),
});
const chat = (): GatewayRequest => ({
  method: 'POST',
  url: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'gpt-4o',
    max_tokens: 1000,
    messages: [{ role: 'user', content: 'hi' }],
  }),
});

describe('admission on every surface', () => {
  it.each([
    ['messages', messages],
    ['responses', responses],
    ['chat', chat],
  ])('%s reserves, dispatches and settles one hop', async (_name, req) => {
    const { gateway, budget, sent, sinks } = harness();
    const res = await gateway.handle(req());
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    await sinks.drain();
    expect(await budget.ledger.listOpen()).toHaveLength(0);
    const status = budget.getStatus();
    expect(status.dailyLiability).toBe(0);
    expect(status.dailySpend).toBeGreaterThan(0);
  });

  it.each([
    ['responses', responses, 'budget_exceeded'],
    ['chat', chat, 'budget_exceeded'],
  ])(
    '%s traffic is blocked once the window is spent',
    async (_name, req, code) => {
      const { gateway, budget, sent } = harness({
        budget: budgetConfig({ hourlyUsd: 1 }),
      });
      budget.recordSpend(1, 'gpt-4o');
      const res = await gateway.handle(req());
      expect(res.status).toBe(429);
      expect(String(res.body)).toContain(code);
      expect(sent).toHaveLength(0);
    },
  );

  it('blocks messages on the per-request ceiling from max_tokens', async () => {
    // 200k output tokens of haiku at $5/1M = $1 > $0.5.
    const { gateway, sent, events } = harness({
      budget: budgetConfig({ perRequestUsd: 0.5 }),
    });
    const res = await gateway.handle(
      messages('claude-haiku-4-5', { max_tokens: 200_000 }),
    );
    expect(res.status).toBe(429);
    expect(String(res.body)).toContain('per-request');
    expect(sent).toHaveLength(0);
    expect(events.at(-1)?.outcome).toBe('budget_exceeded');
  });

  it('reserves the estimated liability until the hop settles', async () => {
    const { budget } = harness();
    const liability = budget.estimateLiability(
      'anthropic',
      'claude-haiku-4-5',
      {
        max_tokens: 1000,
        messages: [{ role: 'user', content: 'hi' }],
      },
    );
    // 'user' + 'hi' = 6 chars = 2 tokens at $1/1M; 1000 output at $5/1M.
    expect(liability).toBeCloseTo(0.005 + 2e-6, 12);
    await budget.admit({
      attemptId: 'inflight',
      logicalRequestId: 'l',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      liabilityUsd: liability,
    });
    expect(budget.getStatus().dailyLiability).toBeCloseTo(0.005 + 2e-6, 12);
    // Task 102: a model without a price is estimated at the dearest
    // Anthropic rate known (before, it had no estimate and reserved $0).
    expect(
      budget.estimateLiability('anthropic', 'unpriced-model', {}),
    ).toBeGreaterThan(0);
    expect(budget.assessHop('anthropic', 'unpriced-model', {}).basis).toBe(
      'fallback',
    );
    // A provider the snapshot does not know at all still has none.
    expect(budget.estimateLiability('acme', 'acme-1', {})).toBeUndefined();
  });
});

describe('models without a price (Task 102)', () => {
  // The snapshot of these tests has no price for claude-sonnet-4-5.
  const UNPRICED = 'claude-sonnet-4-5';
  const unpriced = (action: 'fallback' | 'refuse') => ({
    ...DEFAULT_UNPRICED_SETTINGS,
    action,
  });

  it('reserves and books such a hop at the fallback price', async () => {
    // Before Task 102 it reserved $0 and booked nothing.
    const { gateway, budget, sent, sinks } = harness();
    const res = await gateway.handle(messages(UNPRICED));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    await sinks.drain();
    // 1000 input and 100 output tokens at haiku's $1 / $5 per 1M, the only
    // Anthropic price known here.
    expect(budget.getStatus().dailySpend).toBeCloseTo(0.0015, 9);
    expect(budget.getStatus().fallbackPricedEvents).toBe(1);
    expect(await budget.ledger.listOpen()).toHaveLength(0);
  });

  it('blocks on the per-request ceiling at the fallback price', async () => {
    const { gateway, sent } = harness({
      budget: budgetConfig({ perRequestUsd: 0.001 }),
    });
    const res = await gateway.handle(messages(UNPRICED));
    expect(res.status).toBe(429);
    expect(sent).toHaveLength(0);
  });

  it('does not send it at all when the action is refuse', async () => {
    const { gateway, budget, sent } = harness({
      budget: budgetConfig({ unpriced: unpriced('refuse') }),
    });
    const res = await gateway.handle(messages(UNPRICED));
    expect(res.status).toBe(429);
    expect(String(res.body)).toContain(
      'No price is known for anthropic/claude-sonnet-4-5',
    );
    expect(String(res.body)).toContain('budget.unpriced.action');
    expect(sent).toHaveLength(0);
    expect(await budget.ledger.listOpen()).toHaveLength(0);
  });

  it('still sends a priced model when the action is refuse', async () => {
    const { gateway, sent } = harness({
      budget: budgetConfig({ unpriced: unpriced('refuse') }),
    });
    expect((await gateway.handle(messages())).status).toBe(200);
    expect((await gateway.handle(chat())).status).toBe(200);
    // Priced for input and output, with no cache-write price in the
    // snapshot: the cache part is derived, the model is not "unpriced".
    const cached = messages('claude-haiku-4-5', {
      system: [
        { type: 'text', text: 's', cache_control: { type: 'ephemeral' } },
      ],
    });
    expect((await gateway.handle(cached)).status).toBe(200);
    expect(sent).toHaveLength(3);
  });
});

describe('onBreach downgrade (Task 60.2)', () => {
  // Before, `downgrade` admitted the breaching request unchanged and
  // budget.downgradeTo was never read.
  const sentModel = (req: TransportRequest) =>
    (JSON.parse(req.body as string) as { model: string }).model;

  it('sends a request to downgradeTo once a window ceiling is reached', async () => {
    // One haiku call books $0.0015, over the $0.001 hourly ceiling.
    const { gateway, sent } = harness({
      budget: budgetConfig({ hourlyUsd: 0.001, onBreach: 'downgrade' }),
    });
    expect((await gateway.handle(messages())).status).toBe(200);
    const res = await gateway.handle(messages('claude-sonnet-4-5'));
    expect(res.status).toBe(200);
    expect(sentModel(sent[1])).toBe('claude-haiku-4-5');
    expect(res.headers['x-aipp-downgraded']).toBe('true');
    expect(res.headers['x-aipp-original-model']).toBe('claude-sonnet-4-5');
    expect(res.headers['x-aipp-downgrade-reason']).toContain('hourly');
  });

  it('leaves the model alone below the ceiling and under block', async () => {
    const below = harness({ budget: budgetConfig({ onBreach: 'downgrade' }) });
    const r1 = await below.gateway.handle(messages('claude-sonnet-4-5'));
    expect(sentModel(below.sent[0])).toBe('claude-sonnet-4-5');
    expect(r1.headers['x-aipp-downgraded']).toBeUndefined();

    const block = harness({
      budget: budgetConfig({ hourlyUsd: 0.001, onBreach: 'block' }),
    });
    await block.gateway.handle(messages());
    expect(
      (await block.gateway.handle(messages('claude-sonnet-4-5'))).status,
    ).toBe(429);
    expect(block.sent).toHaveLength(1);
  });
});

describe('a hop that never reached the provider (Task 60.3)', () => {
  // undici wraps the socket error: TypeError('fetch failed', { cause }).
  const fetchFailed = (code: string) =>
    new TypeError('fetch failed', {
      cause: Object.assign(new Error(code), { code }),
    });
  const noFallback = (() => {
    const c = attestNoTraining(allowChinaHosted(defaultConfig()));
    c.routing.retry.maxRetries = 0;
    return c;
  })();

  for (const code of [
    'ECONNREFUSED',
    'ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT',
    'AIPP_EGRESS_BLOCKED',
  ]) {
    it(`releases the reservation after ${code}`, async () => {
      const { gateway, budget } = harness({
        config: noFallback,
        respond: () => {
          throw fetchFailed(code);
        },
      });
      expect((await gateway.handle(messages())).status).toBeGreaterThanOrEqual(
        500,
      );
      expect(await budget.ledger.listOpen()).toEqual([]);
    });
  }

  it('keeps the liability when the connection dropped after sending', async () => {
    const { gateway, budget } = harness({
      config: noFallback,
      respond: () => {
        throw fetchFailed('ECONNRESET');
      },
    });
    await gateway.handle(messages());
    expect(await budget.ledger.listOpen()).toHaveLength(1);
  });
});

describe('fallback hops are admitted separately', () => {
  it('a complete upstream error releases its liability, the winner settles', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'claude-haiku-4-5',
      'glm-5.2',
    ];
    const { gateway, budget, sent, sinks } = harness({
      config,
      respond: (req) =>
        req.url.includes('anthropic.com')
          ? { status: 429, body: '{}' }
          : { status: 200 },
    });
    const res = await gateway.handle(messages());
    expect(res.status).toBe(200);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    await sinks.drain();
    // Owner decision Q12 (B): a complete 429 generated nothing, so it is a
    // known zero and its reservation is released, not held as uncertain.
    expect(sent.some((r) => r.url.includes('anthropic.com'))).toBe(true);
    expect(await budget.ledger.listOpen()).toEqual([]);
  });
});

describe('ledger busy and client departure', () => {
  it.each([
    ['messages', messages, 529],
    ['responses', responses, 503],
    ['chat', chat, 503],
  ])(
    '%s answers with an overload response when the ledger is locked',
    async (_n, req, status) => {
      const path = join(dir, `busy-${_n}.db`);
      const holder = new Database(path);
      opened.push(holder);
      const contender = new Database(path);
      opened.push(contender);
      const { gateway, sent } = harness({ database: contender });
      applySqlitePragmas(contender, { synchronous: 'full', busyTimeoutMs: 0 });
      holder.exec('BEGIN IMMEDIATE');
      try {
        const res = await gateway.handle(req());
        expect(res.status).toBe(status);
        expect(sent).toHaveLength(0);
      } finally {
        holder.exec('ROLLBACK');
      }
    },
  );

  it('does not send for a client that left, and releases its reservation', async () => {
    const { gateway, budget, sent, events } = harness();
    const controller = new AbortController();
    controller.abort();
    await gateway.handle({ ...messages(), signal: controller.signal });
    expect(sent).toHaveLength(0);
    expect(events.at(-1)?.outcome).toBe('client_cancelled');
    expect(await budget.ledger.listOpen()).toHaveLength(0);
    expect(budget.getStatus().dailyLiability).toBe(0);
  });

  it('does not admit subscription traffic', async () => {
    const { gateway, budget, sent } = harness({
      budget: budgetConfig({ hourlyUsd: 0 }),
    });
    const res = await gateway.handle({
      ...messages(),
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-ant-oat01-subscriptiontoken000000',
      },
    });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(await budget.ledger.listOpen()).toHaveLength(0);
  });
});

describe('liability estimate', () => {
  it('counts text, not base64 image bytes', () => {
    const settings = {
      charsPerToken: 3,
      defaultMaxOutputTokens: 4096,
      imageTokens: 1600,
    };
    const image = {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'A'.repeat(1_000_000),
      },
    };
    const url = {
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${'B'.repeat(500_000)}` },
    };
    expect(
      estimateInputTokens({ messages: [{ content: 'abcdef' }] }, settings),
    ).toBe(2);
    expect(
      estimateInputTokens({ messages: [{ content: [image, url] }] }, settings),
    ).toBe(3200 + 5);
  });

  it('reads the output ceiling of each protocol, else the default', () => {
    const settings = {
      charsPerToken: 3,
      defaultMaxOutputTokens: 4096,
      imageTokens: 1600,
    };
    expect(maxOutputTokens({ max_tokens: 10 }, settings)).toBe(10);
    expect(maxOutputTokens({ max_output_tokens: 20 }, settings)).toBe(20);
    expect(maxOutputTokens({ max_completion_tokens: 30 }, settings)).toBe(30);
    expect(maxOutputTokens({}, settings)).toBe(4096);
    expect(maxOutputTokens({ max_tokens: -1 }, settings)).toBe(4096);
  });
});

describe('lossless spend sink', () => {
  it('never drops budget events when the queue is past its limit', async () => {
    const warnings: string[] = [];
    const sinks = new EventSinkRegistry({
      queueLimit: 2,
      warn: (m) => warnings.push(m),
    });
    const seen: string[] = [];
    sinks.register({
      name: 'budget-like',
      lossless: true,
      onAttemptFinal: async (e) => {
        await new Promise((r) => setTimeout(r, 1));
        seen.push(e.attemptId);
      },
    });
    for (let i = 0; i < 7; i++) {
      sinks.emitAttemptFinal({ attemptId: `a${i}` } as CanonicalUsageEvent);
    }
    await sinks.drain();
    expect(seen).toEqual(['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
    expect(warnings.join()).toMatch(/lossless: nothing dropped/);
  });
});
