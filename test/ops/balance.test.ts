/**
 * Provider account balances (Task 81): live readers, estimates from a
 * prepaid entry, and the ledger's spend per provider.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  balanceReportLines,
  collectBalances,
  estimateBalance,
  readLiveBalance,
  type BalanceFetch,
} from '../../src/ops/balance/balance.js';
import {
  SqliteLedgerStore,
  type AdmissionPolicy,
} from '../../src/ops/budget/ledger.js';

const KEY = 'sk-secret-123';

/** A fetch that answers per URL and records what it was asked. */
function fakeFetch(answers: Record<string, { status: number; body: unknown }>) {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const fn: BalanceFetch = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    const a = answers[url];
    if (!a) throw new Error(`unexpected ${url}`);
    return { status: a.status, text: async () => JSON.stringify(a.body) };
  };
  return { fn, calls };
}

const DEEPSEEK = 'https://api.deepseek.com/user/balance';
const OPENROUTER = 'https://openrouter.ai/api/v1/credits';

describe('live balance readers', () => {
  it('reads DeepSeek, preferring the USD entry', async () => {
    const { fn, calls } = fakeFetch({
      [DEEPSEEK]: {
        status: 200,
        body: {
          is_available: true,
          balance_infos: [
            { currency: 'CNY', total_balance: '70.00' },
            { currency: 'USD', total_balance: '9.99' },
          ],
        },
      },
    });
    const r = await readLiveBalance('deepseek', KEY, fn);
    expect(r.balance).toEqual({
      available: 9.99,
      currency: 'USD',
      source: 'deepseek /user/balance',
    });
    // The key goes to the provider's own host only.
    expect(calls).toEqual([{ url: DEEPSEEK, auth: `Bearer ${KEY}` }]);
  });

  it('reads OpenRouter credits as total minus usage', async () => {
    const { fn } = fakeFetch({
      [OPENROUTER]: {
        status: 200,
        body: { data: { total_credits: 10, total_usage: 1.4047 } },
      },
    });
    const r = await readLiveBalance('openrouter', KEY, fn);
    expect(r.balance).toMatchObject({
      available: 8.5953,
      total: 10,
      used: 1.4047,
    });
  });

  it('reports failures without the key', async () => {
    const { fn } = fakeFetch({ [OPENROUTER]: { status: 403, body: {} } });
    expect(await readLiveBalance('openrouter', KEY, fn)).toEqual({
      error: 'HTTP 403',
    });
    const thrower: BalanceFetch = async () => {
      throw new Error(`boom ${KEY}`);
    };
    const r = await readLiveBalance('deepseek', KEY, thrower);
    expect(r.error).toBe('request failed');
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(await readLiveBalance('together', KEY, thrower)).toEqual({
      error: 'no balance endpoint',
    });
  });
});

describe('estimates from a prepaid entry', () => {
  it('subtracts spend and uncertain liability, never below zero', () => {
    expect(
      estimateBalance(
        { amountUsd: 50, asOf: '2026-12-01' },
        { spentUsd: 12.5, uncertainUsd: 0.5 },
      ).available,
    ).toBe(37);
    expect(
      estimateBalance(
        { amountUsd: 5, asOf: '2026-12-01' },
        { spentUsd: 9, uncertainUsd: 0 },
      ).available,
    ).toBe(0);
  });
});

const POLICY: AdmissionPolicy = {
  dailyUsd: 100,
  hourlyUsd: 100,
  perRequestUsd: 10,
  onBreach: 'block',
  dailyKey: '2026-12-14',
  hourlyKey: '2026-12-14T08',
};

async function ledgerWith(
  rows: Array<{ id: string; provider: string; now: number; actual?: number }>,
) {
  const ledger = new SqliteLedgerStore(new Database(':memory:'));
  for (const r of rows) {
    await ledger.admit(
      {
        id: r.id,
        logicalRequestId: `lr-${r.id}`,
        provider: r.provider,
        model: 'm',
        liabilityUsd: 0.4,
        now: r.now,
      },
      POLICY,
    );
    await ledger.markDispatched(r.id, r.now);
    await ledger.reconcile(
      r.id,
      r.actual === undefined
        ? { actualUsd: undefined, usageKnown: false }
        : { actualUsd: r.actual, usageKnown: true },
      r.now,
    );
  }
  return ledger;
}

describe('ledger spend per provider', () => {
  it('sums reconciled cost and uncertain liability since a time', async () => {
    const ledger = await ledgerWith([
      { id: 'old', provider: 'together', now: 100, actual: 5 },
      { id: 'a', provider: 'together', now: 1000, actual: 0.25 },
      { id: 'b', provider: 'together', now: 2000 },
      { id: 'c', provider: 'openai', now: 3000, actual: 1 },
    ]);
    expect(ledger.spendByProvider(1000)).toEqual({
      together: { spentUsd: 0.25, uncertainUsd: 0.4, unpricedCalls: 0 },
      openai: { spentUsd: 1, uncertainUsd: 0, unpricedCalls: 0 },
    });
  });
});

describe('a call released by hand (Task 146)', () => {
  it('counts at the cost that was given for it', async () => {
    const ledger = await ledgerWith([
      { id: 'a', provider: 'together', now: 1000, actual: 1 },
      { id: 'b', provider: 'together', now: 2000 },
      { id: 'c', provider: 'together', now: 2000 },
    ]);
    const audit = { reason: 'checked', actor: 'me' };
    await ledger.manualRelease('b', { ...audit, actualUsd: 0.25 }, 3000);
    await ledger.manualRelease('c', audit, 3000);
    expect(ledger.spendByProvider(0).together).toEqual({
      spentUsd: 1.25,
      uncertainUsd: 0,
      unpricedCalls: 0,
    });
    expect(ledger.oldestCall()).toBe(1000);
  });
});

describe('aipp balance rows', () => {
  it('uses live where it can and estimates elsewhere', async () => {
    const ledger = await ledgerWith([
      {
        id: 't',
        provider: 'together',
        now: Date.parse('2026-12-10'),
        actual: 2,
      },
    ]);
    const { fn, calls } = fakeFetch({
      [DEEPSEEK]: { status: 500, body: {} },
      [OPENROUTER]: {
        status: 200,
        body: { data: { total_credits: 10, total_usage: 1 } },
      },
    });
    const rows = await collectBalances({
      providers: ['openrouter', 'deepseek', 'together', 'openai'],
      keyFor: (p) => (p === 'openai' ? undefined : KEY),
      prepaidFor: (p) =>
        p === 'together' ? { amountUsd: 50, asOf: '2026-12-01' } : undefined,
      spendSince: (since) => ledger.spendByProvider(since),
      recording: true,
      recordsSinceMs: Date.parse('2026-10-01'),
      monthStartMs: Date.parse('2026-12-01'),
      fetchFn: fn,
    });
    // Together has no endpoint, so it is never asked.
    expect(calls.map((c) => c.url).sort()).toEqual([DEEPSEEK, OPENROUTER]);
    expect(rows[0].live?.available).toBe(9);
    expect(rows[1]).toMatchObject({ liveError: 'HTTP 500' });
    expect(rows[1].estimate).toBeUndefined();
    expect(rows[2].estimate?.available).toBe(48);
    expect(rows[2].monthSpentUsd).toBe(2);
    const lines = balanceReportLines(rows);
    expect(lines[0]).toContain('$9.00 left');
    expect(lines[1]).toContain('unknown  live: HTTP 500');
    expect(lines[2]).toContain('~$48.00 left');
    expect(lines[3]).toContain('set providers.openai.prepaid');
    expect(lines.join('\n')).not.toContain(KEY);
  });

  const row = async (
    over: Partial<Parameters<typeof collectBalances>[0]>,
  ): Promise<string> =>
    balanceReportLines(
      await collectBalances({
        providers: ['together'],
        keyFor: () => undefined,
        prepaidFor: () => ({ amountUsd: 40, asOf: '2026-12-01' }),
        spendSince: () => ({}),
        recording: true,
        recordsSinceMs: 0,
        monthStartMs: 0,
        fetchFn: fakeFetch({}).fn,
        ...over,
      }),
    ).join('\n');

  it('does not guess while no spend is recorded (Task 146)', async () => {
    const text = await row({ recording: false });
    expect(text).toContain('unknown');
    expect(text).toContain('budgets are off');
    expect(text).not.toContain('$40.00 left');
  });

  it('compares days, and knows when nothing is on record (Task 146)', async () => {
    const sameDay = await row({
      recordsSinceMs: Date.parse('2026-12-01T09:00:00Z'),
    });
    expect(sameDay).toContain('~$40.00 left');
    expect(sameDay).not.toContain('at most');
    expect(await row({ recordsSinceMs: undefined })).toContain(
      'at most that: no call is on record yet',
    );
  });

  it('says when it can only be less than shown (Task 146)', async () => {
    const text = await row({
      spendSince: () => ({
        together: { spentUsd: 1, uncertainUsd: 0, unpricedCalls: 3 },
      }),
      recordsSinceMs: Date.parse('2026-12-05'),
    });
    expect(text).toContain('~$39.00 left');
    expect(text).toContain('3 call(s) without a known price');
    expect(text).toContain('the first call on record is of 2026-12-05');
  });
});
