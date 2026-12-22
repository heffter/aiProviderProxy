/**
 * Unified budget manager unit tests (epic AIPP-11, subtask 11.2).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  BudgetManager,
  DEFAULT_UNPRICED_SETTINGS,
  estimateEventCost,
  dailyWindow,
  hourlyWindow,
  type BudgetConfig,
} from '../../src/ops/budget/index.js';
import { LedgerBusyError } from '../../src/ops/budget/ledger.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { PriceSource } from '../../src/ops/pricing/store.js';
import { fixedPricing, inOut, snapshotOf } from './pricing-fixture.js';

// Sonnet at $3 / $15 per 1M tokens, as Tokemetry rate cards.
const PRICES = snapshotOf(inOut('anthropic', 'claude-sonnet-4-6', 3, 15));

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-07-26T12:00:00.000Z');

function config(over: Partial<BudgetConfig> = {}): BudgetConfig {
  return {
    enabled: true,
    dailyUsd: 10,
    hourlyUsd: 5,
    perRequestUsd: 2,
    onBreach: 'block',
    downgradeTo: 'claude-sonnet-4-6',
    alertThresholds: [50, 80, 95],
    ...over,
  };
}

function manager(
  cfg: BudgetConfig,
  start = { t: T0 },
  pricing: PriceSource = fixedPricing(PRICES),
) {
  return new BudgetManager(cfg, {
    database: new Database(':memory:'),
    now: () => start.t,
    pricing,
  });
}

function usage(over: Record<string, unknown> = {}): CanonicalUsageEvent {
  return {
    provider: 'anthropic',
    nativeModel: 'claude-sonnet-4-6',
    inputTokens: 1_000_000,
    outputTokens: 0,
    costEstimateUsd: undefined,
    ...over,
  } as unknown as CanonicalUsageEvent;
}

describe('estimateEventCost (Task 25)', () => {
  it('prices a model in the snapshot', () => {
    // sonnet: $3/1M in, $15/1M out. 1M in + 1M out = 18.
    expect(
      estimateEventCost(usage({ outputTokens: 1_000_000 }), PRICES),
    ).toBeCloseTo(18, 9);
  });

  it('reports an unknown model as unpriced, never $0', () => {
    expect(
      estimateEventCost(usage({ nativeModel: 'unknown-model' }), PRICES),
    ).toBeUndefined();
    expect(estimateEventCost(usage(), undefined)).toBeUndefined();
  });

  it('prices zero tokens at $0 even for an unpriced model (Q12)', () => {
    // A complete upstream error is recorded as an estimated zero; zero tokens
    // cost nothing at any price, so it must not count as unpriced.
    const zero = usage({
      nativeModel: 'unknown-model',
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(estimateEventCost(zero, PRICES)).toBe(0);
    expect(estimateEventCost(zero, undefined)).toBe(0);
  });
});

describe('window keys', () => {
  it('are UTC day and hour truncations', () => {
    expect(dailyWindow(T0)).toBe('2026-07-26');
    expect(hourlyWindow(T0)).toBe('2026-07-26T12');
  });
});

describe('BudgetManager checks', () => {
  it('allows everything when disabled', () => {
    const m = manager(config({ enabled: false }));
    m.recordSpend(1000, 'x');
    expect(m.check().allowed).toBe(true);
  });

  it('blocks a per-request estimate over the cap', () => {
    const m = manager(config());
    const d = m.check(5); // perRequestUsd = 2
    expect(d).toMatchObject({
      breached: true,
      breachType: 'per-request',
      allowed: false,
    });
  });

  it('breaches the daily ceiling and blocks under a block action', () => {
    const m = manager(config({ hourlyUsd: 100 }));
    m.recordSpend(10, 'claude-opus-4-6'); // == dailyUsd
    const d = m.check();
    expect(d).toMatchObject({
      breached: true,
      breachType: 'daily',
      allowed: false,
    });
  });

  it('breaches the hourly ceiling before the daily', () => {
    const m = manager(config({ dailyUsd: 100 }));
    m.recordSpend(5, 'x'); // == hourlyUsd
    expect(m.check().breachType).toBe('hourly');
  });

  it('allows a breach under warn/downgrade/alert but reports the action', () => {
    for (const onBreach of ['warn', 'downgrade', 'alert'] as const) {
      const m = manager(config({ onBreach, hourlyUsd: 100 }));
      m.recordSpend(10, 'x');
      const d = m.check();
      expect(d.allowed).toBe(true);
      expect(d.action).toBe(onBreach);
      expect(d.breached).toBe(true);
    }
  });

  it('reports crossed alert thresholds below the ceiling', () => {
    const m = manager(config({ onBreach: 'warn', hourlyUsd: 100 }));
    m.recordSpend(8, 'x'); // 80% of daily 10, under the hourly ceiling
    expect(m.check().thresholdsCrossed).toContain(80);
    expect(m.check().thresholdsCrossed).toContain(50);
  });
});

describe('a failed spend write (Task 54.4, 54.5)', () => {
  it('reaches the event caller instead of becoming an unhandled rejection', async () => {
    // A locked database used to reject a promise nobody awaited, and Node 22
    // ends the process on an unhandled rejection.
    const m = manager(config({ dailyUsd: 100, hourlyUsd: 100 }));
    (
      m as unknown as {
        ledgerStore: { recordSpend: () => Promise<void> };
      }
    ).ledgerStore.recordSpend = () =>
      Promise.reject(new Error('database is locked'));
    await expect(m.recordEvent(usage())).rejects.toThrow('database is locked');
  });

  it('retries a busy ledger and books the spend once', async () => {
    const m = new BudgetManager(config({ dailyUsd: 100, hourlyUsd: 100 }), {
      database: new Database(':memory:'),
      now: () => T0,
      pricing: fixedPricing(PRICES),
      sleep: async () => undefined,
    });
    const store = (
      m as unknown as {
        ledgerStore: { recordSpend: (...a: unknown[]) => Promise<void> };
      }
    ).ledgerStore;
    const real = store.recordSpend.bind(store);
    let calls = 0;
    store.recordSpend = (...a: unknown[]) => {
      calls += 1;
      return calls <= 2
        ? Promise.reject(new LedgerBusyError(new Error('SQLITE_BUSY')))
        : real(...a);
    };
    await m.recordEvent(usage());
    expect(calls).toBe(3);
    expect(m.getStatus().dailySpend).toBeGreaterThan(0);
  });

  it('gives up after the retry limit and reports the busy error', async () => {
    const m = new BudgetManager(config({ dailyUsd: 100, hourlyUsd: 100 }), {
      database: new Database(':memory:'),
      now: () => T0,
      pricing: fixedPricing(PRICES),
      sleep: async () => undefined,
      busyRetries: 2,
    });
    let calls = 0;
    (
      m as unknown as {
        ledgerStore: { recordSpend: () => Promise<void> };
      }
    ).ledgerStore.recordSpend = () => {
      calls += 1;
      return Promise.reject(new LedgerBusyError(new Error('SQLITE_BUSY')));
    };
    await expect(m.recordEvent(usage())).rejects.toThrow(LedgerBusyError);
    expect(calls).toBe(3); // the first try plus two retries
  });
});

describe('threshold alerts (Task 54.12)', () => {
  it('marks a threshold fired only when an alert was actually sent', () => {
    // The alert manager suppresses a repeat within its cooldown (keyed without
    // the day), so 95% at 23:58 swallowed the next day's 95% at 00:02.
    let suppress = true;
    let calls = 0;
    const m = new BudgetManager(
      config({ dailyUsd: 10, hourlyUsd: 100, alertThresholds: [50] }),
      {
        database: new Database(':memory:'),
        now: () => T0,
        pricing: fixedPricing(PRICES),
        alerts: {
          fireThreshold: () => {
            calls += 1;
            return suppress ? null : { id: 'a1' };
          },
          fireBreach: () => null,
        },
      },
    );
    void m.recordSpend(6, 'x'); // 60%: suppressed
    expect(calls).toBe(1);
    void m.recordSpend(0.1, 'x'); // still due, tried again
    expect(calls).toBe(2);
    suppress = false;
    void m.recordSpend(0.1, 'x'); // sent now
    expect(calls).toBe(3);
    void m.recordSpend(0.1, 'x'); // fired: not repeated that day
    expect(calls).toBe(3);
  });
});

describe('window rollover', () => {
  it('resets the daily cache when the clock crosses midnight', () => {
    const clock = { t: T0 };
    const m = manager(config(), clock);
    m.recordSpend(10, 'x');
    expect(m.check().breached).toBe(true);
    clock.t = T0 + DAY; // next day
    expect(m.getStatus().dailySpend).toBe(0);
    expect(m.check().breached).toBe(false);
  });
});

describe('unification: spend counted once', () => {
  it('records exactly one entry per lifecycle event', () => {
    const m = manager(config({ onBreach: 'warn' }));
    const event = usage();
    m.recordEvent(event); // $3
    m.recordEvent(event); // $3
    expect(m.getStatus().dailySpend).toBeCloseTo(6, 5);
  });

  it('records no spend for uncertain usage instead of $0 or a guess (Task 32)', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordEvent({
      nativeModel: 'claude-sonnet-4-6',
      inputTokens: null,
      outputTokens: null,
      provenance: 'uncertain',
      costEstimateUsd: undefined,
    } as unknown as CanonicalUsageEvent);
    expect(m.getStatus().dailySpend).toBe(0);
    expect(m.getStatus().uncertainEvents).toBe(1);
  });

  it('does not count subscription traffic as API spend (Task 33)', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordEvent(
      usage({ routing: { attemptIndex: 0, credentialClass: 'subscription' } }),
    );
    expect(m.getStatus().dailySpend).toBe(0);
    expect(m.getStatus().subscriptionEvents).toBe(1);
    // Kept apart as the API-price equivalent (Task 25).
    expect(m.getStatus().subscriptionEquivalentUsd).toBeCloseTo(3, 9);
  });

  // Task 102. Before, a model without a price booked nothing: this very
  // event left dailySpend at 0 and only raised an in-memory counter.
  it('books a model without a price at the dearest rate of its provider', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordEvent(usage({ nativeModel: 'claude-opus-9' }));
    // 1M input tokens at Sonnet's $3, the only Anthropic price known here.
    expect(m.getStatus().dailySpend).toBeCloseTo(3, 9);
    expect(m.getStatus().fallbackPricedEvents).toBe(1);
    expect(m.getStatus().unpricedEvents).toBe(0);
  });

  it('counts an event with nothing to fall back on, and books no $0', () => {
    const m = manager(config({ onBreach: 'warn' }));
    // The snapshot knows no model of this provider at all.
    m.recordEvent(usage({ provider: 'acme', nativeModel: 'acme-1' }));
    expect(m.getStatus().dailySpend).toBe(0);
    expect(m.getStatus().unpricedEvents).toBe(1);
    expect(m.getStatus().fallbackPricedEvents).toBe(0);
  });

  it('uses the configured fallback rate before the provider rate', () => {
    const m = manager(
      config({
        onBreach: 'warn',
        unpriced: {
          ...DEFAULT_UNPRICED_SETTINGS,
          inputUsdPerMTok: 10,
          outputUsdPerMTok: 30,
        },
      }),
    );
    m.recordEvent(usage({ provider: 'acme', nativeModel: 'acme-1' }));
    expect(m.getStatus().dailySpend).toBeCloseTo(10, 9);
    expect(m.getStatus().fallbackPricedEvents).toBe(1);
  });

  it('books nothing, and counts nothing, for a free provider', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordEvent(usage({ provider: 'ollama', nativeModel: 'llama3.1' }));
    expect(m.getStatus()).toMatchObject({
      dailySpend: 0,
      unpricedEvents: 0,
      fallbackPricedEvents: 0,
    });
  });

  it('prices a missing cache category from the input price', () => {
    const m = manager(config({ onBreach: 'warn' }));
    // Sonnet has input and output prices here, none for cache writes.
    m.recordEvent(usage({ inputTokens: 0, cacheWriteLongTokens: 1_000_000 }));
    // 1M tokens at 2 x $3.
    expect(m.getStatus().dailySpend).toBeCloseTo(6, 9);
    expect(m.getStatus().fallbackPricedEvents).toBe(1);
  });

  it('does not count a snapshot-priced event as a fallback', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordEvent(usage());
    expect(m.getStatus().fallbackPricedEvents).toBe(0);
  });

  it('reports the price snapshot health in its status (Task 25)', () => {
    const m = manager(config({ onBreach: 'warn' }));
    expect(m.getStatus().pricing).toMatchObject({
      knownModels: 1,
      stale: false,
    });
    const without = manager(config(), { t: T0 }, fixedPricing(undefined));
    expect(without.getStatus().pricing?.stale).toBe(true);
  });

  it('prefers a provider-reported cost when present', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordEvent({
      nativeModel: 'claude-opus-4-6',
      inputTokens: 10,
      outputTokens: 10,
      costEstimateUsd: 1.5,
    } as unknown as CanonicalUsageEvent);
    expect(m.getStatus().dailySpend).toBe(1.5);
  });
});

describe('threshold dedup and config', () => {
  it('stops reporting a threshold once marked fired', () => {
    const m = manager(config({ onBreach: 'warn', hourlyUsd: 100 }));
    m.recordSpend(8, 'x');
    expect(m.check().thresholdsCrossed).toContain(80);
    m.markThresholdFired(80);
    expect(m.check().thresholdsCrossed).not.toContain(80);
  });

  it('round-trips config and honours a runtime update', () => {
    const m = manager(config({ enabled: false }));
    expect(m.getConfig().enabled).toBe(false);
    m.updateConfig(config({ enabled: true, dailyUsd: 4, hourlyUsd: 100 }));
    m.recordSpend(4, 'x');
    expect(m.check().breached).toBe(true);
    m.close();
  });
});

describe('status', () => {
  it('reports percent', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordSpend(5, 'x');
    expect(m.getStatus().dailyPercent).toBe(50);
    expect(m.dailyPercent()).toBe(50);
  });
});

describe('models without a price at admission (Task 102)', () => {
  const body = { max_tokens: 1_000_000, messages: [] };

  it('assesses an unknown model at the fallback price, and says so', () => {
    const m = manager(config());
    expect(m.assessHop('anthropic', 'claude-opus-9', body)).toEqual({
      // 1M output tokens at Sonnet's $15.
      usd: 15,
      basis: 'fallback',
    });
    expect(m.estimateLiability('anthropic', 'claude-opus-9', body)).toBe(15);
    expect(m.assessHop('anthropic', 'claude-sonnet-4-6', body).basis).toBe(
      'snapshot',
    );
    expect(m.assessHop('ollama', 'llama3.1', body)).toEqual({
      usd: 0,
      basis: 'free',
    });
    expect(m.assessHop('acme', 'acme-1', body)).toEqual({
      usd: undefined,
      basis: 'unpriced',
    });
  });

  it('sends such a hop by default', () => {
    const m = manager(config());
    expect(m.refusesUnpriced('anthropic', 'claude-opus-9')).toBe(false);
    expect(m.refusesUnpriced('acme', 'acme-1')).toBe(false);
  });

  it('refuses it when budget.unpriced.action is refuse', () => {
    const refuse = { ...DEFAULT_UNPRICED_SETTINGS, action: 'refuse' as const };
    const m = manager(config({ unpriced: refuse }));
    expect(m.refusesUnpriced('anthropic', 'claude-opus-9')).toBe(true);
    expect(m.refusesUnpriced('acme', 'acme-1')).toBe(true);
    expect(m.refusesUnpriced('anthropic', 'claude-sonnet-4-6')).toBe(false);
    expect(m.refusesUnpriced('ollama', 'llama3.1')).toBe(false);
    // Nothing is refused while budgets are off.
    const off = manager(config({ enabled: false, unpriced: refuse }));
    expect(off.refusesUnpriced('acme', 'acme-1')).toBe(false);
    // Without any snapshot every paid model is unpriced.
    const blind = manager(
      config({ unpriced: refuse }),
      { t: T0 },
      fixedPricing(undefined),
    );
    expect(blind.refusesUnpriced('anthropic', 'claude-sonnet-4-6')).toBe(true);
  });

  it('estimates a request with cache_control as a cache write', () => {
    const m = manager(config());
    const text = 'x'.repeat(3_000_000); // 1M tokens at 3 chars per token
    const plain = {
      max_tokens: 1,
      messages: [{ role: 'user', content: text }],
    };
    const cached = (ttl?: string) => ({
      max_tokens: 1,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text,
              cache_control: { type: 'ephemeral', ...(ttl ? { ttl } : {}) },
            },
          ],
        },
      ],
    });
    const cost = (b: unknown) =>
      m.estimateLiability('anthropic', 'claude-sonnet-4-6', b) ?? 0;
    // Fresh input: about $3. A 5-minute write: 1.25x. A 1-hour write: 2x.
    expect(cost(plain)).toBeCloseTo(3, 1);
    expect(cost(cached()) / cost(plain)).toBeCloseTo(1.25, 2);
    expect(cost(cached('1h')) / cost(plain)).toBeCloseTo(2, 2);
  });
});

describe('one ledger, two processes (Task 102)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const pair = (cfg: BudgetConfig) => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-budget-'));
    dirs.push(dir);
    const open = () =>
      new BudgetManager(cfg, {
        dir,
        now: () => T0,
        pricing: fixedPricing(PRICES),
        heartbeatMs: 0,
      });
    return { a: open(), b: open(), open };
  };

  it('check() sees spend the other process booked', async () => {
    const { a, b } = pair(config({ dailyUsd: 4, hourlyUsd: 100 }));
    expect(a.check().breached).toBe(false);
    await b.recordSpend(4, 'x');
    // Before Task 102, a kept its own cached totals until the next hour.
    expect(a.check()).toMatchObject({ breached: true, breachType: 'daily' });
    expect(a.getStatus().dailySpend).toBe(4);
    a.close();
    b.close();
  });

  it('the downgrade follows the other process too', async () => {
    const { a, b } = pair(
      config({ dailyUsd: 4, hourlyUsd: 100, onBreach: 'downgrade' }),
    );
    expect(a.breachDowngrade()).toBeUndefined();
    await b.recordSpend(4, 'x');
    expect(a.breachDowngrade()).toEqual({
      model: 'claude-sonnet-4-6',
      breachType: 'daily',
    });
    a.close();
    b.close();
  });

  it('the unpriced counters add up across processes and survive a restart', () => {
    const { a, b, open } = pair(config({ onBreach: 'warn' }));
    a.recordEvent(usage({ provider: 'acme', nativeModel: 'acme-1' }));
    b.recordEvent(usage({ provider: 'acme', nativeModel: 'acme-1' }));
    b.recordEvent(usage({ nativeModel: 'claude-opus-9' }));
    expect(a.getStatus()).toMatchObject({
      unpricedEvents: 2,
      fallbackPricedEvents: 1,
    });
    a.close();
    b.close();
    const again = open();
    expect(again.getStatus()).toMatchObject({
      unpricedEvents: 2,
      fallbackPricedEvents: 1,
    });
    again.close();
  });
});
