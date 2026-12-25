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
  windowReportLines,
  type WindowSnapshot,
} from '../../src/ops/subscription/windows.js';
import { estimateRun, type ReplayTurn } from '../../src/ops/replay/replay.js';
import {
  MIN_JUDGED,
  councilEvalLines,
  runCouncilEval,
  summarizeCouncilEval,
  type QuestionResult,
} from '../../src/ops/council-eval/eval.js';
import { councilHost } from '../../src/council/host.js';
import {
  BudgetManager,
  DEFAULT_BUDGET_CONFIG,
} from '../../src/ops/budget/budget.js';
import { parseCodexHeaders } from '../../src/gateway/codex-passthrough.js';
import { statusLine } from '../../src/ops/statusline/statusline.js';
import { HistorySummarizer } from '../../src/ops/dashboard/data.js';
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

  const manager = (database: Database.Database, fired: unknown[][]) =>
    new BudgetManager(
      {
        ...DEFAULT_BUDGET_CONFIG,
        enabled: true,
        dailyUsd: 0,
        hourlyUsd: 0,
        perRequestUsd: 0,
        monthlyUsd: 10,
        alertThresholds: [50, 80],
      },
      {
        database,
        heartbeatMs: 0,
        alerts: {
          fireThreshold: (...args) => {
            fired.push(args);
            return {};
          },
          fireBreach: () => ({}),
        },
      },
    );
  const book = async (m: BudgetManager, id: string, usd: number) => {
    await m.admit({
      attemptId: id,
      logicalRequestId: id,
      provider: 'openai',
      model: 'gpt-5.5',
      liabilityUsd: usd,
    });
  };

  it('warns at its thresholds, once, also across a restart', async () => {
    const database = new Database(join(dir, 'budget.db'));
    const fired: unknown[][] = [];
    const first = manager(database, fired);
    await book(first, 'a', 4);
    expect(fired).toEqual([]);
    await book(first, 'b', 2);
    await book(first, 'c', 0.5);
    expect(fired.map((f) => [f[0], f[3], f[4]])).toEqual([[50, 10, 'monthly']]);
    const again: unknown[][] = [];
    const second = manager(database, again);
    open.push(first, second);
    await book(second, 'd', 0.5);
    expect(again).toEqual([]);
    await book(second, 'e', 2);
    expect(again.map((f) => f[0])).toEqual([80]);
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
    expect(read(40, 98, 'rate_limit_reached')).toEqual(['7d']);
    expect(read(40, 40, '')).toEqual([]);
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
        entry({ credentialClass: 'configured', outcome: 'cache_hit' }),
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
    );
    const s = await new HistorySummarizer(file).read();
    expect(s.totalCostUsd).toBe(2);
    expect(s.unpricedRequests).toBe(1);
  });
});
