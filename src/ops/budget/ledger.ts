/**
 * Durable spend ledger with soft admission (Task 36; PRD v2.3 sections 9.2,
 * 9.4, 10.2).
 *
 * Every dispatched hop holds one reservation row, keyed by its attempt id
 * (the idempotency key), in the budget database:
 *
 *   reserved -> dispatched -> reconciled | uncertain
 *          \-> released (never sent)          uncertain -> released (manual)
 *
 * - Admission runs in a `BEGIN IMMEDIATE` transaction: it reads the window's
 *   committed spend plus the open liability of other reservations and inserts
 *   its own row atomically, so concurrent admissions, from this process or
 *   another one on the same file, never both slip under the ceiling.
 * - The dispatch intent (`dispatched`) is committed before the request is
 *   sent, in the admission transaction itself when the hop is sent right
 *   away (`dispatchNow`: one fsync per hop, not two). After a crash, a row
 *   still `reserved` was never sent and is released; a `dispatched` row may
 *   have been billed and becomes `uncertain`.
 * - `uncertain` keeps its liability: unknown usage is never released as $0.
 *   Only a manual release clears it, and that writes an audit row.
 * - A busy database (another writer past `busy_timeout`) raises
 *   {@link LedgerBusyError}, which callers turn into an overload response.
 *
 * Soft limit: a request is admitted while committed spend plus open
 * liability is below the ceiling, so at most one admission crosses it. This
 * is best-effort protection, not a spend guarantee: liability is an estimate.
 *
 * The interface is Promise-based so the store can move to a worker thread
 * without caller changes (DF1). {@link LedgerStore.totals} is the one
 * synchronous read, for status and downgrade decisions; a worker-backed store
 * would serve it from the totals its last operation returned.
 */

import type Database from 'better-sqlite3';
import { addColumnIfMissing, migrate, type Migration } from '../sqlite.js';

/** Lifecycle of a reservation. */
export type ReservationState =
  'reserved' | 'dispatched' | 'reconciled' | 'uncertain' | 'released';

/** States whose liability still counts against the ceilings. */
/** The model name of a spend_log row that rolls up an hour (Task 57). */
export const COMPACTED_MODEL = '(compacted)';

const OPEN_STATES: readonly ReservationState[] = [
  'reserved',
  'dispatched',
  'uncertain',
];
const OPEN_SQL = OPEN_STATES.map((s) => `'${s}'`).join(', ');

/** What a breach does (mirrors the budget config). */
export type LedgerBreachAction = 'block' | 'downgrade' | 'alert' | 'warn';

/** Which ceiling an admission breached. */
export type LedgerBreach =
  'none' | 'daily' | 'hourly' | 'monthly' | 'per-request';

/** Spend in a window: booked spend plus open liability. */
export interface WindowTotals {
  dailyCommitted: number;
  dailyLiability: number;
  hourlyCommitted: number;
  hourlyLiability: number;
  /** The UTC calendar month of the daily window (Task 75.1). */
  monthlyCommitted: number;
  monthlyLiability: number;
}

/** The ceilings and windows an admission is checked against. */
export interface AdmissionPolicy {
  dailyUsd: number;
  hourlyUsd: number;
  perRequestUsd: number;
  /** Ceiling for the UTC calendar month; absent or 0 means none (Task 75.1). */
  monthlyUsd?: number;
  onBreach: LedgerBreachAction;
  dailyKey: string;
  hourlyKey: string;
}

/** One hop asking to be admitted. */
export interface AdmissionRequest {
  /** The attempt id: the reservation's idempotency key. */
  id: string;
  logicalRequestId: string;
  provider: string;
  model: string;
  /** Estimated worst-case cost; 0 when the model is unpriced. */
  liabilityUsd: number;
  now: number;
  /**
   * Commit the dispatch intent in the same transaction (one fsync instead of
   * two) when the hop is sent right after admission. Such a row is
   * `dispatched` from the start, so a crash leaves it uncertain.
   */
  dispatchNow?: boolean;
}

/** The admission outcome. */
export interface AdmissionResult {
  admitted: boolean;
  breach: LedgerBreach;
  action: 'allow' | LedgerBreachAction;
  /** True when the id already had a reservation (a repeated call). */
  duplicate: boolean;
  totals: WindowTotals;
}

/** A reservation row. */
export interface Reservation {
  id: string;
  logicalRequestId: string;
  provider: string;
  model: string;
  state: ReservationState;
  liabilityUsd: number;
  actualUsd: number | null;
  dailyWindow: string;
  hourlyWindow: string;
  createdAt: number;
  updatedAt: number;
}

/** What reconciling a reservation did. */
export type ReconcileOutcome = 'reconciled' | 'uncertain' | 'no-reservation';

/** Thrown when the database stays locked past `busy_timeout`. */
export class LedgerBusyError extends Error {
  constructor(cause: unknown) {
    super('spend ledger is busy (another writer holds the database)');
    this.name = 'LedgerBusyError';
    this.cause = cause;
  }
}

/** The spend ledger contract. */
export interface LedgerStore {
  /** Admit a hop or refuse it (block); never blocks the event loop long. */
  admit(
    request: AdmissionRequest,
    policy: AdmissionPolicy,
  ): Promise<AdmissionResult>;
  /** Commit the dispatch intent; call before sending upstream. */
  markDispatched(id: string, now: number): Promise<void>;
  /** Release a reservation that was never sent. */
  release(id: string, now: number): Promise<void>;
  /**
   * Settle a reservation from its usage event. `actualUsd` undefined with
   * `usageKnown` false keeps the liability (uncertain); undefined with known
   * usage means unpriced and books nothing.
   */
  reconcile(
    id: string,
    settlement: { actualUsd: number | undefined; usageKnown: boolean },
    now: number,
  ): Promise<ReconcileOutcome>;
  /** Book spend that had no reservation (e.g. admission was not wired). */
  recordSpend(
    amountUsd: number,
    model: string,
    windows: { dailyKey: string; hourlyKey: string },
    now: number,
  ): Promise<void>;
  /** Audited manual release of an uncertain reservation. */
  manualRelease(
    id: string,
    audit: { reason: string; actor: string; actualUsd?: number },
    now: number,
  ): Promise<Reservation>;
  /** Startup recovery: reserved rows are released, dispatched ones uncertain. */
  recoverInterrupted(
    now: number,
  ): Promise<{ released: number; uncertain: number }>;
  /** Reservations still holding liability. */
  listOpen(): Promise<Reservation[]>;
  /** Spend and liability for the given windows (synchronous read). */
  totals(dailyKey: string, hourlyKey: string): WindowTotals;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spend_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  amount REAL NOT NULL,
  model TEXT NOT NULL,
  daily_window TEXT NOT NULL,
  hourly_window TEXT NOT NULL,
  timestamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spend_daily ON spend_log(daily_window);
CREATE INDEX IF NOT EXISTS idx_spend_hourly ON spend_log(hourly_window);
CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  logical_request_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN
    ('reserved', 'dispatched', 'reconciled', 'uncertain', 'released')),
  liability_usd REAL NOT NULL,
  actual_usd REAL,
  daily_window TEXT NOT NULL,
  hourly_window TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_res_state ON reservations(state);
CREATE INDEX IF NOT EXISTS idx_res_daily ON reservations(daily_window);
CREATE INDEX IF NOT EXISTS idx_res_hourly ON reservations(hourly_window);
CREATE TABLE IF NOT EXISTS boots (
  boot_id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS counters (
  name TEXT NOT NULL,
  daily_window TEXT NOT NULL,
  value INTEGER NOT NULL,
  PRIMARY KEY (name, daily_window)
);
CREATE TABLE IF NOT EXISTS ledger_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reservation_id TEXT,
  kind TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  timestamp INTEGER NOT NULL
);`;

interface ReservationRow {
  id: string;
  logical_request_id: string;
  provider: string;
  model: string;
  state: ReservationState;
  liability_usd: number;
  actual_usd: number | null;
  daily_window: string;
  hourly_window: string;
  created_at: number;
  updated_at: number;
}

function toReservation(row: ReservationRow): Reservation {
  return {
    id: row.id,
    logicalRequestId: row.logical_request_id,
    provider: row.provider,
    model: row.model,
    state: row.state,
    liabilityUsd: row.liability_usd,
    actualUsd: row.actual_usd,
    dailyWindow: row.daily_window,
    hourlyWindow: row.hourly_window,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return (
    typeof code === 'string' &&
    (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'))
  );
}

/** Run a database operation, mapping lock contention to LedgerBusyError. */
function guarded<T>(op: () => T): T {
  try {
    return op();
  } catch (err) {
    if (isBusy(err)) {
      throw new LedgerBusyError(err);
    }
    throw err;
  }
}

/** The ledger schema, step by step (Task 114). */
const LEDGER_MIGRATIONS: readonly Migration[] = [
  { name: 'ledger tables', up: (db) => db.exec(SCHEMA) },
  {
    // Task 57: reservations carry the boot that admitted them. Added to an
    // existing ledger in place; old rows keep NULL and count as orphaned.
    // The gateway and an `aipp` command can open the ledger at the same
    // moment; `migrate` makes the second wait instead of adding it twice.
    name: 'reservations.boot_id',
    up: (db) => {
      addColumnIfMissing(db, 'reservations', 'boot_id', 'TEXT');
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_res_boot ON reservations(boot_id)`,
      );
    },
  },
];

/** The ledger over better-sqlite3 (the budget database). */
export class SqliteLedgerStore implements LedgerStore {
  /** The process boot that owns new reservations (Task 57); see setBoot. */
  private bootId: string | null = null;

  constructor(private readonly db: Database.Database) {
    migrate(db, 'budget ledger', LEDGER_MIGRATIONS);
  }

  /**
   * Register this process's boot (Task 57). New reservations are tagged
   * with it, and its heartbeat tells other processes it is alive.
   */
  registerBoot(bootId: string, pid: number, now: number): void {
    guarded(() =>
      this.db
        .prepare(
          `INSERT OR REPLACE INTO boots (boot_id, pid, started_at, heartbeat_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(bootId, pid, now, now),
    );
    this.bootId = bootId;
  }

  /** Renew this boot's heartbeat. */
  heartbeat(now: number): void {
    if (this.bootId === null) {
      return;
    }
    guarded(() =>
      this.db
        .prepare(`UPDATE boots SET heartbeat_at = ? WHERE boot_id = ?`)
        .run(now, this.bootId),
    );
  }

  /**
   * Mark this boot as ended (graceful shutdown): heartbeat 0 means dead
   * whatever the clock says, so its open reservations become recoverable at
   * once by any process.
   */
  endBoot(): void {
    if (this.bootId === null) {
      return;
    }
    guarded(() =>
      this.db
        .prepare(`UPDATE boots SET heartbeat_at = 0 WHERE boot_id = ?`)
        .run(this.bootId),
    );
  }

  /**
   * Recover the open reservations of boots that are no longer alive (Task
   * 57): reserved rows are released (never sent), dispatched ones become
   * uncertain (possibly billed). A boot is dead when its heartbeat is older
   * than `staleMs`; rows without a boot (from before Task 57) are orphans.
   * This process's own rows and those of live boots are never touched, so a
   * second process or an overlapping restart keeps its in-flight requests.
   */
  recoverDeadBoots(
    now: number,
    staleMs: number,
  ): { released: number; uncertain: number } {
    return guarded(() =>
      this.db
        .transaction(() => {
          const dead = `(boot_id IS NULL OR boot_id NOT IN (
              SELECT boot_id FROM boots WHERE heartbeat_at > 0 AND heartbeat_at >= ?
            ))${this.bootId === null ? '' : ' AND (boot_id IS NULL OR boot_id <> ?)'}`;
          const args: unknown[] = [now - staleMs];
          if (this.bootId !== null) {
            args.push(this.bootId);
          }
          const released = this.db
            .prepare(
              `UPDATE reservations SET state = 'released', updated_at = ?
               WHERE state = 'reserved' AND ${dead}`,
            )
            .run(now, ...args).changes;
          const uncertain = this.db
            .prepare(
              `UPDATE reservations SET state = 'uncertain', updated_at = ?
               WHERE state = 'dispatched' AND ${dead}`,
            )
            .run(now, ...args).changes;
          // A dead boot with nothing left open is forgotten.
          this.db
            .prepare(
              `DELETE FROM boots WHERE (heartbeat_at = 0 OR heartbeat_at < ?) AND boot_id NOT IN (
                 SELECT boot_id FROM reservations
                 WHERE boot_id IS NOT NULL AND state IN ('reserved', 'dispatched'))`,
            )
            .run(now - staleMs);
          return { released, uncertain };
        })
        .immediate(),
    );
  }

  /**
   * Compact everything older than `cutoff` (Task 57, owner decision: keep
   * totals and the audit trail, bound the growth):
   * - spend_log rows are rolled up into one row per hourly window, so every
   *   day's and hour's total is unchanged;
   * - closed reservations (reconciled, released) are deleted;
   * - uncertain ones are written off: an audit row records the liability,
   *   then the reservation is deleted.
   * Open reservations (reserved, dispatched) are never touched.
   */
  compact(
    cutoff: number,
    now: number,
  ): { spendRows: number; reservations: number; writtenOff: number } {
    return guarded(() =>
      this.db
        .transaction(() => {
          // Only hours with more than one row, or with a row not yet
          // compacted, are rewritten, so a repeat run changes nothing.
          const groups = this.db
            .prepare(
              `SELECT daily_window, hourly_window, SUM(amount) AS total,
                      MAX(timestamp) AS ts, COUNT(*) AS n
               FROM spend_log WHERE timestamp < ?
               GROUP BY daily_window, hourly_window
               HAVING n > 1 OR SUM(model <> ?) > 0`,
            )
            .all(cutoff, COMPACTED_MODEL) as Array<{
            daily_window: string;
            hourly_window: string;
            total: number;
            ts: number;
            n: number;
          }>;
          let spendRows = 0;
          const del = this.db.prepare(
            `DELETE FROM spend_log WHERE timestamp < ? AND daily_window = ? AND hourly_window = ?`,
          );
          const ins = this.db.prepare(
            `INSERT INTO spend_log (amount, model, daily_window, hourly_window, timestamp)
             VALUES (?, ?, ?, ?, ?)`,
          );
          for (const g of groups) {
            spendRows += del.run(
              cutoff,
              g.daily_window,
              g.hourly_window,
            ).changes;
            ins.run(
              g.total,
              COMPACTED_MODEL,
              g.daily_window,
              g.hourly_window,
              g.ts,
            );
          }
          const stale = this.db
            .prepare(
              `SELECT id, liability_usd FROM reservations
               WHERE state = 'uncertain' AND updated_at < ?`,
            )
            .all(cutoff) as Array<{ id: string; liability_usd: number }>;
          const audit = this.db.prepare(
            `INSERT INTO ledger_adjustments
               (reservation_id, kind, amount_usd, reason, actor, timestamp)
             VALUES (?, 'retention_write_off', ?, ?, 'aipp-retention', ?)`,
          );
          for (const r of stale) {
            audit.run(
              r.id,
              r.liability_usd,
              'uncertain reservation past the retention window',
              now,
            );
          }
          const reservations = this.db
            .prepare(
              `DELETE FROM reservations
               WHERE state IN ('reconciled', 'released', 'uncertain')
                 AND updated_at < ?`,
            )
            .run(cutoff).changes;
          // Counters are kept per day; old days go with the detail.
          this.db
            .prepare(`DELETE FROM counters WHERE daily_window < ?`)
            .run(new Date(cutoff).toISOString().slice(0, 10));
          return { spendRows, reservations, writtenOff: stale.length };
        })
        .immediate(),
    );
  }

  totals(dailyKey: string, hourlyKey: string): WindowTotals {
    return guarded(() => this.readTotals(dailyKey, hourlyKey));
  }

  /**
   * A number that changes whenever another connection commits to the
   * database (SQLite `PRAGMA data_version`). The manager compares it to
   * learn that another process booked spend (Task 102); this connection's
   * own writes do not change it.
   */
  dataVersion(): number {
    return guarded(
      () => this.db.pragma('data_version', { simple: true }) as number,
    );
  }

  /**
   * Add to a per-day event counter (Task 102). Counters live in the ledger
   * so that they survive a restart and add up across processes.
   */
  bumpCounter(name: string, dailyKey: string, by = 1): void {
    guarded(() =>
      this.db
        .prepare(
          `INSERT INTO counters (name, daily_window, value) VALUES (?, ?, ?)
           ON CONFLICT (name, daily_window) DO UPDATE SET value = value + excluded.value`,
        )
        .run(name, dailyKey, by),
    );
  }

  /** The sum of a counter over the UTC month of `dailyKey`. */
  counterForMonth(name: string, dailyKey: string): number {
    const month = dailyKey.slice(0, 7);
    return guarded(
      () =>
        (
          this.db
            .prepare(
              `SELECT COALESCE(SUM(value), 0) AS t FROM counters
               WHERE name = ? AND daily_window BETWEEN ? AND ?`,
            )
            .get(name, `${month}-01`, `${month}-31`) as { t: number }
        ).t,
    );
  }

  private readTotals(dailyKey: string, hourlyKey: string): WindowTotals {
    const committed = (column: string, key: string): number =>
      (
        this.db
          .prepare(
            `SELECT COALESCE(SUM(amount), 0) AS t FROM spend_log WHERE ${column} = ?`,
          )
          .get(key) as { t: number }
      ).t;
    const liability = (column: string, key: string): number =>
      (
        this.db
          .prepare(
            `SELECT COALESCE(SUM(liability_usd), 0) AS t FROM reservations
             WHERE ${column} = ? AND state IN (${OPEN_SQL})`,
          )
          .get(key) as { t: number }
      ).t;
    // The month is the daily keys (YYYY-MM-DD) of the daily window's month.
    // Compaction keeps daily_window on its rolled-up rows, so a month's total
    // survives it (Task 75.1); no column of its own is needed.
    const month = dailyKey.slice(0, 7);
    const from = `${month}-01`;
    const to = `${month}-31`;
    const monthlyCommitted = (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) AS t FROM spend_log
           WHERE daily_window BETWEEN ? AND ?`,
        )
        .get(from, to) as { t: number }
    ).t;
    const monthlyLiability = (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(liability_usd), 0) AS t FROM reservations
           WHERE daily_window BETWEEN ? AND ? AND state IN (${OPEN_SQL})`,
        )
        .get(from, to) as { t: number }
    ).t;
    return {
      dailyCommitted: committed('daily_window', dailyKey),
      dailyLiability: liability('daily_window', dailyKey),
      hourlyCommitted: committed('hourly_window', hourlyKey),
      hourlyLiability: liability('hourly_window', hourlyKey),
      monthlyCommitted,
      monthlyLiability,
    };
  }

  private get(id: string): ReservationRow | undefined {
    return this.db
      .prepare('SELECT * FROM reservations WHERE id = ?')
      .get(id) as ReservationRow | undefined;
  }

  async admit(
    request: AdmissionRequest,
    policy: AdmissionPolicy,
  ): Promise<AdmissionResult> {
    return guarded(() =>
      this.db
        .transaction((): AdmissionResult => {
          const existing = this.get(request.id);
          if (existing) {
            return {
              admitted: existing.state !== 'released',
              breach: 'none',
              action: 'allow',
              duplicate: true,
              totals: this.readTotals(policy.dailyKey, policy.hourlyKey),
            };
          }
          const before = this.readTotals(policy.dailyKey, policy.hourlyKey);
          const breach = decideBreach(request.liabilityUsd, before, policy);
          if (breach !== 'none' && policy.onBreach === 'block') {
            return {
              admitted: false,
              breach,
              action: 'block',
              duplicate: false,
              totals: before,
            };
          }
          this.db
            .prepare(
              `INSERT INTO reservations (id, logical_request_id, provider, model,
                 state, liability_usd, actual_usd, daily_window, hourly_window,
                 created_at, updated_at, boot_id)
               VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
            )
            .run(
              request.id,
              request.logicalRequestId,
              request.provider,
              request.model,
              request.dispatchNow ? 'dispatched' : 'reserved',
              Math.max(0, request.liabilityUsd),
              policy.dailyKey,
              policy.hourlyKey,
              request.now,
              request.now,
              this.bootId,
            );
          return {
            admitted: true,
            breach,
            action: breach === 'none' ? 'allow' : policy.onBreach,
            duplicate: false,
            totals: this.readTotals(policy.dailyKey, policy.hourlyKey),
          };
        })
        .immediate(),
    );
  }

  private transition(
    id: string,
    from: readonly ReservationState[],
    to: ReservationState,
    now: number,
  ): void {
    guarded(() =>
      this.db
        .prepare(
          `UPDATE reservations SET state = ?, updated_at = ?
           WHERE id = ? AND state IN (${from.map(() => '?').join(', ')})`,
        )
        .run(to, now, id, ...from),
    );
  }

  async markDispatched(id: string, now: number): Promise<void> {
    this.transition(id, ['reserved'], 'dispatched', now);
  }

  /**
   * Release a reservation that was never sent. A `dispatched` row is accepted
   * too: with `dispatchNow` the intent is committed at admission, and only the
   * caller knows the send did not happen.
   */
  async release(id: string, now: number): Promise<void> {
    this.transition(id, ['reserved', 'dispatched'], 'released', now);
  }

  async reconcile(
    id: string,
    settlement: { actualUsd: number | undefined; usageKnown: boolean },
    now: number,
  ): Promise<ReconcileOutcome> {
    return guarded(() =>
      this.db
        .transaction((): ReconcileOutcome => {
          const row = this.get(id);
          if (!row || row.state === 'reconciled' || row.state === 'released') {
            return row ? 'reconciled' : 'no-reservation';
          }
          if (!settlement.usageKnown) {
            // Unknown usage keeps its liability (never $0).
            this.db
              .prepare(
                `UPDATE reservations SET state = 'uncertain', updated_at = ? WHERE id = ?`,
              )
              .run(now, id);
            return 'uncertain';
          }
          const actual = settlement.actualUsd;
          if (actual !== undefined && actual !== 0) {
            this.insertSpend(
              actual,
              row.model,
              row.daily_window,
              row.hourly_window,
              now,
            );
          }
          this.db
            .prepare(
              `UPDATE reservations SET state = 'reconciled', actual_usd = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(actual ?? null, now, id);
          return 'reconciled';
        })
        .immediate(),
    );
  }

  private insertSpend(
    amount: number,
    model: string,
    dailyKey: string,
    hourlyKey: string,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO spend_log (amount, model, daily_window, hourly_window, timestamp)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(amount, model, dailyKey, hourlyKey, now);
  }

  async recordSpend(
    amountUsd: number,
    model: string,
    windows: { dailyKey: string; hourlyKey: string },
    now: number,
  ): Promise<void> {
    guarded(() =>
      this.insertSpend(
        amountUsd,
        model,
        windows.dailyKey,
        windows.hourlyKey,
        now,
      ),
    );
  }

  async manualRelease(
    id: string,
    audit: { reason: string; actor: string; actualUsd?: number },
    now: number,
  ): Promise<Reservation> {
    return guarded(() =>
      this.db
        .transaction((): Reservation => {
          const row = this.get(id);
          if (!row) {
            throw new Error(`no reservation ${id}`);
          }
          if (row.state !== 'uncertain') {
            throw new Error(
              `reservation ${id} is ${row.state}; only an uncertain reservation can be released`,
            );
          }
          if (!audit.reason.trim()) {
            throw new Error('a manual release needs a reason');
          }
          if (audit.actualUsd !== undefined && audit.actualUsd !== 0) {
            this.insertSpend(
              audit.actualUsd,
              row.model,
              row.daily_window,
              row.hourly_window,
              now,
            );
          }
          this.db
            .prepare(
              `UPDATE reservations SET state = 'released', actual_usd = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(audit.actualUsd ?? null, now, id);
          this.db
            .prepare(
              `INSERT INTO ledger_adjustments
                 (reservation_id, kind, amount_usd, reason, actor, timestamp)
               VALUES (?, 'manual-release', ?, ?, ?, ?)`,
            )
            .run(
              id,
              (audit.actualUsd ?? 0) - row.liability_usd,
              audit.reason,
              audit.actor,
              now,
            );
          return toReservation(this.get(id) as ReservationRow);
        })
        .immediate(),
    );
  }

  async recoverInterrupted(
    now: number,
  ): Promise<{ released: number; uncertain: number }> {
    return this.recoverInterruptedSync(now);
  }

  /** {@link recoverInterrupted} for the synchronous startup path. */
  recoverInterruptedSync(now: number): { released: number; uncertain: number } {
    return guarded(() =>
      this.db
        .transaction(() => {
          const released = this.db
            .prepare(
              `UPDATE reservations SET state = 'released', updated_at = ? WHERE state = 'reserved'`,
            )
            .run(now).changes;
          const uncertain = this.db
            .prepare(
              `UPDATE reservations SET state = 'uncertain', updated_at = ? WHERE state = 'dispatched'`,
            )
            .run(now).changes;
          return { released, uncertain };
        })
        .immediate(),
    );
  }

  /**
   * API spend per provider since a time (Task 81): reconciled actual cost,
   * and the liability of calls whose cost is unknown (`uncertain`), apart. A
   * call released by hand counts at the cost that was given for it. Calls of
   * known usage without a price are counted, as nothing can be summed.
   * Rows older than `budget.retentionDays` are compacted away, so a
   * window reaching further back undercounts.
   */
  spendByProvider(
    sinceMs: number,
  ): Record<
    string,
    { spentUsd: number; uncertainUsd: number; unpricedCalls: number }
  > {
    const rows = this.db
      .prepare(
        `SELECT provider,
                SUM(CASE WHEN state = 'uncertain' THEN 0 ELSE COALESCE(actual_usd, 0) END) AS spent,
                SUM(CASE WHEN state = 'uncertain' THEN liability_usd ELSE 0 END) AS uncertain,
                SUM(CASE WHEN state = 'reconciled' AND actual_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
         FROM reservations
         WHERE created_at >= ? AND state IN ('reconciled', 'uncertain', 'released')
         GROUP BY provider`,
      )
      .all(sinceMs) as Array<{
      provider: string;
      spent: number | null;
      uncertain: number | null;
      unpriced: number | null;
    }>;
    const out: ReturnType<SqliteLedgerStore['spendByProvider']> = {};
    for (const r of rows) {
      out[r.provider] = {
        spentUsd: r.spent ?? 0,
        uncertainUsd: r.uncertain ?? 0,
        unpricedCalls: r.unpriced ?? 0,
      };
    }
    return out;
  }

  /** When the oldest call still on record was made; undefined without any. */
  oldestCall(): number | undefined {
    const row = this.db
      .prepare('SELECT MIN(created_at) AS at FROM reservations')
      .get() as { at: number | null } | undefined;
    return row?.at ?? undefined;
  }

  async listOpen(): Promise<Reservation[]> {
    return guarded(() =>
      (
        this.db
          .prepare(
            `SELECT * FROM reservations WHERE state IN (${OPEN_SQL}) ORDER BY created_at`,
          )
          .all() as ReservationRow[]
      ).map(toReservation),
    );
  }

  /** Audit rows (newest first), for the CLI and tests. */
  adjustments(): Array<{
    reservationId: string | null;
    kind: string;
    amountUsd: number;
    reason: string;
    actor: string;
    timestamp: number;
  }> {
    return (
      this.db
        .prepare('SELECT * FROM ledger_adjustments ORDER BY id DESC')
        .all() as Array<{
        reservation_id: string | null;
        kind: string;
        amount_usd: number;
        reason: string;
        actor: string;
        timestamp: number;
      }>
    ).map((r) => ({
      reservationId: r.reservation_id,
      kind: r.kind,
      amountUsd: r.amount_usd,
      reason: r.reason,
      actor: r.actor,
      timestamp: r.timestamp,
    }));
  }
}

/** Which ceiling (if any) admitting `liability` on top of `totals` breaches. */
/**
 * Whether spend has reached a window ceiling. A ceiling of 0 (or less) means
 * no ceiling (Task 60.1), as the percent reporting already read it.
 */
export function ceilingReached(used: number, ceiling: number): boolean {
  return ceiling > 0 && used >= ceiling;
}

/** Whether one hop's liability is over the per-request ceiling (0 = none). */
export function overPerRequest(liability: number, ceiling: number): boolean {
  return ceiling > 0 && liability > ceiling;
}

export function decideBreach(
  liability: number,
  totals: WindowTotals,
  policy: Pick<
    AdmissionPolicy,
    'dailyUsd' | 'hourlyUsd' | 'perRequestUsd' | 'monthlyUsd'
  >,
): LedgerBreach {
  if (overPerRequest(liability, policy.perRequestUsd)) {
    return 'per-request';
  }
  // Soft limit: admit while the window, open liability included, is still
  // under the ceiling; at most one admission crosses it.
  if (
    ceilingReached(
      totals.hourlyCommitted + totals.hourlyLiability,
      policy.hourlyUsd,
    )
  ) {
    return 'hourly';
  }
  if (
    ceilingReached(
      totals.dailyCommitted + totals.dailyLiability,
      policy.dailyUsd,
    )
  ) {
    return 'daily';
  }
  if (
    ceilingReached(
      totals.monthlyCommitted + totals.monthlyLiability,
      policy.monthlyUsd ?? 0,
    )
  ) {
    return 'monthly';
  }
  return 'none';
}
