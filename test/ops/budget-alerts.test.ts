/**
 * Budget alerts (Task 51): threshold crossings fire once per threshold per
 * day and count open liability; admission breaches fire a breach alert.
 * Before this task the thresholds were computed and dropped.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  BudgetManager,
  type BudgetAlertTarget,
  type BudgetConfig,
} from '../../src/ops/budget/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-07-26T12:00:00.000Z');

interface Fired {
  kind: 'threshold' | 'breach';
  args: unknown[];
}

function recorder(): BudgetAlertTarget & { fired: Fired[] } {
  const fired: Fired[] = [];
  return {
    fired,
    fireThreshold: (...args) => fired.push({ kind: 'threshold', args }),
    fireBreach: (...args) => fired.push({ kind: 'breach', args }),
  };
}

function config(over: Partial<BudgetConfig> = {}): BudgetConfig {
  return {
    enabled: true,
    dailyUsd: 10,
    hourlyUsd: 20,
    perRequestUsd: 20,
    onBreach: 'block',
    downgradeTo: 'claude-sonnet-4-6',
    alertThresholds: [50, 80, 95],
    ...over,
  };
}

function manager(
  alerts: BudgetAlertTarget,
  cfg = config(),
  clock = { t: T0 },
): BudgetManager {
  return new BudgetManager(cfg, {
    database: new Database(':memory:'),
    now: () => clock.t,
    alerts,
  });
}

function spend(usd: number): CanonicalUsageEvent {
  return {
    provider: 'anthropic',
    nativeModel: 'claude-sonnet-4-6',
    inputTokens: 1,
    outputTokens: 1,
    costEstimateUsd: usd,
  } as unknown as CanonicalUsageEvent;
}

const thresholds = (fired: Fired[]): number[] =>
  fired.filter((f) => f.kind === 'threshold').map((f) => f.args[0] as number);

describe('budget threshold alerts', () => {
  it('fires each crossed threshold once per day as spend settles', async () => {
    const alerts = recorder();
    const budget = manager(alerts);
    await budget.recordEvent(spend(6));
    expect(thresholds(alerts.fired)).toEqual([50]);
    expect(alerts.fired[0].args).toEqual([50, 60, 6, 10]);
    await budget.recordEvent(spend(3));
    expect(thresholds(alerts.fired)).toEqual([50, 80]);
    await budget.recordEvent(spend(0.1));
    expect(thresholds(alerts.fired)).toEqual([50, 80]);
    await budget.recordEvent(spend(0.5));
    expect(thresholds(alerts.fired)).toEqual([50, 80, 95]);
    budget.close();
  });

  it('counts open liability at admission, before any spend is booked', async () => {
    const alerts = recorder();
    const budget = manager(alerts);
    const result = await budget.admit({
      attemptId: 'a1',
      logicalRequestId: 'l1',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      liabilityUsd: 8.5,
    });
    expect(result.admitted).toBe(true);
    expect(thresholds(alerts.fired)).toEqual([50, 80]);
    budget.close();
  });

  it('still fires daily thresholds while another ceiling is breached', async () => {
    const alerts = recorder();
    const budget = manager(alerts, config({ hourlyUsd: 1 }));
    await budget.recordEvent(spend(6));
    expect(thresholds(alerts.fired)).toEqual([50]);
    budget.close();
  });

  it('fires again on the next day', async () => {
    const alerts = recorder();
    const clock = { t: T0 };
    const budget = manager(alerts, config(), clock);
    await budget.recordEvent(spend(6));
    clock.t += DAY;
    await budget.recordEvent(spend(6));
    expect(thresholds(alerts.fired)).toEqual([50, 50]);
    budget.close();
  });
});

describe('budget breach alerts', () => {
  it('fires a per-request breach with the hop liability and ceiling', async () => {
    const alerts = recorder();
    const budget = manager(alerts, config({ perRequestUsd: 2 }));
    const result = await budget.admit({
      attemptId: 'a1',
      logicalRequestId: 'l1',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      liabilityUsd: 3,
    });
    expect(result.admitted).toBe(false);
    expect(alerts.fired).toEqual([
      { kind: 'breach', args: ['per-request', 3, 2] },
    ]);
    budget.close();
  });

  it('fires a daily breach when the window is full', async () => {
    const alerts = recorder();
    const budget = manager(alerts);
    await budget.recordEvent(spend(10));
    alerts.fired.length = 0;
    await budget.admit({
      attemptId: 'a2',
      logicalRequestId: 'l2',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      liabilityUsd: 0.5,
    });
    expect(alerts.fired).toEqual([{ kind: 'breach', args: ['daily', 10, 10] }]);
    budget.close();
  });

  it('fires an hourly breach with the hourly totals', async () => {
    const alerts = recorder();
    const budget = manager(alerts, config({ dailyUsd: 100, hourlyUsd: 1 }));
    await budget.recordEvent(spend(1));
    alerts.fired.length = 0;
    await budget.admit({
      attemptId: 'a3',
      logicalRequestId: 'l3',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      liabilityUsd: 0.1,
    });
    expect(alerts.fired).toEqual([{ kind: 'breach', args: ['hourly', 1, 1] }]);
    budget.close();
  });

  it('never lets a failing alert target break admission', async () => {
    const budget = manager({
      fireThreshold: () => {
        throw new Error('alert store down');
      },
      fireBreach: () => {
        throw new Error('alert store down');
      },
    });
    const result = await budget.admit({
      attemptId: 'a4',
      logicalRequestId: 'l4',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      liabilityUsd: 9,
    });
    expect(result.admitted).toBe(true);
    budget.close();
  });
});
