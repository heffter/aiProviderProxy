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
      monthlyCommitted: 0,
      monthlyLiability: 0,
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
      monthlyCommitted: 0,
      monthlyLiability: 0,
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
      monthlyCommitted: 0.05,
      monthlyLiability: 0,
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

describe('boot lease and retention (Task 57)', () => {
  const cfg: BudgetConfig = {
    enabled: true,
    dailyUsd: 100,
    hourlyUsd: 100,
    perRequestUsd: 10,
    onBreach: 'block',
    downgradeTo: 'm',
    alertThresholds: [],
  };
  const admitOne = (m: BudgetManager, id: string, dispatched = true) =>
    m
      .admit({
        attemptId: id,
        logicalRequestId: `l-${id}`,
        provider: 'anthropic',
        model: 'm',
        liabilityUsd: 0.5,
      })
      .then(() => (dispatched ? m.markDispatched(id) : undefined));
  const opts = (
    path: string,
    clock: { t: number },
    bootId: string,
    database = new Database(path),
  ) => ({
    database,
    now: () => clock.t,
    bootId,
    heartbeatMs: 0,
  });

  it("leaves a live process's in-flight reservations alone", async () => {
    const path = join(dir, 'two-procs.db');
    const clock = { t: 10_000_000 };
    const a = new BudgetManager(cfg, opts(path, clock, 'boot-a'));
    await admitOne(a, 'a-live');
    // Process B starts while A is still serving (overlapping restart).
    const b = new BudgetManager(cfg, opts(path, clock, 'boot-b'));
    expect(b.getStatus().recoveredAtStart).toEqual({
      released: 0,
      uncertain: 0,
    });
    const open = await b.ledger.listOpen();
    expect(open.map((r) => [r.id, r.state])).toEqual([
      ['a-live', 'dispatched'],
    ]);
    a.close();
    b.close();
  });

  it('recovers a killed process once its heartbeat is stale', async () => {
    const path = join(dir, 'killed.db');
    const clock = { t: 10_000_000 };
    const aDb = new Database(path);
    const a = new BudgetManager(cfg, opts(path, clock, 'boot-a', aDb));
    await admitOne(a, 'a-sent');
    await admitOne(a, 'a-unsent', false);
    // Killed: no close(), no further heartbeats.
    const b = new BudgetManager(cfg, opts(path, clock, 'boot-b'));
    expect((await b.ledger.listOpen()).map((r) => r.state)).toEqual([
      'dispatched',
      'reserved',
    ]);
    clock.t += 121_000;
    b.maintain();
    const open = await b.ledger.listOpen();
    expect(open.map((r) => [r.id, r.state])).toEqual([['a-sent', 'uncertain']]);
    expect(b.getStatus().recoveredAtStart).toEqual({
      released: 1,
      uncertain: 1,
    });
    b.close();
    aDb.close(); // the file handle only; the boot stays dead
  });

  it('compacts rows past the retention window, keeping totals and audit', async () => {
    const path = join(dir, 'compact.db');
    const day = 24 * 60 * 60 * 1000;
    const clock = { t: Date.UTC(2026, 0, 1, 10) };
    const m = new BudgetManager(
      { ...cfg, retentionDays: 30 },
      opts(path, clock, 'boot-c'),
    );
    for (const id of ['x1', 'x2']) {
      await admitOne(m, id);
      await m.ledger.reconcile(
        id,
        { actualUsd: 0.25, usageKnown: true },
        clock.t,
      );
    }
    await m.recordSpend(0.25, 'm');
    await admitOne(m, 'stuck'); // will be uncertain
    await m.ledger.recoverInterrupted(clock.t);
    const db = new Database(path);
    const hourTotal = () =>
      db
        .prepare(
          `SELECT SUM(amount) AS t, COUNT(*) AS n FROM spend_log WHERE hourly_window = '2026-01-01T10'`,
        )
        .get() as { t: number; n: number };
    const before = hourTotal();
    expect(before.n).toBeGreaterThan(1);

    clock.t += 31 * day;
    const r = m.ledger.compact(clock.t - 30 * day, clock.t);
    expect(r.writtenOff).toBe(1);
    const after = hourTotal();
    expect(after.n).toBe(1);
    expect(after.t).toBeCloseTo(before.t, 9);
    expect(await m.ledger.listOpen()).toEqual([]);
    expect(
      m.ledger.adjustments().some((a) => a.kind === 'retention_write_off'),
    ).toBe(true);
    // A second run changes nothing.
    expect(m.ledger.compact(clock.t - 30 * day, clock.t)).toEqual({
      spendRows: 0,
      reservations: 0,
      writtenOff: 0,
    });
    db.close();
    m.close();
  });
});

describe('event counters and the data version (Task 102)', () => {
  it('adds up a counter per day and reports the month', () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    ledger.bumpCounter('unpriced_events', '2026-07-01');
    ledger.bumpCounter('unpriced_events', '2026-07-26');
    ledger.bumpCounter('unpriced_events', '2026-07-26', 3);
    ledger.bumpCounter('unpriced_events', '2026-06-30');
    ledger.bumpCounter('other', '2026-07-26');
    expect(ledger.counterForMonth('unpriced_events', '2026-07-26')).toBe(5);
    expect(ledger.counterForMonth('unpriced_events', '2026-06-02')).toBe(1);
    expect(ledger.counterForMonth('unpriced_events', '2026-08-01')).toBe(0);
    expect(ledger.counterForMonth('never', '2026-07-26')).toBe(0);
  });

  it('compaction drops counters older than the cutoff only', () => {
    const ledger = new SqliteLedgerStore(new Database(':memory:'));
    ledger.bumpCounter('unpriced_events', '2026-07-01');
    ledger.bumpCounter('unpriced_events', '2026-07-26');
    const now = Date.parse('2026-07-27T00:00:00.000Z');
    ledger.compact(Date.parse('2026-07-10T00:00:00.000Z'), now);
    expect(ledger.counterForMonth('unpriced_events', '2026-07-26')).toBe(1);
  });

  it('the data version moves on another connection commit, not on its own', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aipp-ledger-dv-'));
    const path = join(scratch, 'budget.db');
    const dbs = [new Database(path), new Database(path)];
    const mine = new SqliteLedgerStore(dbs[0]);
    const theirs = new SqliteLedgerStore(dbs[1]);
    try {
      const before = mine.dataVersion();
      mine.bumpCounter('c', '2026-07-26');
      expect(mine.dataVersion()).toBe(before);
      theirs.bumpCounter('c', '2026-07-26');
      expect(mine.dataVersion()).not.toBe(before);
      expect(mine.counterForMonth('c', '2026-07-26')).toBe(2);
    } finally {
      for (const db of dbs) db.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
