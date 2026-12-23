/**
 * Window-burn measurement (Task 72): the tracker logs each change of a
 * window, and the analysis relates each 1% rise to the subscription
 * requests that caused it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SubscriptionWindowTracker } from '../../src/ops/subscription/windows.js';
import {
  attribute,
  burnIntervals,
  burnReportLines,
  costWeightingLines,
  parseBurnLog,
  parseHistoryLine,
  summarizeBurn,
  type BurnRequest,
} from '../../src/ops/subscription/burn.js';
import type { PriceSnapshot } from '../../src/ops/pricing/snapshot.js';

const per = (i: number, o: number) => ({
  input: i / 1e6,
  output: o / 1e6,
  cacheRead: i / 10 / 1e6,
});
const snapshot: PriceSnapshot = {
  schemaVersion: 1,
  source: 'tokemetry',
  fetchedAt: '2026-12-12T00:00:00Z',
  expiresAt: '2099-01-01T00:00:00Z',
  activeOn: '2026-12-12',
  models: {
    'anthropic/claude-opus-5-5': per(4, 20),
    'anthropic/claude-haiku-5-5': per(0.1, 0.5),
  },
};

describe('window-burn log in the tracker', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-burn-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('appends a line only when a window changes', async () => {
    let now = 1_000;
    const burnLog = join(dir, 'window-burn.jsonl');
    const t = new SubscriptionWindowTracker({
      thresholds: [],
      burnLog,
      now: () => now,
    });
    const h = (u5: string, u7: string) => ({
      'anthropic-ratelimit-unified-5h-utilization': u5,
      'anthropic-ratelimit-unified-5h-reset': '5000',
      'anthropic-ratelimit-unified-7d-utilization': u7,
      'anthropic-ratelimit-unified-7d-reset': '90000',
    });
    t.observe(h('0.10', '0.50'), 'acct');
    now = 2_000;
    t.observe(h('0.10', '0.50'), 'acct'); // unchanged: nothing
    now = 3_000;
    t.observe(h('0.11', '0.50'), 'acct'); // only 5h moved
    await t.flush();
    const lines = readFileSync(burnLog, 'utf8').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      {
        ts: 1000,
        account: 'acct',
        window: '5h',
        utilization: 0.1,
        resetsAt: 5_000_000,
      },
      {
        ts: 1000,
        account: 'acct',
        window: '7d',
        utilization: 0.5,
        resetsAt: 90_000_000,
      },
      {
        ts: 3000,
        account: 'acct',
        window: '5h',
        utilization: 0.11,
        resetsAt: 5_000_000,
      },
    ]);
  });
});

describe('burn analysis', () => {
  const reading = (ts: number, u: number, resetsAt = 9e12, window = '5h') => ({
    ts,
    account: 'a',
    window,
    utilization: u,
    resetsAt,
  });

  it('parses the log, skipping torn lines, in time order', () => {
    const text = [
      JSON.stringify(reading(20, 0.11)),
      JSON.stringify(reading(10, 0.1)),
      '{"ts": 30, "acc',
    ].join('\n');
    expect(parseBurnLog(text).map((r) => r.ts)).toEqual([10, 20]);
  });

  it('keeps rises within one window instance, never across a reset', () => {
    const iv = burnIntervals([
      reading(10, 0.1),
      reading(20, 0.12),
      reading(30, 0.12, 9e12, '7d'),
      reading(40, 0.01, 9.1e12), // reset: starts over
      reading(50, 0.02, 9.1e12),
    ]);
    expect(iv).toEqual([
      { account: 'a', window: '5h', from: 10, to: 20, delta: 0.02 },
      { account: 'a', window: '5h', from: 40, to: 50, delta: 0.01 },
    ]);
  });

  it('reads a history line without parsing its content', () => {
    const line = JSON.stringify({
      schemaVersion: 2,
      timestamp: '2026-12-12T10:00:00.000Z',
      provider: 'anthropic',
      nativeModel: 'claude-haiku-5-5',
      inputTokens: 5,
      outputTokens: 7,
      cacheReadTokens: 100,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: null,
      credentialClass: 'subscription',
      content: { request: { messages: ['x'.repeat(50)] } },
    });
    expect(parseHistoryLine(line)).toEqual({
      ts: Date.parse('2026-12-12T10:00:00.000Z'),
      model: 'claude-haiku-5-5',
      inputTokens: 5,
      outputTokens: 7,
      cacheReadTokens: 100,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 0,
    });
    expect(
      parseHistoryLine(line.replace('"subscription"', '"configured"')),
    ).toBeUndefined();
    expect(parseHistoryLine('not json "credentialClass":"subscription"')).toBe(
      undefined,
    );
  });

  const req = (ts: number, model: string, input: number): BurnRequest => ({
    ts,
    model,
    inputTokens: input,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteShortTokens: 0,
    cacheWriteLongTokens: 0,
  });

  it('attributes requests in (from, to] and names a dominant model', () => {
    const [a, b] = attribute(
      [
        { account: 'a', window: '5h', from: 10, to: 20, delta: 0.01 },
        { account: 'a', window: '5h', from: 20, to: 30, delta: 0.02 },
      ],
      [
        req(10, 'claude-opus-5-5', 1_000_000), // at `from`: excluded
        req(15, 'claude-opus-5-5', 1_000_000),
        req(20, 'claude-haiku-5-5', 1_000_000), // at `to`: included
        req(25, 'claude-opus-5-5', 250_000),
        req(26, 'claude-haiku-5-5', 10_000_000),
      ],
      snapshot,
    );
    expect(a.requests).toBe(2);
    expect(a.usd).toBeCloseTo(4.1, 6);
    expect(a.dominant).toBe('claude-opus-5-5');
    // $1 Opus + $1 Haiku: no model carries 90%.
    expect(b.usd).toBeCloseTo(2, 6);
    expect(b.dominant).toBeUndefined();
  });

  it('summarizes medians per model and counts what it cannot attribute', () => {
    const s = summarizeBurn(
      attribute(
        [
          { account: 'a', window: '5h', from: 0, to: 10, delta: 0.01 },
          { account: 'a', window: '5h', from: 10, to: 20, delta: 0.02 },
          { account: 'a', window: '5h', from: 20, to: 30, delta: 0.01 },
          { account: 'a', window: '5h', from: 30, to: 40, delta: 0.01 },
          { account: 'a', window: '5h', from: 40, to: 50, delta: 0.01 },
        ],
        [
          req(5, 'claude-opus-5-5', 1_000_000), // $4 for 1%
          req(15, 'claude-opus-5-5', 2_000_000), // $8 for 2%: $4 per 1%
          req(25, 'claude-haiku-5-5', 40_000_000), // $4 for 1%
          req(35, 'claude-opus-5-5', 500_000), // mixed with the next
          req(36, 'claude-haiku-5-5', 20_000_000),
        ],
        snapshot,
      ),
    );
    expect(s.rows).toEqual([
      {
        window: '5h',
        model: 'claude-haiku-5-5',
        intervals: 1,
        usdPerPercent: 4,
        tokensPerPercent: 40_000_000,
      },
      {
        window: '5h',
        model: 'claude-opus-5-5',
        intervals: 2,
        usdPerPercent: 4,
        tokensPerPercent: 1_000_000,
      },
    ]);
    expect(s.mixed).toBe(1);
    expect(s.empty).toBe(1);
    const report = burnReportLines(s).join('\n');
    expect(report).toContain('claude-opus-5-5');
    expect(report).toContain('$4.00 list per 1%');
    expect(report).toContain('1 mixed-model and 1 empty');
    // Two priced models at $4 per 1% in the 5h window: cost-weighted.
    expect(report).toContain(
      '5h: similar $ per 1% across models (within 1.0x)',
    );
  });

  it('states cost-weighting only when a window has two priced models (Task 78)', () => {
    const row = (window: '5h' | '7d', model: string, usd?: number) => ({
      window,
      model,
      intervals: 3,
      ...(usd !== undefined ? { usdPerPercent: usd } : {}),
    });
    // One model only, as measured live on 2026-12-17: no conclusion.
    const one = costWeightingLines([row('7d', 'claude-opus-5-5', 5.5)]);
    expect(one.join('\n')).toContain('Cost-weighting not known yet');
    expect(one.join('\n')).toContain('measured: claude-opus-5-5');
    expect(one.join('\n')).not.toContain('cost-weighted, so');
    // Two models in different windows, or one unpriced: still no conclusion.
    expect(
      costWeightingLines([
        row('5h', 'claude-haiku-5-5', 0.2),
        row('7d', 'claude-opus-5-5', 5.5),
        row('7d', 'claude-sonnet-5-5'),
      ])[0],
    ).toContain('not known yet');
    // Far apart: not cost-weighted.
    expect(
      costWeightingLines([
        row('7d', 'claude-haiku-5-5', 1),
        row('7d', 'claude-opus-5-5', 5),
      ])[0],
    ).toContain('7d: $ per 1% differs 5.0x across models: not cost-weighted');
    expect(costWeightingLines([])[0]).toContain('not known yet');
  });

  it('says so when nothing can be attributed yet', () => {
    expect(burnReportLines(summarizeBurn([]))[1]).toContain(
      'no single-model intervals yet',
    );
  });
});
