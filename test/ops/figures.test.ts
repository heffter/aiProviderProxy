/**
 * Task 146: figures the owner acts on, checked against numbers worked out by
 * hand. The prices are made up and easy to add: USD per million tokens.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  priceMessagesUsage,
  type PriceSnapshot,
} from '../../src/ops/pricing/snapshot.js';
import { windowPressure } from '../../src/routing/dynamic.js';
import {
  buildShadowReport,
  priceEntryAt,
  type ShadowDecision,
} from '../../src/ops/savings/report.js';
import {
  burnIntervals,
  claudeReadings,
} from '../../src/ops/subscription/burn.js';
import {
  planStopped,
  windowReportLines,
  type WindowSnapshot,
} from '../../src/ops/subscription/windows.js';
import { failedCallUsd } from '../../src/ops/replay/failed-call.js';
import {
  estimateRun,
  runReplay,
  type ReplayTurn,
} from '../../src/ops/replay/replay.js';
import {
  MIN_JUDGED,
  councilEvalLines,
  runCouncilEval,
  summarizeCouncilEval,
  type QuestionResult,
} from '../../src/ops/council-eval/eval.js';
import { defaultConfig } from '../../src/config/index.js';
import { runCouncil } from '../../src/council/core.js';
import { councilHost } from '../../src/council/host.js';
import {
  ShadowRecorder,
  type ShadowRecord,
} from '../../src/routing/dynamic-shadow.js';
import {
  BudgetManager,
  DEFAULT_BUDGET_CONFIG,
} from '../../src/ops/budget/budget.js';
import { parseCodexHeaders } from '../../src/gateway/codex-passthrough.js';
import { statusLine } from '../../src/ops/statusline/statusline.js';
import { HistorySummarizer } from '../../src/ops/dashboard/data.js';
import { shadowLines } from '../../src/cli/operator.js';
import { resolveModel } from '../../src/models/index.js';
import type { HistoryEntry } from '../../src/ops/trackers/history-sink.js';

const M = 1e-6;
const snapshot = {
  schemaVersion: 1,
  source: 'tokemetry',
  fetchedAt: '2026-12-25T00:00:00Z',
  expiresAt: '2099-01-01T00:00:00Z',
  activeOn: '2026-12-25',
  models: {
    'anthropic/claude-opus-5-5': {
      input: 10 * M,
      output: 50 * M,
      cacheRead: 1 * M,
      cacheWriteShort: 12.5 * M,
      cacheWriteLong: 20 * M,
    },
    'anthropic/claude-haiku-5-5': {
      input: 1 * M,
      output: 5 * M,
      cacheRead: 0.1 * M,
      cacheWriteShort: 1.25 * M,
      cacheWriteLong: 2 * M,
    },
    // OpenAI has no price for writing to the cache.
    'openai/gpt-5.5': { input: 2 * M, output: 10 * M, cacheRead: 0.2 * M },
  },
} as PriceSnapshot;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-figures-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the price of an answer on the Messages surface', () => {
  const usage = {
    input_tokens: 10_000,
    cache_read_input_tokens: 20_000,
    output_tokens: 500,
  };

  it('is the same sum for a provider that counts cached tokens in', () => {
    // 10000 x 2 + 20000 x 0.2 + 500 x 10 = 20000 + 4000 + 5000 per million.
    expect(
      priceMessagesUsage(
        snapshot,
        { provider: 'openai', model: 'gpt-5.5' },
        usage,
      ),
    ).toBeCloseTo(0.029, 9);
    // 10000 x 10 + 20000 x 1 + 500 x 50.
    expect(
      priceMessagesUsage(
        snapshot,
        { provider: 'anthropic', model: 'claude-opus-5-5' },
        usage,
      ),
    ).toBeCloseTo(0.145, 9);
  });

  it('tells a one-hour cache write from a five-minute one', () => {
    const write = (oneHour?: number) =>
      priceMessagesUsage(
        snapshot,
        { provider: 'anthropic', model: 'claude-opus-5-5' },
        {
          cache_creation_input_tokens: 10_000,
          ...(oneHour !== undefined
            ? { cache_creation: { ephemeral_1h_input_tokens: oneHour } }
            : {}),
        },
      );
    expect(write()).toBeCloseTo(0.125, 9);
    expect(write(10_000)).toBeCloseTo(0.2, 9);
    expect(write(4_000)).toBeCloseTo(0.155, 9);
  });

  it('is what the council books', async () => {
    const reply = await councilHost({
      pricing: () => snapshot,
      charsPerToken: 4,
      handle: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ content: [{ type: 'text', text: 'x' }], usage }),
      }),
    }).complete({ model: 'gpt-5.5', prompt: 'q', maxTokens: 9 });
    expect(reply.costUsd).toBeCloseTo(0.029, 9);
  });
});

describe('the worst case of a replay', () => {
  it('knows that the prompt is written to the cache', () => {
    const asked: unknown[] = [];
    const turn = (cache_control?: object): ReplayTurn => ({
      id: 't',
      request: {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'x',
                ...(cache_control ? { cache_control } : {}),
              },
            ],
          },
        ],
      },
      reference: { text: '', toolCalls: [] },
      inputTokens: 1000,
    });
    estimateRun(
      [
        turn(),
        turn({ type: 'ephemeral' }),
        turn({ type: 'ephemeral', ttl: '1h' }),
      ],
      { candidates: ['claude-opus-5-5'], judge: 'gpt-5.5', maxTokens: 10 },
      {
        estimate: (model, _input, _output, cacheWrite) => {
          if (model !== 'gpt-5.5') asked.push(cacheWrite);
          return 0;
        },
      },
    );
    expect(asked).toEqual([undefined, 'short', 'long']);
  });
});

describe('the pressure of the subscription windows', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  const hour = 3_600_000;
  const limits = { softLimit: 0.8, hardLimit: 1 };
  const read = (
    windows: WindowSnapshot['windows'],
    status?: string,
    observedAt = now - 7 * hour,
  ): WindowSnapshot => ({
    account: 'a',
    observedAt,
    ...(status ? { status } : {}),
    windows,
  });
  const five = (
    resetsAt: number | undefined,
    utilization = 1,
    status = 'rejected',
  ) => ({
    window: '5h',
    utilization,
    status,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  });

  it('is gone once a used-up window has reset', () => {
    const past = now - 6 * hour;
    expect(
      windowPressure(read([five(past)], 'rejected'), limits, now).factor,
    ).toBe(0);
    expect(
      windowPressure(read([five(past, 0.95, 'allowed')]), limits, now).factor,
    ).toBe(0);
    // Beside another window that still runs and has room.
    const week = { window: '7d', utilization: 0.2, resetsAt: now + 48 * hour };
    expect(
      windowPressure(read([five(past), week], 'rejected'), limits, now).factor,
    ).toBe(0);
  });

  it('is there while the window runs, or as long as nothing says otherwise', () => {
    const soon = now + hour;
    expect(windowPressure(read([five(soon)]), limits, now).factor).toBe(
      Infinity,
    );
    const allowed = { window: '7d', utilization: 0.1, resetsAt: soon };
    expect(
      windowPressure(read([allowed], 'rejected'), limits, now).factor,
    ).toBe(Infinity);
    // No reset time: until its own length has passed.
    expect(
      windowPressure(
        read([five(undefined)], undefined, now - hour),
        limits,
        now,
      ).factor,
    ).toBe(Infinity);
    expect(windowPressure(read([five(undefined)]), limits, now).factor).toBe(0);
  });

  it('is not shown as high in the report either', () => {
    const text = windowReportLines(
      [read([five(now - hour, 0.96)])],
      [80],
      now,
    ).join('\n');
    expect(text).toContain('has reset');
    expect(text).not.toContain('high');
    expect(text).not.toContain('rejected');
  });
});

const entry = (over: Partial<HistoryEntry>): HistoryEntry =>
  ({
    schemaVersion: 2,
    id: 'x',
    timestamp: '2026-12-25T10:00:00.000Z',
    provider: 'anthropic',
    requestedModel: 'claude-opus-5-5',
    routedModel: 'claude-opus-5-5',
    nativeModel: 'claude-opus-5-5',
    outcome: 'success',
    success: true,
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    sessionId: 's',
    credentialClass: 'subscription',
    latencyMs: 1,
    ...over,
  }) as HistoryEntry;

describe('what a session would have cost elsewhere', () => {
  const write = entry({
    cacheWriteTokens: 10_000,
    cacheWriteShortTokens: 10_000,
    cacheWriteLongTokens: 0,
  });

  it('charges cache writes as input where they have no price', () => {
    // 11000 x 2 + 100 x 10 per million.
    expect(
      priceEntryAt(write, { provider: 'openai', model: 'gpt-5.5' }, snapshot),
    ).toBeCloseTo(0.023, 9);
  });

  it('does not make up a price for the model that did the work', () => {
    const own = entry({
      provider: 'openai',
      nativeModel: 'gpt-5.5',
      cacheWriteTokens: 5,
      cacheWriteShortTokens: 5,
    });
    expect(
      priceEntryAt(own, { provider: 'openai', model: 'gpt-5.5' }, snapshot),
    ).toBeUndefined();
  });

  const decision = (over: Partial<ShadowDecision> = {}): ShadowDecision => ({
    ts: '2026-12-25T09:59:00Z',
    sessionId: 's',
    requested: 'anthropic/claude-opus-5-5',
    choice: 'openai/gpt-5.5',
    stay: false,
    subscription: true,
    ...over,
  });
  const helper = entry({
    requestedModel: 'haiku',
    routedModel: 'claude-haiku-5-5',
    nativeModel: 'claude-haiku-5-5',
  });

  it('counts only the requests for the model that was decided on', () => {
    const r = buildShadowReport(
      [decision({ downshift: 'anthropic/claude-haiku-5-5' })],
      [entry({}), ...Array.from({ length: 20 }, () => helper)],
      snapshot,
      { resolveRequested: (m) => resolveModel(m) ?? undefined },
    );
    // One Opus request: 1000 x 10 + 100 x 50, not 21 of them.
    expect(r.subscriptionListUsd).toBeCloseTo(0.015, 9);
    expect(r.subscriptionTokens).toBe(1100);
    expect(r.downshift.requestedListUsd).toBeCloseTo(0.015, 9);
    expect(r.downshift.targetListUsd).toBeCloseTo(0.0015, 9);
  });

  it('leaves a session out whole when a part has no price', () => {
    const r = buildShadowReport(
      [decision({ choice: 'openai/no-such-model' })],
      [entry({})],
      snapshot,
      {},
    );
    expect(r.unpriced).toBe(1);
    expect([r.subscriptionTokens, r.subscriptionListUsd]).toEqual([0, 0]);
  });

  it('gives each request to one decision, by the model it asked for', () => {
    // Asked twice for Opus; the second time Haiku answered.
    const r = buildShadowReport(
      [
        decision({ subscription: false }),
        decision({
          subscription: false,
          requested: 'anthropic/claude-haiku-5-5',
        }),
      ],
      [
        entry({}),
        entry({
          routedModel: 'claude-haiku-5-5',
          nativeModel: 'claude-haiku-5-5',
        }),
      ],
      snapshot,
      { resolveRequested: (m) => resolveModel(m) ?? undefined },
    );
    // 0.015 for Opus and 0.0015 for Haiku, each once.
    expect(r.apiActualUsd).toBeCloseTo(0.0165, 9);
  });

  it('counts a request that another model answered under the one asked for', () => {
    const r = buildShadowReport(
      [decision({ subscription: false })],
      [
        entry({
          routedModel: 'claude-haiku-5-5',
          nativeModel: 'claude-haiku-5-5',
        }),
      ],
      snapshot,
      { resolveRequested: (m) => resolveModel(m) ?? undefined },
    );
    // What Haiku cost: 1000 x 1 + 100 x 5.
    expect(r.apiActualUsd).toBeCloseTo(0.0015, 9);
  });

  it('counts cached tokens once, whoever served the request', () => {
    const r = buildShadowReport(
      [
        decision({
          requested: 'openai/gpt-5.5',
          choice: 'anthropic/claude-haiku-5-5',
        }),
      ],
      [
        entry({
          provider: 'openai',
          requestedModel: 'gpt-5.5',
          nativeModel: 'gpt-5.5',
          inputTokens: 10_000,
          cacheReadTokens: 6_000,
          outputTokens: 100,
        }),
      ],
      snapshot,
      {},
    );
    expect(r.subscriptionTokens).toBe(10_100);
  });

  it('says which decisions were logged for the first request only', () => {
    const r = buildShadowReport(
      [decision(), decision({ sessionId: 'new', perModel: true })],
      [],
      snapshot,
      {},
    );
    expect(r.beforePerModel).toBe(1);
    expect(shadowLines(r).join('\n')).toContain('NOTE: 1 decision(s)');
  });

  it.each([
    // Without any cache price: all 60000 at 2, and 100 x 10.
    [{ input: 2 * M, output: 10 * M }, 0.121],
    // Without a one-hour price only: 1000 + 9000 at 2, 50000 at 0.2.
    [
      {
        input: 2 * M,
        output: 10 * M,
        cacheRead: 0.2 * M,
        cacheWriteShort: 2.5 * M,
      },
      0.031,
    ],
  ])('charges what has no price as input: %j', (rates, usd) => {
    const prices = {
      ...snapshot,
      models: { ...snapshot.models, 'openai/other': rates },
    } as PriceSnapshot;
    const e = entry({
      cacheReadTokens: 50_000,
      cacheWriteTokens: 9_000,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 9_000,
    });
    expect(
      priceEntryAt(e, { provider: 'openai', model: 'other' }, prices),
    ).toBeCloseTo(usd, 9);
  });
});

describe('the shadow recorder', () => {
  it('forgets the oldest decision when it is full, not all of them', async () => {
    const recorder = new ShadowRecorder({
      file: join(dir, 'shadow.jsonl'),
      maxSessions: 2,
    });
    for (const sessionId of ['a', 'b', 'c']) {
      recorder.record({ sessionId, requested: 'm' } as ShadowRecord);
    }
    expect(['a', 'b', 'c'].map((s) => recorder.has(s, 'm'))).toEqual([
      false,
      true,
      true,
    ]);
    await recorder.flush();
  });
});

describe('a council whose prices disappear while it runs', () => {
  it('says what it spent until then', async () => {
    let priced = true;
    const run = runCouncil(
      'q',
      {
        ...defaultConfig().council,
        proposers: ['gpt-5.5', 'claude-opus-5-5'],
        judges: ['gemini-3.1-pro-preview'],
        chairman: 'claude-opus-5-5',
        maxCostUsd: 5,
      },
      {
        familyOf: (m) => m.split('-')[0],
        estimateUsd: () => (priced ? 0.1 : undefined),
        complete: async () => {
          await Promise.resolve();
          priced = false;
          return { text: 'answer', costUsd: 0.2 };
        },
      },
    );
    await expect(run).rejects.toMatchObject({ spentUsd: 0.4 });
  });
});

describe('the burn of the Claude windows', () => {
  it('leaves out the readings of a ChatGPT plan, old lines included', () => {
    const line = (
      account: string,
      ts: number,
      utilization: number,
      provider?: string,
    ) => ({
      ts,
      account,
      window: '7d',
      utilization,
      resetsAt: 1,
      ...(provider ? { provider } : {}),
    });
    const readings = [
      line('claude', 1, 0.1),
      line('codex', 2, 0.1),
      line('claude', 3, 0.2),
      line('codex', 4, 0.5),
      line('codex2', 5, 0.1, 'openai'),
      line('codex2', 6, 0.9, 'openai'),
    ];
    const kept = claudeReadings(readings, [
      { account: 'codex', provider: 'openai' },
      { account: 'claude' },
    ]);
    expect(burnIntervals(kept).map((i) => [i.account, i.delta])).toEqual([
      ['claude', 0.1],
    ]);
  });
});

describe('a call of an evaluation that brings no answer', () => {
  it.each([
    [0, 0.5],
    [504, 0.5],
    [429, 0],
  ])('with status %i costs %d', (status, usd) => {
    expect(failedCallUsd({ status }, 0.5)).toBe(usd);
  });

  it('costs nothing when it never left', () => {
    expect(failedCallUsd({ status: 0, notSent: true }, 0.5)).toBe(0);
  });

  it('counts against the approved amount, candidate and judge alike', async () => {
    const turn: ReplayTurn = {
      id: 't',
      request: {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'x', cache_control: { type: 'ephemeral' } },
            ],
          },
        ],
      },
      reference: { text: 'r', toolCalls: [] },
      inputTokens: 10,
    };
    const run = async (candidateStatus: number) => {
      const writes: unknown[] = [];
      const { spentUsd } = await runReplay(
        [turn],
        {
          candidates: ['gpt-5.5'],
          judge: 'gemini-3.1-pro-preview',
          maxTokens: 1,
          approvedUsd: 10,
        },
        {
          estimate: (model, _i, _o, cacheWrite) => {
            if (model === 'gpt-5.5') writes.push(cacheWrite);
            return model === 'gpt-5.5' ? 0.2 : 0.1;
          },
          price: () => 0.05,
          send: async (body) =>
            (body as { model: string }).model === 'gpt-5.5'
              ? {
                  status: candidateStatus,
                  body: '{"content":[{"type":"text","text":"a"}]}',
                  latencyMs: 1,
                }
              : { status: 0, body: '', latencyMs: 1 },
        },
      );
      expect(new Set(writes)).toEqual(new Set(['short']));
      return spentUsd;
    };
    // The candidate's 0.05, and 0.10 for the judge that timed out.
    expect(await run(200)).toBeCloseTo(0.15, 9);
    expect(await run(0)).toBeCloseTo(0.2, 9);
    expect(await run(400)).toBe(0);
  });
});

describe('the recommendation of the council evaluation', () => {
  const result = (ok: boolean): QuestionResult => ({
    question: 'q',
    score: 1,
    council: { ok, status: ok ? 200 : 422 },
    baselines: [],
    pairs: ok ? [{ baseline: 'b', verdict: 'win' }] : [],
    judgeCostUsd: 0,
  });
  const summary = (won: number, failed: number) =>
    summarizeCouncilEval(
      [
        ...Array.from({ length: won }, () => result(true)),
        ...Array.from({ length: failed }, () => result(false)),
      ],
      { baselines: ['b'] },
      0,
      false,
    );

  it('does not rest on a few answers, or on a council that mostly fails', () => {
    expect(summary(4, 36)).toMatchObject({ recommendation: 'inconclusive' });
    expect(councilEvalLines(summary(4, 36)).join()).toContain('only 4 judged');
    expect(summary(MIN_JUDGED, 20).recommendationReason).toContain(
      'answered only',
    );
    expect(summary(MIN_JUDGED, 2)).toMatchObject({ recommendation: 'proceed' });
  });

  it.each([
    [
      { status: 422, body: '{"error":"every proposer failed","costUsd":0.3}' },
      0.3,
    ],
    [{ status: 422, body: '{"error":"no price"}' }, 0],
    [{ status: 500, body: '' }, 0.5],
    [{ status: 0, body: '' }, 0.5],
  ])('books what a failed run cost: %j', async (reply, usd) => {
    const { report } = await runCouncilEval(
      [{ id: 'q', text: 'why', score: 1 }],
      {
        baselines: ['b'],
        judge: 'j',
        maxTokens: 1,
        judgeMaxTokens: 1,
        councilCapUsd: 0.5,
        councilModels: [],
        approvedUsd: 5,
      },
      {
        estimate: () => 0,
        price: () => 0,
        send: async () => ({ status: 500, body: '', latencyMs: 1 }),
        council: async () => ({ ...reply, latencyMs: 1 }),
      },
    );
    expect(report.spentUsd).toBe(usd);
  });
});

describe('the monthly ceiling', () => {
  const open: BudgetManager[] = [];
  afterEach(() => open.splice(0).forEach((m) => m.close()));
  const DAY = 86_400_000;
  let clock = 0;
  let database: Database.Database;
  let fired: unknown[][] = [];
  beforeEach(() => {
    clock = Date.parse('2026-12-10T12:00:00Z');
    fired = [];
    database = new Database(':memory:');
  });
  const config = {
    ...DEFAULT_BUDGET_CONFIG,
    enabled: true,
    dailyUsd: 0,
    hourlyUsd: 0,
    perRequestUsd: 0,
    monthlyUsd: 10,
    alertThresholds: [50, 80, 95],
  };
  const manager = (over: Partial<typeof config> = {}) => {
    const m = new BudgetManager(
      { ...config, ...over },
      {
        database,
        heartbeatMs: 0,
        now: () => clock,
        alerts: {
          fireThreshold: (...args) => {
            fired.push(args);
            return {};
          },
          fireBreach: () => ({}),
        },
      },
    );
    open.push(m);
    return m;
  };
  let id = 0;
  const book = (m: BudgetManager, usd: number) =>
    m.admit({
      attemptId: `a${(id += 1)}`,
      logicalRequestId: 'l',
      provider: 'openai',
      model: 'gpt-5.5',
      liabilityUsd: usd,
    });
  const told = () => fired.map((f) => [f[0], f[3], f[4]]);

  it('warns once a month, not once a day', async () => {
    const m = manager();
    await book(m, 4);
    expect(told()).toEqual([]);
    await book(m, 2);
    for (let day = 0; day < 5; day += 1) {
      clock += DAY;
      await book(m, 0.01);
    }
    expect(told()).toEqual([[50, 10, 'monthly']]);
    // The next month starts from nothing.
    clock = Date.parse('2027-01-02T12:00:00Z');
    await book(m, 6);
    expect(told()).toHaveLength(2);
  });

  it('is not repeated by a restart, and not lost by one either', async () => {
    await book(manager(), 6);
    expect(told()).toEqual([[50, 10, 'monthly']]);
    await book(manager(), 0.01);
    expect(told()).toHaveLength(1);
    await book(manager(), 2.5);
    expect(told().at(-1)).toEqual([80, 10, 'monthly']);
  });

  it('is told for a ceiling that is set, or changed, later', async () => {
    await book(manager({ monthlyUsd: 0 }), 9);
    expect(told()).toEqual([]);
    const m = manager();
    await book(m, 0.01);
    // Once for the highest of 50 and 80, not for each.
    expect(told()).toEqual([[80, 10, 'monthly']]);
    m.updateConfig({ ...config, monthlyUsd: 18 });
    await book(m, 0.01);
    expect(told().at(-1)).toEqual([50, 18, 'monthly']);
  });
});

describe('the windows of a ChatGPT plan', () => {
  const read = (primary: number, secondary: number, reached: string) =>
    parseCodexHeaders(
      {
        'x-codex-primary-used-percent': String(primary),
        'x-codex-primary-window-minutes': '300',
        'x-codex-secondary-used-percent': String(secondary),
        'x-codex-secondary-window-minutes': '10080',
        ...(reached ? { 'x-codex-rate-limit-reached-type': reached } : {}),
      },
      'a',
      0,
    )
      ?.windows.filter((w) => w.status === 'rejected')
      .map((w) => w.window);

  it('are used up one by one', () => {
    expect(read(100, 40, 'rate_limit_reached')).toEqual(['5h']);
    expect(read(100, 100, 'rate_limit_reached')).toEqual(['5h', '7d']);
    expect(read(97, 99, 'primary')).toEqual(['5h']);
    expect(read(40, 99, 'rate_limit_reached')).toEqual(['7d']);
    // Another limit, such as a workspace's credits: no window is used up.
    expect(read(10, 5, 'workspace_credits_depleted')).toEqual([]);
    expect(read(40, 40, '')).toEqual([]);
  });
});

describe('a plan that is stopped by something else than a window', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  const plan = (over: Partial<WindowSnapshot> = {}): WindowSnapshot => ({
    account: 'a',
    provider: 'openai',
    status: 'rejected',
    observedAt: now - 60_000,
    windows: [{ window: '5h', utilization: 0.1, resetsAt: now + 7_200_000 }],
    ...over,
  });
  const line = (s: WindowSnapshot, at = now) =>
    statusLine({ now: at, provider: 'openai', snapshots: [s] });

  it('is said, until a window has reset', () => {
    expect(line(plan())).toContain('plan stopped');
    expect(line(plan({ status: undefined }))).not.toContain('stopped');
    expect(planStopped(plan(), now + 8_000_000)).toBe(false);
  });

  it('is not said of a window that is used up: that says so itself', () => {
    const used = plan({
      windows: [
        {
          window: '5h',
          utilization: 1,
          status: 'rejected',
          resetsAt: now + 7_200_000,
        },
      ],
    });
    expect(line(used)).toContain('used up');
    expect(line(used)).not.toContain('plan stopped');
  });
});

describe('the status line', () => {
  it('says when its reading is old, and not that time runs out in 0 minutes', () => {
    const now = Date.parse('2026-12-25T12:00:00Z');
    const line = (minutesAgo: number, utilization: number) =>
      statusLine({
        now,
        provider: 'anthropic',
        snapshots: [
          {
            account: 'a',
            observedAt: now - minutesAgo * 60_000,
            windows: [
              { window: '5h', utilization, resetsAt: now + 30 * 60_000 },
            ],
          },
        ],
      });
    expect(line(5, 0.2)).not.toContain('ago');
    expect(line(200, 0.2)).toContain('read 3h 20m ago');
    expect(line(240, 0.9)).toContain('may be used up');
  });
});

describe('the dashboard total', () => {
  it('counts the paid requests that are not in it', async () => {
    const file = join(dir, 'history.jsonl');
    writeFileSync(
      file,
      [
        entry({ credentialClass: 'configured', costEstimateUsd: 2 }),
        entry({ credentialClass: 'configured' }),
        entry({}),
        entry({
          credentialClass: 'configured',
          outcome: 'cache_hit',
          inputTokens: 0,
          outputTokens: 0,
        }),
        // Stopped by the client: billed, by an amount nobody reported.
        entry({
          credentialClass: 'configured',
          success: false,
          inputTokens: null,
          outputTokens: null,
        }),
        entry({ credentialClass: 'configured', provider: 'ollama' }),
        entry({ credentialClass: undefined }),
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const s = await new HistorySummarizer(file, undefined, ['ollama']).read();
    expect(s.totalCostUsd).toBe(2);
    expect(s.unpricedRequests).toBe(2);
  });
});
