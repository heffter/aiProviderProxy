/**
 * Task 114: one migration mechanism for every SQLite store, keyed on
 * `user_version`, safe when two processes open a file together.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  addColumnIfMissing,
  migrate,
  openDb,
  type Migration,
} from '../../src/ops/sqlite.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import { SqliteLedgerStore } from '../../src/ops/budget/ledger.js';
import { SessionsSink } from '../../src/ops/trackers/sessions-sink.js';
import { TracesSink } from '../../src/ops/trackers/traces-sink.js';
import { AlertManager } from '../../src/ops/alerts/manager.js';
import { ResponseCache } from '../../src/ops/cache/cache.js';
import { MeshStore } from '../../src/ops/mesh/store.js';

const version = (db: Database.Database): number =>
  db.pragma('user_version', { simple: true }) as number;

const columns = (db: Database.Database, table: string): string[] =>
  (
    db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  ).map((c) => c.name);

const tempFile = (): string =>
  join(mkdtempSync(join(tmpdir(), 'aipp-migrate-')), 'store.db');

/** Steps that fail if they are run twice. */
const STEPS: readonly Migration[] = [
  { name: 'table', up: (db) => db.exec('CREATE TABLE t (id INTEGER)') },
  { name: 'column a', up: (db) => db.exec('ALTER TABLE t ADD COLUMN a TEXT') },
  { name: 'column b', up: (db) => db.exec('ALTER TABLE t ADD COLUMN b TEXT') },
];

describe('migrate', () => {
  it('runs every step once, in order, on a new database', () => {
    const db = new Database(':memory:');
    expect(migrate(db, 'test', STEPS)).toEqual({ from: 0, to: 3 });
    expect(columns(db, 't')).toEqual(['id', 'a', 'b']);
    expect(version(db)).toBe(3);
    // A second open does nothing: these steps would throw if they ran.
    expect(migrate(db, 'test', STEPS)).toEqual({ from: 3, to: 3 });
  });

  it('runs only the steps a database does not have yet', () => {
    const db = new Database(':memory:');
    migrate(db, 'test', STEPS.slice(0, 2));
    db.prepare('INSERT INTO t (id, a) VALUES (1, ?)').run('kept');
    expect(migrate(db, 'test', STEPS)).toEqual({ from: 2, to: 3 });
    expect(columns(db, 't')).toEqual(['id', 'a', 'b']);
    expect(db.prepare('SELECT a FROM t').get()).toEqual({ a: 'kept' });
  });

  it('rolls the whole upgrade back when a step fails, and names the step', () => {
    const db = new Database(':memory:');
    const broken: Migration[] = [
      ...STEPS.slice(0, 2),
      {
        name: 'broken step',
        up: (d) => d.exec('ALTER TABLE missing ADD COLUMN x TEXT'),
      },
    ];
    expect(() => migrate(db, 'the store', broken)).toThrow(
      /the store: database migration 3 \(broken step\) failed: .*missing/,
    );
    // Not even the first step's table is left behind.
    expect(version(db)).toBe(0);
    expect(columns(db, 't')).toEqual([]);
  });

  it('leaves a database from a newer build alone', () => {
    const db = new Database(':memory:');
    migrate(db, 'test', STEPS);
    expect(migrate(db, 'test', STEPS.slice(0, 1))).toEqual({ from: 3, to: 3 });
    expect(version(db)).toBe(3);
  });

  it('does not repeat a step another process applied while it waited', () => {
    const file = tempFile();
    const first = openDb(file);
    const second = openDb(file);
    // The second process reads version 0; before it takes the lock, the
    // first finishes the whole upgrade.
    const pragma = second.pragma.bind(second);
    let raced = false;
    second.pragma = ((source: string, options?: Database.PragmaOptions) => {
      const result = pragma(source, options) as unknown;
      if (!raced && source === 'user_version') {
        raced = true;
        migrate(first, 'test', STEPS);
      }
      return result;
    }) as typeof second.pragma;
    // Without the second read inside the transaction this throws
    // "duplicate column name".
    expect(migrate(second, 'test', STEPS)).toEqual({ from: 0, to: 3 });
    expect(raced).toBe(true);
    expect(columns(second, 't')).toEqual(['id', 'a', 'b']);
    first.close();
    second.close();
  });

  it('holds the write lock before it reads the version again', () => {
    const file = tempFile();
    const other = openDb(file, { synchronous: 'full', busyTimeoutMs: 5 });
    const db = openDb(file);
    const pragma = db.pragma.bind(db);
    let reads = 0;
    let lockedOut: boolean | undefined;
    db.pragma = ((source: string, options?: Database.PragmaOptions) => {
      const result = pragma(source, options) as unknown;
      if (source === 'user_version' && ++reads === 2) {
        // The read inside the transaction: nobody else may be able to
        // start an upgrade of their own now.
        try {
          other.exec('BEGIN IMMEDIATE');
          other.exec('ROLLBACK');
          lockedOut = false;
        } catch {
          lockedOut = true;
        }
      }
      return result;
    }) as typeof db.pragma;
    migrate(db, 'test', STEPS);
    expect(lockedOut).toBe(true);
    other.close();
    db.close();
  });

  it('takes no lock when there is nothing to do', () => {
    const file = tempFile();
    const db = openDb(file, { synchronous: 'full', busyTimeoutMs: 5 });
    migrate(db, 'test', STEPS);
    const holder = openDb(file);
    holder.exec('BEGIN IMMEDIATE');
    try {
      // Up to date, and opened by an older build: both return at once.
      expect(migrate(db, 'test', STEPS)).toEqual({ from: 3, to: 3 });
      expect(migrate(db, 'test', STEPS.slice(0, 1))).toEqual({
        from: 3,
        to: 3,
      });
    } finally {
      holder.exec('ROLLBACK');
    }
    holder.close();
    db.close();
  });

  it('gives up with the lock error when another process never lets go', () => {
    const file = tempFile();
    const holder = openDb(file);
    const waiter = openDb(file, { synchronous: 'full', busyTimeoutMs: 5 });
    holder.exec('BEGIN IMMEDIATE');
    try {
      expect(() => migrate(waiter, 'test', STEPS)).toThrow(
        /database is locked/,
      );
    } finally {
      holder.exec('ROLLBACK');
    }
    // Once the lock is free the same call succeeds.
    expect(migrate(waiter, 'test', STEPS)).toEqual({ from: 0, to: 3 });
    holder.close();
    waiter.close();
  });
});

describe('addColumnIfMissing', () => {
  it('adds a column once and keeps the rows', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (id INTEGER)');
    db.exec('INSERT INTO t VALUES (7)');
    expect(addColumnIfMissing(db, 't', 'n', 'INTEGER NOT NULL DEFAULT 3')).toBe(
      true,
    );
    expect(addColumnIfMissing(db, 't', 'n', 'INTEGER NOT NULL DEFAULT 3')).toBe(
      false,
    );
    expect(db.prepare('SELECT id, n FROM t').get()).toEqual({ id: 7, n: 3 });
  });
});

describe('every store uses the mechanism', () => {
  it('stamps the version of its schema on a new database', () => {
    const made: Array<[string, Database.Database, number]> = [];
    const fresh = (name: string, expected: number): Database.Database => {
      const db = new Database(':memory:');
      made.push([name, db, expected]);
      return db;
    };
    new TokemetryOutbox({ database: fresh('outbox', 2) });
    new SqliteLedgerStore(fresh('ledger', 2));
    new SessionsSink({ database: fresh('sessions', 2) });
    new TracesSink({ database: fresh('traces', 1) });
    new AlertManager(undefined, { database: fresh('alerts', 1) });
    new ResponseCache(undefined, { database: fresh('cache', 1) });
    new MeshStore({ database: fresh('mesh', 1) });
    for (const [name, db, expected] of made) {
      expect(version(db), name).toBe(expected);
    }
  });

  it('upgrades a ledger from before the version stamp', () => {
    // Rebuild what a ledger from before Task 57 looks like: version 0 and
    // a reservations table without boot_id.
    const modern = new Database(':memory:');
    new SqliteLedgerStore(modern);
    const create = (
      modern
        .prepare(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reservations'`,
        )
        .get() as { sql: string }
    ).sql;
    const old = new Database(':memory:');
    old.exec(create.replace(/,\s*boot_id TEXT\s*\)\s*$/, ')'));
    const had = columns(old, 'reservations');
    expect(had.length).toBeGreaterThan(3);
    expect(had).not.toContain('boot_id');
    expect(version(old)).toBe(0);

    new SqliteLedgerStore(old);
    expect(version(old)).toBe(2);
    expect(columns(old, 'reservations')).toEqual([...had, 'boot_id']);
    // Opening it again, as the gateway and a CLI command both do, is quiet.
    expect(() => new SqliteLedgerStore(old)).not.toThrow();
    expect(columns(old, 'reservations')).toEqual([...had, 'boot_id']);
  });

  it('two ledger opens on one file at the same moment both succeed', () => {
    const file = tempFile();
    const a = openDb(file);
    const b = openDb(file);
    const pragma = b.pragma.bind(b);
    let raced = false;
    b.pragma = ((source: string, options?: Database.PragmaOptions) => {
      const result = pragma(source, options) as unknown;
      if (!raced && source === 'user_version') {
        raced = true;
        new SqliteLedgerStore(a);
      }
      return result;
    }) as typeof b.pragma;
    expect(() => new SqliteLedgerStore(b)).not.toThrow();
    expect(raced).toBe(true);
    expect(columns(b, 'reservations')).toContain('boot_id');
    a.close();
    b.close();
  });
});
