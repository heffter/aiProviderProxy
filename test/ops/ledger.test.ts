/**
 * Durable spend ledger (Task 36; PRD v2.3 9.2, 9.4, 10.2).
 *
 * Acceptance: concurrent admissions never double-admit past the soft limit;
 * kill-and-restart leaves interrupted reservations uncertain; a busy database
 * surfaces as LedgerBusyError (the gateway's overload response).
 */

import { describe, it, expect, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LedgerBusyError,
  SqliteLedgerStore,
  decideBreach,
  type AdmissionPolicy,
} from '../../src/ops/budget/ledger.js';
import {
  BudgetManager,
  type BudgetConfig,
} from '../../src/ops/budget/index.js';
import { applySqlitePragmas } from '../../src/ops/sqlite.js';

const dir = mkdtempSync(join(tmpdir(), 'aipp-ledger-'));
// File databases must be closed before Windows lets the directory go.
const opened: Database.Database[] = [];
afterAll(() => {
  for (const db of opened) if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const POLICY: AdmissionPolicy = {
  dailyUsd: 100,
  hourlyUsd: 1,
  perRequestUsd: 0.5,
  onBreach: 'block',
  dailyKey: '2026-07-26',
  hourlyKey: '2026-07-26T12',
};

function hop(id: string, liabilityUsd = 0.3) {
  return {
    id,
    logicalRequestId: `lr-${id}`,
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    liabilityUsd,
    now: 1,
  };
}

function fileDb(name: string): Database.Database {
  const db = applySqlitePragmas(new Database(join(dir, name)));
  opened.push(db);
  return db;
}

describe('soft admission', () => {
  it('admits while under the ceiling, so at most one admission crosses it', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => ledger.admit(hop(`a${i}`), POLICY)),
    );
    // 0 + 0.3 + 0.3 + 0.3 = 0.9 < 1 admits the 4th; the 5th sees 1.2.
    expect(results.filter((r) => r.admitted)).toHaveLength(4);
    expect(
      results.filter((r) => !r.admitted).every((r) => r.breach === 'hourly'),
    ).toBe(true);
    const totals = ledger.totals(POLICY.dailyKey, POLICY.hourlyKey);
    expect(totals.hourlyLiability).toBeCloseTo(1.2, 9);
  });

  it('holds across two connections to one database file', async () => {
    const a = new SqliteLedgerStore(fileDb('shared.db'));
    const b = new SqliteLedgerStore(fileDb('shared.db'));
    let admitted = 0;
    for (let i = 0; i < 10; i++) {
      const store = i % 2 === 0 ? a : b;
      if ((await store.admit(hop(`s${i}`), POLICY)).admitted) admitted += 1;
    }
    expect(admitted).toBe(4);
  });

  it('is idempotent per attempt id', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    await ledger.admit(hop('x'), POLICY);
    const again = await ledger.admit(hop('x'), POLICY);
    expect(again).toMatchObject({ admitted: true, duplicate: true });
    expect(await ledger.listOpen()).toHaveLength(1);
  });

  it('refuses a request whose own liability passes the per-request ceiling', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    const r = await ledger.admit(hop('big', 0.6), POLICY);
    expect(r).toMatchObject({ admitted: false, breach: 'per-request' });
    expect(await ledger.listOpen()).toHaveLength(0);
  });

  it('admits through a breach when the action is not block', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    const r = await ledger.admit(hop('w', 0.6), {
      ...POLICY,
      onBreach: 'warn',
    });
    expect(r).toMatchObject({
      admitted: true,
      breach: 'per-request',
      action: 'warn',
    });
  });

  it('treats a ceiling of 0 as no ceiling (Task 60.1)', () => {
    // 0 used to breach every admission, while the percent code read it as
    // uncapped.
    const t = {
      dailyCommitted: 500,
      dailyLiability: 0,
      hourlyCommitted: 50,
      hourlyLiability: 0,
    };
    const none = { dailyUsd: 0, hourlyUsd: 0, perRequestUsd: 0 };
    expect(decideBreach(10, t, none)).toBe('none');
    expect(decideBreach(10, t, { ...none, hourlyUsd: 40 })).toBe('hourly');
    expect(decideBreach(10, t, { ...none, perRequestUsd: 5 })).toBe(
      'per-request',
    );
  });

  it('decides breaches in order per-request, hourly, daily', () => {
    const t = {
      dailyCommitted: 0,
      dailyLiability: 0,
      hourlyCommitted: 0,
      hourlyLiability: 0,
    };
    expect(decideBreach(0.1, t, POLICY)).toBe('none');
    expect(decideBreach(0.1, { ...t, hourlyCommitted: 1 }, POLICY)).toBe(
      'hourly',
    );
    expect(decideBreach(0.1, { ...t, dailyLiability: 100 }, POLICY)).toBe(
      'daily',
    );
  });
});

describe('reservation lifecycle', () => {
  it('books actual spend and drops the liability when reconciled', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    await ledger.admit(hop('r', 0.3), POLICY);
    await ledger.markDispatched('r', 2);
    expect(
      await ledger.reconcile('r', { actualUsd: 0.05, usageKnown: true }, 3),
    ).toBe('reconciled');
    expect(ledger.totals(POLICY.dailyKey, POLICY.hourlyKey)).toEqual({
      dailyCommitted: 0.05,
      dailyLiability: 0,
      hourlyCommitted: 0.05,
      hourlyLiability: 0,
    });
  });

  it('keeps the liability of unknown usage (never $0)', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    await ledger.admit(hop('u', 0.3), POLICY);
    await ledger.markDispatched('u', 2);
    expect(
      await ledger.reconcile(
        'u',
        { actualUsd: undefined, usageKnown: false },
        3,
      ),
    ).toBe('uncertain');
    const totals = ledger.totals(POLICY.dailyKey, POLICY.hourlyKey);
    expect(totals.hourlyLiability).toBeCloseTo(0.3, 9);
    expect(totals.hourlyCommitted).toBe(0);
  });

  it('books nothing for known but unpriced usage', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    await ledger.admit(hop('p', 0), POLICY);
    expect(
      await ledger.reconcile(
        'p',
        { actualUsd: undefined, usageKnown: true },
        3,
      ),
    ).toBe('reconciled');
    expect(await ledger.listOpen()).toHaveLength(0);
    expect(
      await ledger.reconcile('none', { actualUsd: 1, usageKnown: true }, 3),
    ).toBe('no-reservation');
  });

  it('releases only uncertain reservations manually, with an audit row', async () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    await ledger.admit(hop('m', 0.3), POLICY);
    await expect(
      ledger.manualRelease('m', { reason: 'x', actor: 'owner' }, 4),
    ).rejects.toThrow(/only an uncertain reservation/);
    await ledger.markDispatched('m', 2);
    await ledger.reconcile('m', { actualUsd: undefined, usageKnown: false }, 3);
    await expect(
      ledger.manualRelease('m', { reason: ' ', actor: 'owner' }, 4),
    ).rejects.toThrow(/needs a reason/);
    const released = await ledger.manualRelease(
      'm',
      {
        reason: 'provider dashboard shows $0.02',
        actor: 'owner',
        actualUsd: 0.02,
      },
      5,
    );
    expect(released.state).toBe('released');
    const totals = ledger.totals(POLICY.dailyKey, POLICY.hourlyKey);
    expect(totals.hourlyLiability).toBe(0);
    expect(totals.hourlyCommitted).toBeCloseTo(0.02, 9);
    expect(ledger.adjustments()[0]).toMatchObject({
      reservationId: 'm',
      kind: 'manual-release',
      actor: 'owner',
      reason: 'provider dashboard shows $0.02',
    });
    expect(ledger.adjustments()[0].amountUsd).toBeCloseTo(-0.28, 9);
  });
});

describe('crash recovery', () => {
  const cfg: BudgetConfig = {
    enabled: true,
    dailyUsd: 100,
    hourlyUsd: 100,
    perRequestUsd: 10,
    onBreach: 'block',
    downgradeTo: 'x',
    alertThresholds: [],
  };

  it('releases never-sent reservations and keeps dispatched ones uncertain', async () => {
    const path = join(dir, 'crash.db');
    const first = new BudgetManager(cfg, {
      database: new Database(path),
      now: () => 1_000,
    });
    await first.admit({
      attemptId: 'sent',
      logicalRequestId: 'l1',
      provider: 'anthropic',
      model: 'm',
      liabilityUsd: 0.4,
    });
    await first.markDispatched('sent');
    await first.admit({
      attemptId: 'unsent',
      logicalRequestId: 'l2',
      provider: 'anthropic',
      model: 'm',
      liabilityUsd: 0.2,
    });
    // Killed: closed without settling anything.
    first.close();

    const restarted = new BudgetManager(cfg, {
      database: new Database(path),
      now: () => 1_000,
    });
    const status = restarted.getStatus();
    expect(status.recoveredAtStart).toEqual({ released: 1, uncertain: 1 });
    expect(status.dailyLiability).toBeCloseTo(0.4, 9);
    const open = await restarted.ledger.listOpen();
    expect(open.map((r) => [r.id, r.state])).toEqual([['sent', 'uncertain']]);
    restarted.close();
  });
});

describe('busy database', () => {
  it('raises LedgerBusyError instead of stalling', async () => {
    const path = join(dir, 'busy.db');
    const holder = new Database(path);
    opened.push(holder);
    new SqliteLedgerStore(holder);
    const contender = applySqlitePragmas(new Database(path), {
      synchronous: 'full',
      busyTimeoutMs: 0,
    });
    opened.push(contender);
    const ledger = new SqliteLedgerStore(contender);
    holder.exec('BEGIN IMMEDIATE');
    try {
      await expect(ledger.admit(hop('b'), POLICY)).rejects.toBeInstanceOf(
        LedgerBusyError,
      );
    } finally {
      holder.exec('ROLLBACK');
    }
    expect((await ledger.admit(hop('b'), POLICY)).admitted).toBe(true);
  });
});
