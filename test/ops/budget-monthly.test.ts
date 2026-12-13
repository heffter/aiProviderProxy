/**
 * Monthly budget window (Task 75.1): spend summed over the UTC calendar month
 * from the ledger's daily keys, checked after the hourly and daily ceilings.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  BudgetManager,
  type BudgetConfig,
} from '../../src/ops/budget/index.js';
import {
  SqliteLedgerStore,
  decideBreach,
} from '../../src/ops/budget/ledger.js';
import { explainBudgetState, quotaReport } from '../../src/cli/operator.js';
import { defaultConfig } from '../../src/config/index.js';

const DAY = 24 * 60 * 60 * 1000;
// 2026-12-30 12:00 UTC: the next two days cross into January.
const T0 = Date.parse('2026-12-30T12:00:00.000Z');

function config(over: Partial<BudgetConfig> = {}): BudgetConfig {
  return {
    enabled: true,
    dailyUsd: 10,
    hourlyUsd: 10,
    perRequestUsd: 5,
    monthlyUsd: 15,
    onBreach: 'block',
    downgradeTo: 'claude-sonnet-4-6',
    alertThresholds: [],
    ...over,
  };
}

function manager(cfg: BudgetConfig, clock: { t: number }) {
  return new BudgetManager(cfg, {
    database: new Database(':memory:'),
    now: () => clock.t,
  });
}

const hop = (id: string, liabilityUsd = 1) => ({
  attemptId: id,
  logicalRequestId: id,
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  liabilityUsd,
});

describe('ledger month totals', () => {
  it('sums the days of the daily key month, open liability included', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    const w = (day: string) => ({ dailyKey: day, hourlyKey: `${day}T10` });
    await ledger.recordSpend(3, 'm', w('2026-12-01'), 1);
    await ledger.recordSpend(4, 'm', w('2026-12-31'), 2);
    await ledger.recordSpend(100, 'm', w('2026-11-30'), 3);
    await ledger.recordSpend(100, 'm', w('2027-01-01'), 4);
    await ledger.admit(
      {
        id: 'r1',
        logicalRequestId: 'r1',
        provider: 'p',
        model: 'm',
        liabilityUsd: 2,
        now: 5,
      },
      {
        dailyUsd: 0,
        hourlyUsd: 0,
        perRequestUsd: 0,
        onBreach: 'block',
        dailyKey: '2026-12-15',
        hourlyKey: '2026-12-15T10',
      },
    );
    const t = ledger.totals('2026-12-15', '2026-12-15T10');
    expect(t.monthlyCommitted).toBe(7);
    expect(t.monthlyLiability).toBe(2);
    expect(t.dailyCommitted).toBe(0);
  });

  it('breaches monthly only after hourly and daily, and 0 means none', () => {
    const t = {
      dailyCommitted: 1,
      dailyLiability: 0,
      hourlyCommitted: 1,
      hourlyLiability: 0,
      monthlyCommitted: 20,
      monthlyLiability: 0,
    };
    const base = { dailyUsd: 10, hourlyUsd: 10, perRequestUsd: 0 };
    expect(decideBreach(0, t, { ...base, monthlyUsd: 20 })).toBe('monthly');
    expect(decideBreach(0, t, { ...base, monthlyUsd: 0 })).toBe('none');
    expect(decideBreach(0, t, base)).toBe('none');
    expect(
      decideBreach(
        0,
        { ...t, dailyCommitted: 10 },
        { ...base, monthlyUsd: 20 },
      ),
    ).toBe('daily');
  });
});

describe('BudgetManager monthly ceiling', () => {
  it('blocks once the month is spent, across days, and resets next month', async () => {
    const clock = { t: T0 };
    const m = manager(config(), clock);
    await m.recordSpend(8, 'x'); // Dec 30
    clock.t += DAY;
    await m.recordSpend(7, 'x'); // Dec 31: month at 15, day at 7
    const blocked = await m.admit(hop('a'));
    expect(blocked).toMatchObject({ admitted: false, breachType: 'monthly' });
    const status = m.getStatus();
    expect(status).toMatchObject({
      monthlySpend: 15,
      monthlyLimit: 15,
      monthlyPercent: 100,
      breached: true,
      breachType: 'monthly',
    });
    clock.t += DAY; // Jan 1
    expect(await m.admit(hop('b'))).toMatchObject({ admitted: true });
    expect(m.getStatus().monthlySpend).toBe(0);
    m.close();
  });

  it('downgrades on a monthly breach and raises a monthly alert', async () => {
    const clock = { t: T0 };
    const fired: Array<[string, number, number]> = [];
    const m = new BudgetManager(config({ onBreach: 'downgrade' }), {
      database: new Database(':memory:'),
      now: () => clock.t,
      alerts: {
        fireBreach: (type, spend, limit) => fired.push([type, spend, limit]),
        fireThreshold: () => null,
      },
    });
    await m.recordSpend(9, 'x');
    clock.t += DAY;
    await m.recordSpend(6, 'x');
    expect(m.breachDowngrade()).toEqual({
      model: 'claude-sonnet-4-6',
      breachType: 'monthly',
    });
    const admitted = await m.admit(hop('c'));
    expect(admitted).toMatchObject({ admitted: true, breachType: 'monthly' });
    // Admitted under downgrade, so its $1 reservation is in the month too.
    expect(fired[0]).toEqual(['monthly', 16, 15]);
    m.close();
  });

  it('has no monthly ceiling by default', async () => {
    const clock = { t: T0 };
    const m = manager(config({ monthlyUsd: undefined }), clock);
    await m.recordSpend(9, 'x');
    clock.t += DAY;
    await m.recordSpend(9, 'x');
    expect(await m.admit(hop('d'))).toMatchObject({ admitted: true });
    expect(m.getStatus()).toMatchObject({ monthlyLimit: 0, monthlyPercent: 0 });
    m.close();
  });
});

describe('operator reports', () => {
  const totals = {
    dailyCommitted: 1,
    dailyLiability: 0,
    hourlyCommitted: 1,
    hourlyLiability: 0,
    monthlyCommitted: 59,
    monthlyLiability: 2,
  };

  it('policy explain names a monthly downgrade', () => {
    expect(
      explainBudgetState(
        {
          enabled: true,
          dailyUsd: 10,
          hourlyUsd: 10,
          monthlyUsd: 60,
          onBreach: 'downgrade',
          downgradeTo: 'cheap',
        },
        totals,
      ).breach,
    ).toEqual({ model: 'cheap', breachType: 'monthly' });
  });

  it('quota status shows the month row only with a monthly ceiling', () => {
    const budget = { ...defaultConfig().budget, enabled: true };
    const lines = (monthlyUsd: number) =>
      quotaReport({
        budget: { ...budget, monthlyUsd },
        totals,
        open: [],
      } as unknown as Parameters<typeof quotaReport>[0]).lines.join('\n');
    expect(lines(60)).toMatch(/month\s+limit \$60\.00 .*booked \$59/);
    expect(lines(0)).not.toMatch(/month\s+limit/);
  });
});
