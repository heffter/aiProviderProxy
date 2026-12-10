/**
 * Unified budget manager unit tests (epic AIPP-11, subtask 11.2).
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  BudgetManager,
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

  it('counts an unpriced event instead of booking $0 (Task 25)', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordEvent(usage({ nativeModel: 'claude-opus-9' }));
    expect(m.getStatus().dailySpend).toBe(0);
    expect(m.getStatus().unpricedEvents).toBe(1);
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

describe('status and reset', () => {
  it('reports percent and clears on reset', () => {
    const m = manager(config({ onBreach: 'warn' }));
    m.recordSpend(5, 'x');
    expect(m.getStatus().dailyPercent).toBe(50);
    expect(m.dailyPercent()).toBe(50);
    m.reset();
    expect(m.getStatus().dailySpend).toBe(0);
  });
});
