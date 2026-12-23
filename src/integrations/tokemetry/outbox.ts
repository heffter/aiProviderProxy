/**
 * Tokemetry durable outbox (epic AIPP-5, subtask 5.1; FR-TOK-001.., NFR-REL-001..005).
 *
 * A SQLite outbox with commit-before-export semantics: a canonical usage event
 * is durably committed here (synchronously) before any network export is
 * attempted, so a crash or forced kill after commit never loses an event -- on
 * restart, pending rows are simply re-claimed. Rows move pending -> exported on
 * a successful ingest, or pending -> dead (DLQ) when they are poison or have
 * failed for longer than the configured age.
 *
 * Task 103 added what a long-running outbox needs:
 * - a claim lease, so two processes sharing the file do not send the same row;
 * - `redrive`, which puts dead rows back in the queue;
 * - retention: exported rows are purged after a while, dead rows after a
 *   longer one. Nothing pending is ever deleted. The logical request ids of
 *   purged exported rows are kept (`exported_requests`), because the backfill
 *   relies on them to never send a request twice.
 *
 * There is deliberately no UNIQUE constraint on `event_id`: the attempt
 * record and the request record of one call carry the same event id, and a
 * snapshot and its final share it too. The server upserts by event id, so a
 * duplicate row costs one redundant send, while a wrongly unique index would
 * drop real events. `event_id` has a plain index for lookups.
 *
 * The store is content-free: it persists only the canonical event (which itself
 * carries no prompt/response content by construction, AIPP-3).
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type Database from 'better-sqlite3';
import {
  addColumnIfMissing,
  applySqlitePragmas,
  migrate,
  openDb,
  type Migration,
  pingDb,
} from '../../ops/sqlite.js';
import { redactString } from '../../config/redact.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';

/** Row states. */
export type OutboxState = 'pending' | 'exported' | 'dead';

/** A persisted outbox row. */
export interface OutboxRecord {
  id: number;
  event_id: string;
  finality: string;
  sequence: number;
  payload: string;
  state: OutboxState;
  attempts: number;
  next_attempt_at: number;
  created_at: number;
  last_error: string | null;
  /** Owner of the current claim, or null. */
  claimed_by: string | null;
  /** The claim holds until this time (epoch ms); 0 when unclaimed. */
  claimed_until: number;
  /**
   * When the row's retry age started, if not at `created_at`: set by a
   * redrive, so a revived row gets the full retry time again.
   */
  retry_from: number | null;
  exported_at: number | null;
  dead_at: number | null;
}

export interface OutboxCounts {
  pending: number;
  /** Exported in total, including rows purged since. */
  exported: number;
  dead: number;
  /** Dead rows deleted by retention: events that were never delivered. */
  expired: number;
  /** Events not accepted because the outbox was at its size limit (Task 127). */
  refused: number;
}

/** Dead rows grouped by their last error, for the redrive dry run. */
export interface DeadSummary {
  error: string;
  count: number;
}

/**
 * How long a claim holds by default: longer than one export request can
 * take, short enough that the rows of a process that died mid-flush are
 * retried soon.
 */
export const DEFAULT_CLAIM_LEASE_MS = 2 * 60 * 1000;

export interface OutboxOptions {
  /** File path for the outbox DB (ignored when `database` is given). */
  path?: string;
  /** Inject an open database (e.g. `new Database(':memory:')`) for tests. */
  database?: Database.Database;
  /** Name of this process in claims; random by default. */
  owner?: string;
  /**
   * The size the outbox may grow to, in bytes of database pages in use
   * (Task 127). At the limit, exported rows are removed early; if that
   * does not make room, a new event is refused and counted. Pending and
   * dead rows are never removed to make room. Unlimited when not given.
   */
  maxBytes?: number;
  /**
   * Called when the outbox starts refusing events, once per time it
   * becomes full, with the bytes in use.
   */
  onFull?: (usedBytes: number) => void;
}

/** The outbox is at its size limit and did not accept an event (Task 127). */
export class OutboxFullError extends Error {
  constructor(usedBytes: number, maxBytes: number) {
    super(
      `tokemetry outbox is full: ${usedBytes} bytes in use, limit ${maxBytes}`,
    );
    this.name = 'OutboxFullError';
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS outbox_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL,
  finality TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events (state, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS idx_outbox_event_id
  ON outbox_events (event_id);
CREATE TABLE IF NOT EXISTS exported_requests (
  logical_request_id TEXT PRIMARY KEY,
  exported_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox_meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);`;

/** Columns added after the first release, with their definitions. */
const ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['claimed_by', 'TEXT'],
  ['claimed_until', 'INTEGER NOT NULL DEFAULT 0'],
  ['retry_from', 'INTEGER'],
  ['exported_at', 'INTEGER'],
  ['dead_at', 'INTEGER'],
];

/** The outbox schema, step by step (Task 114). */
const MIGRATIONS: readonly Migration[] = [
  { name: 'outbox tables', up: (db) => db.exec(SCHEMA) },
  {
    // An outbox file from before Task 103 does not have these.
    name: 'claim, retry and retention columns',
    up: (db) => {
      for (const [name, definition] of ADDED_COLUMNS) {
        addColumnIfMissing(db, 'outbox_events', name, definition);
      }
    },
  },
];

const META_EXPORTED_PURGED = 'exported_purged';
const META_DEAD_EXPIRED = 'dead_expired';
const META_REFUSED_FULL = 'refused_full';

export class TokemetryOutbox {
  private readonly db: Database.Database;
  private readonly owner: string;
  private readonly maxBytes: number | undefined;
  private readonly onFull: ((usedBytes: number) => void) | undefined;
  /** Whether the last event was refused; `onFull` fires on the change. */
  private full = false;

  constructor(options: OutboxOptions = {}) {
    this.owner = options.owner ?? randomUUID();
    this.maxBytes = options.maxBytes;
    this.onFull = options.onFull;
    if (options.database) {
      this.db = applySqlitePragmas(options.database);
    } else {
      const path = options.path ?? ':memory:';
      if (path !== ':memory:') {
        mkdirSync(dirname(path), { recursive: true });
      }
      this.db = openDb(path);
    }
    migrate(this.db, 'tokemetry outbox', MIGRATIONS);
  }

  private meta(key: string): number {
    const row = this.db
      .prepare(`SELECT value FROM outbox_meta WHERE key = ?`)
      .get(key) as { value: number } | undefined;
    return row?.value ?? 0;
  }

  private addMeta(key: string, by: number): void {
    this.db
      .prepare(
        `INSERT INTO outbox_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = value + excluded.value`,
      )
      .run(key, by);
  }

  /**
   * Bytes of database pages in use. Pages freed by a delete are not
   * counted: the file does not shrink, but they are reused before it grows.
   */
  usedBytes(): number {
    const row = this.db
      .prepare(
        `SELECT (c.page_count - f.freelist_count) * s.page_size AS bytes
           FROM pragma_page_count() AS c,
                pragma_freelist_count() AS f,
                pragma_page_size() AS s`,
      )
      .get() as { bytes: number };
    return row.bytes;
  }

  /**
   * Refuse the event when the outbox is at its limit (Task 127). Exported
   * rows are finished, so they go first, whatever their age; the ids
   * that keep a backfill from sending them twice are kept.
   */
  private requireRoom(now: number): void {
    const max = this.maxBytes;
    if (max === undefined) {
      return;
    }
    let used = this.usedBytes();
    if (used >= max && this.purgeExported(now + 1) > 0) {
      used = this.usedBytes();
    }
    if (used < max) {
      this.full = false;
      return;
    }
    this.addMeta(META_REFUSED_FULL, 1);
    if (!this.full) {
      this.full = true;
      this.onFull?.(used);
    }
    throw new OutboxFullError(used, max);
  }

  /**
   * Durably commit an event to the outbox (commit-before-export). Returns the
   * row id. Synchronous: with the default storage.sqlite.synchronous=full the
   * commit is on stable storage before the call returns; with the opt-in
   * `normal` it survives a process kill but may be lost on power failure
   * (see src/ops/sqlite.ts).
   *
   * @throws OutboxFullError when the outbox is at `maxBytes`; the event
   *   is counted as refused and not stored.
   */
  enqueue(event: CanonicalUsageEvent, now: number = Date.now()): number {
    this.requireRoom(now);
    const info = this.db
      .prepare(
        `INSERT INTO outbox_events (event_id, finality, sequence, payload, state, created_at, next_attempt_at)
         VALUES (@event_id, @finality, @sequence, @payload, 'pending', @now, 0)`,
      )
      .run({
        event_id: event.eventId,
        finality: event.finality,
        sequence: event.sequence,
        payload: JSON.stringify(event),
        now,
      });
    return Number(info.lastInsertRowid);
  }

  /**
   * Claim up to `limit` pending rows whose backoff has elapsed (FIFO by id).
   *
   * The rows are leased to this process for `leaseMs`: until the lease ends
   * or the rows are marked, no other process sharing the file claims them.
   * Selecting and leasing are one write transaction, so two processes can
   * never claim the same row. A process that dies mid-flush simply lets its
   * lease run out.
   */
  claimBatch(
    limit: number,
    now: number = Date.now(),
    leaseMs: number = DEFAULT_CLAIM_LEASE_MS,
  ): OutboxRecord[] {
    const select = this.db.prepare(
      `SELECT * FROM outbox_events
       WHERE state = 'pending' AND next_attempt_at <= @now
         AND claimed_until <= @now
       ORDER BY id ASC LIMIT @limit`,
    );
    const lease = this.db.prepare(
      `UPDATE outbox_events SET claimed_by = @owner, claimed_until = @until
       WHERE id = @id`,
    );
    const until = now + leaseMs;
    return this.db
      .transaction((): OutboxRecord[] => {
        const rows = select.all({ now, limit }) as OutboxRecord[];
        for (const row of rows) {
          lease.run({ id: row.id, owner: this.owner, until });
          row.claimed_by = this.owner;
          row.claimed_until = until;
        }
        return rows;
      })
      .immediate();
  }

  /** Mark rows exported (successful ingest). */
  markExported(ids: number[], now: number = Date.now()): void {
    if (ids.length === 0) {
      return;
    }
    const stmt = this.db.prepare(
      `UPDATE outbox_events
       SET state = 'exported', last_error = NULL, exported_at = @now,
           claimed_by = NULL, claimed_until = 0
       WHERE id = @id`,
    );
    const tx = this.db.transaction((rows: number[]) => {
      for (const id of rows) {
        stmt.run({ id, now });
      }
    });
    tx(ids);
  }

  /** Record a failed attempt and schedule a retry. */
  markFailed(ids: number[], nextAttemptAt: number, error: string): void {
    if (ids.length === 0) {
      return;
    }
    // The error may echo an upstream response body; redact any credential shape
    // before it lands in the persistent DLQ record (AIPP-12, 12.1; FR-AUTH-004).
    const redacted = redactString(error);
    const stmt = this.db.prepare(
      `UPDATE outbox_events
       SET attempts = attempts + 1, next_attempt_at = @next, last_error = @error,
           claimed_by = NULL, claimed_until = 0
       WHERE id = @id`,
    );
    const tx = this.db.transaction((rows: number[]) => {
      for (const id of rows) {
        stmt.run({ id, next: nextAttemptAt, error: redacted });
      }
    });
    tx(ids);
  }

  /** Move rows to the dead-letter state (too old to retry, or poison). */
  markDead(ids: number[], error: string, now: number = Date.now()): void {
    if (ids.length === 0) {
      return;
    }
    const redacted = redactString(error);
    const stmt = this.db.prepare(
      `UPDATE outbox_events
       SET state = 'dead', last_error = @error, dead_at = @now,
           claimed_by = NULL, claimed_until = 0
       WHERE id = @id`,
    );
    const tx = this.db.transaction((rows: number[]) => {
      for (const id of rows) {
        stmt.run({ id, error: redacted, now });
      }
    });
    tx(ids);
  }

  /**
   * Row counts by state. `exported` is the running total: rows purged by
   * retention still count. `expired` counts dead rows retention deleted.
   */
  counts(): OutboxCounts {
    const rows = this.db
      .prepare(`SELECT state, COUNT(*) AS n FROM outbox_events GROUP BY state`)
      .all() as Array<{ state: OutboxState; n: number }>;
    const counts: OutboxCounts = {
      pending: 0,
      exported: this.meta(META_EXPORTED_PURGED),
      dead: 0,
      expired: this.meta(META_DEAD_EXPIRED),
      refused: this.meta(META_REFUSED_FULL),
    };
    for (const row of rows) {
      counts[row.state] += row.n;
    }
    return counts;
  }

  /** When the oldest pending row was queued (epoch ms), or undefined. */
  oldestPendingAt(): number | undefined {
    const row = this.db
      .prepare(
        `SELECT MIN(created_at) AS t FROM outbox_events WHERE state = 'pending'`,
      )
      .get() as { t: number | null };
    return row.t ?? undefined;
  }

  /**
   * Delete exported rows that were exported before `beforeMs` (retention).
   * Their logical request ids are kept, so a later backfill still knows the
   * requests were delivered. Returns rows removed.
   */
  purgeExported(beforeMs: number): number {
    const where = `state = 'exported' AND COALESCE(exported_at, created_at) < @before`;
    return this.db
      .transaction((): number => {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO exported_requests (logical_request_id, exported_at)
             SELECT json_extract(payload, '$.logicalRequestId'),
                    MAX(COALESCE(exported_at, created_at))
               FROM outbox_events
              WHERE ${where}
                AND json_extract(payload, '$.logicalRequestId') IS NOT NULL
              GROUP BY 1`,
          )
          .run({ before: beforeMs });
        const removed = this.db
          .prepare(`DELETE FROM outbox_events WHERE ${where}`)
          .run({ before: beforeMs }).changes;
        if (removed > 0) {
          this.addMeta(META_EXPORTED_PURGED, removed);
        }
        return removed;
      })
      .immediate();
  }

  /**
   * Delete dead rows that died before `beforeMs` (retention). These events
   * were never delivered, so the count is kept (`counts().expired`) and the
   * caller should say so. Their request ids are not recorded as exported: a
   * backfill can still rebuild them from the request history.
   */
  purgeDead(beforeMs: number): number {
    return this.db
      .transaction((): number => {
        const removed = this.db
          .prepare(
            `DELETE FROM outbox_events
             WHERE state = 'dead' AND COALESCE(dead_at, created_at) < ?`,
          )
          .run(beforeMs).changes;
        if (removed > 0) {
          this.addMeta(META_DEAD_EXPIRED, removed);
        }
        return removed;
      })
      .immediate();
  }

  /**
   * Apply a retention policy: purge exported rows older than `exportedMs`
   * and dead rows older than `deadMs`. An age of 0 keeps that kind forever.
   * Pending rows are never touched.
   */
  applyRetention(
    policy: { exportedMs: number; deadMs: number },
    now: number = Date.now(),
  ): { purged: number; expired: number } {
    return {
      purged:
        policy.exportedMs > 0 ? this.purgeExported(now - policy.exportedMs) : 0,
      expired: policy.deadMs > 0 ? this.purgeDead(now - policy.deadMs) : 0,
    };
  }

  /** Dead rows per last error, most frequent first. */
  deadSummary(): DeadSummary[] {
    return this.db
      .prepare(
        `SELECT COALESCE(last_error, '') AS error, COUNT(*) AS count
           FROM outbox_events WHERE state = 'dead'
          GROUP BY 1 ORDER BY count DESC, error ASC`,
      )
      .all() as DeadSummary[];
  }

  /**
   * Put every dead row back in the queue. The retry age starts again at
   * `now`, attempts at zero; the last error is kept until the next attempt
   * replaces it. Returns rows revived.
   */
  redrive(now: number = Date.now()): number {
    return this.db
      .prepare(
        `UPDATE outbox_events
         SET state = 'pending', attempts = 0, next_attempt_at = 0,
             retry_from = @now, dead_at = NULL,
             claimed_by = NULL, claimed_until = 0
         WHERE state = 'dead'`,
      )
      .run({ now }).changes;
  }

  /**
   * Logical request ids of every queued event, in any state, and of every
   * exported event purged since (Task 91): the backfill skips these so a
   * request exported live is never sent twice.
   */
  queuedLogicalIds(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT json_extract(payload, '$.logicalRequestId') AS id
           FROM outbox_events
          WHERE json_extract(payload, '$.logicalRequestId') IS NOT NULL
         UNION
         SELECT logical_request_id AS id FROM exported_requests`,
      )
      .all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  /** Read dead-lettered rows (for diagnostics/CLI). */
  deadLetters(): OutboxRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM outbox_events WHERE state = 'dead' ORDER BY id ASC`,
      )
      .all() as OutboxRecord[];
  }

  /** Throws unless the database answers a query (readiness, Task 115). */
  ping(): void {
    pingDb(this.db);
  }

  close(): void {
    this.db.close();
  }
}
