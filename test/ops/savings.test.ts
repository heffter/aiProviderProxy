/**
 * Routing savings report (Task 65): served tokens priced at the served and
 * at the requested model's rates, with subscription and unpriced requests
 * kept out of the money totals.
 */

import { describe, it, expect } from 'vitest';
import {
  buildSavingsReport,
  buildShadowReport,
  NO_SESSION,
  type PricedModel,
  type ShadowDecision,
} from '../../src/ops/savings/report.js';
import type { HistoryEntry } from '../../src/ops/trackers/history-sink.js';
import { rateCard, inOut, snapshotOf } from './pricing-fixture.js';
import { shadowLines } from '../../src/cli/operator.js';

const snapshot = snapshotOf([
  ...inOut('zai', 'glm-5.2', 1.4, 4.4),
  rateCard('zai', 'glm-5.2', 'cache_read_token', 0.26),
  ...inOut('anthropic', 'claude-opus-5-5', 4, 20),
  rateCard('anthropic', 'claude-opus-5-5', 'cache_read_token', 0.4),
  rateCard('anthropic', 'claude-opus-5-5', 'cache_write_short_token', 5),
  rateCard('anthropic', 'claude-opus-5-5', 'cache_write_long_token', 8),
  ...inOut('anthropic', 'claude-haiku-5-5', 0.1, 0.5),
]);

const KNOWN: Record<string, PricedModel> = {
  'claude-opus-5-5': { provider: 'anthropic', model: 'claude-opus-5-5' },
  'glm-5.2': { provider: 'zai', model: 'glm-5.2' },
};
const resolveRequested = (m: string) => KNOWN[m];

function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    schemaVersion: 2,
    id: 'lr',
    timestamp: '2026-12-10T12:00:00.000Z',
    provider: 'zai',
    requestedModel: 'claude-opus-5-5',
    routedModel: 'glm-5.2',
    nativeModel: 'glm-5.2',
    outcome: 'success',
    success: true,
    // Z.ai reports cache reads inside the input count.
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 200,
    latencyMs: 5,
    sessionId: 's1',
    ...over,
  };
}

describe('buildSavingsReport (Task 65)', () => {
  it('prices a switched request at both models with each one input semantics', () => {
    const r = buildSavingsReport([entry()], snapshot, { resolveRequested });
    // Served: 800 fresh * 1.4 + 500 * 4.4 + 200 * 0.26 per million.
    expect(r.priced.actualUsd).toBeCloseTo(0.003372, 9);
    // Requested (Anthropic excludes cache reads from input): 800 * 4 +
    // 500 * 20 + 200 * 0.4 per million.
    expect(r.priced.comparisonUsd).toBeCloseTo(0.01328, 9);
    expect(r.priced.savingsUsd).toBeCloseTo(0.009908, 9);
    expect(r.priced).toMatchObject({ requests: 1, switched: 1 });
  });

  it('counts an unswitched request with zero saving', () => {
    const r = buildSavingsReport(
      [
        entry({
          provider: 'anthropic',
          routedModel: 'claude-opus-5-5',
          nativeModel: 'claude-opus-5-5',
          inputTokens: 800,
        }),
      ],
      snapshot,
      { resolveRequested },
    );
    expect(r.priced).toMatchObject({ requests: 1, switched: 0 });
    expect(r.priced.savingsUsd).toBe(0);
  });

  it('keeps subscription requests out of the money totals', () => {
    const r = buildSavingsReport(
      [entry({ credentialClass: 'subscription' }), entry()],
      snapshot,
      { resolveRequested },
    );
    expect(r.considered).toBe(2);
    expect(r.subscription).toBe(1);
    expect(r.priced.requests).toBe(1);
  });

  it('skips failed requests and requests before the window', () => {
    const r = buildSavingsReport(
      [
        entry({ success: false }),
        entry({ timestamp: '2026-12-01T00:00:00.000Z' }),
        entry(),
      ],
      snapshot,
      { resolveRequested, since: new Date('2026-12-05T00:00:00.000Z') },
    );
    expect(r.considered).toBe(1);
    expect(r.priced.requests).toBe(1);
  });

  it('reports what it cannot price instead of guessing', () => {
    const r = buildSavingsReport(
      [
        entry({ requestedModel: 'auto' }),
        entry({ inputTokens: null }),
        entry({ provider: 'zai', nativeModel: 'glm-5-turbo' }),
      ],
      snapshot,
      { resolveRequested },
    );
    expect(r.unpriced).toBe(3);
    expect(r.priced.requests).toBe(0);
    expect(r.unpricedModels).toEqual(['auto', 'zai/glm-5-turbo']);
  });

  it('prices nothing without a snapshot', () => {
    const r = buildSavingsReport([entry()], undefined, { resolveRequested });
    expect(r.unpriced).toBe(1);
    expect(r.priced.requests).toBe(0);
  });

  it('prices 1-hour cache writes at their own rate', () => {
    const base = {
      provider: 'anthropic',
      routedModel: 'claude-opus-5-5',
      nativeModel: 'claude-opus-5-5',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
    };
    const split = buildSavingsReport(
      [entry({ ...base, cacheWriteShortTokens: 0, cacheWriteLongTokens: 1e6 })],
      snapshot,
      { resolveRequested },
    );
    expect(split.priced.actualUsd).toBeCloseTo(8, 9);
    // Entries from before Task 65 carry only the combined count.
    const legacy = buildSavingsReport(
      [entry({ ...base, cacheWriteTokens: 1e6 })],
      snapshot,
      { resolveRequested },
    );
    expect(legacy.priced.actualUsd).toBeCloseTo(5, 9);
  });

  it('groups by session, largest saving first', () => {
    const same = {
      provider: 'anthropic',
      routedModel: 'claude-opus-5-5',
      nativeModel: 'claude-opus-5-5',
    };
    const r = buildSavingsReport(
      [
        entry({ ...same, sessionId: 'small' }),
        entry({ sessionId: 'big' }),
        entry({ sessionId: 'big' }),
        entry({ sessionId: undefined }),
      ],
      snapshot,
      { resolveRequested },
    );
    expect(r.sessions.map((s) => [s.sessionId, s.requests])).toEqual([
      ['big', 2],
      [NO_SESSION, 1],
      ['small', 1],
    ]);
    expect(r.sessions[0].savingsUsd).toBeCloseTo(2 * 0.009908, 9);
  });
});

describe('buildShadowReport (Task 68.3)', () => {
  const decision = (over: Partial<ShadowDecision> = {}): ShadowDecision => ({
    ts: '2026-12-10T11:59:00.000Z',
    sessionId: 's1',
    requested: 'anthropic/claude-opus-5-5',
    choice: 'zai/glm-5.2',
    stay: false,
    subscription: true,
    ...over,
  });
  // A subscription request served on Opus: 1000 fresh input, 500 output.
  const opus = (session: string) =>
    entry({
      provider: 'anthropic',
      routedModel: 'claude-opus-5-5',
      nativeModel: 'claude-opus-5-5',
      inputTokens: 1000,
      cacheReadTokens: 0,
      credentialClass: 'subscription',
      sessionId: session,
    });

  it('reports window use freed against API spend added for a subscription session', () => {
    const r = buildShadowReport(
      [decision()],
      [opus('s1'), opus('s1')],
      snapshot,
      {},
    );
    expect(r).toMatchObject({
      sessions: 1,
      stayed: 0,
      movedTo: { 'zai/glm-5.2': 1 },
    });
    // On GLM: 2 x (1000 * 1.4 + 500 * 4.4) per million.
    expect(r.subscriptionApiUsd).toBeCloseTo(0.0072, 9);
    // At Opus list price: 2 x (1000 * 4 + 500 * 20) per million.
    expect(r.subscriptionListUsd).toBeCloseTo(0.028, 9);
    expect(r.subscriptionTokens).toBe(3000);
  });

  it('prices a subscription downshift at both Claude models (Task 72)', () => {
    const r = buildShadowReport(
      [
        decision({ stay: true, downshift: 'anthropic/claude-haiku-5-5' }),
        // An API-key session is not a subscription downshift.
        decision({
          sessionId: 's2',
          stay: true,
          subscription: false,
          downshift: 'anthropic/claude-haiku-5-5',
        }),
      ],
      [opus('s1'), opus('s1'), opus('s2')],
      snapshot,
      {},
    );
    expect(r.downshift.to).toEqual({ 'anthropic/claude-haiku-5-5': 1 });
    // Opus: 2 x (1000 * 4 + 500 * 20); Haiku: 2 x (1000 * 0.1 + 500 * 0.5).
    expect(r.downshift.requestedListUsd).toBeCloseTo(0.028, 9);
    expect(r.downshift.targetListUsd).toBeCloseTo(0.0007, 9);
    const lines = shadowLines(r).join('\n');
    expect(lines).toContain('1 -> anthropic/claude-haiku-5-5');
    expect(lines).toContain('$0.0007 downshifted (3%)');
  });

  it('compares actual and would-be cost for an API-key session', () => {
    const apiOpus = { ...opus('s2'), credentialClass: undefined };
    const r = buildShadowReport(
      [decision({ sessionId: 's2', subscription: false })],
      [apiOpus],
      snapshot,
      {},
    );
    expect(r.apiActualUsd).toBeCloseTo(0.014, 9);
    expect(r.apiWouldBeUsd).toBeCloseTo(0.0036, 9);
  });

  it('keeps the first decision per session, counts stays, and honours the window', () => {
    const r = buildShadowReport(
      [
        decision({ ts: '2026-12-10T12:30:00.000Z', choice: 'x/later' }),
        decision(),
        decision({ sessionId: 's3', stay: true }),
        decision({ sessionId: 'old', ts: '2026-11-01T00:00:00.000Z' }),
      ],
      [opus('s1')],
      snapshot,
      { since: new Date('2026-12-01T00:00:00Z') },
    );
    expect(r.sessions).toBe(2);
    expect(r.stayed).toBe(1);
    expect(r.movedTo).toEqual({ 'zai/glm-5.2': 1 });
  });

  it('counts a moved session it cannot fully price', () => {
    const r = buildShadowReport(
      [decision({ choice: 'nobody/unpriced' })],
      [opus('s1')],
      snapshot,
      {},
    );
    expect(r.unpriced).toBe(1);
    expect(r.subscriptionApiUsd).toBe(0);
  });
});
