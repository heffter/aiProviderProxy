/**
 * The single place where the gateway opens SQLite databases (Task 28; PRD v2.3
 * s10.2-10.3).
 *
 * better-sqlite3 is compiled with SQLITE_DEFAULT_WAL_SYNCHRONOUS=1: a database
 * already in WAL mode that is reopened without an explicit pragma runs at
 * synchronous=NORMAL, where a committed transaction can be lost on OS crash or
 * power loss. Every open therefore sets journal_mode, synchronous and
 * busy_timeout explicitly.
 *
 * Durability guarantee with the default (synchronous=FULL in WAL mode): a
 * transaction that has returned is on stable storage and survives process
 * kill, OS crash and power loss, provided the filesystem and device honour
 * fsync. With the opt-in NORMAL setting a committed transaction survives a
 * process kill but may roll back on OS crash or power loss.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

/** Operator-tunable SQLite settings (config `storage.sqlite`). */
export interface SqliteOptions {
  /** `full` (default, durable on power loss) or `normal` (opt-in trade-off). */
  synchronous: 'full' | 'normal';
  /**
   * How long a statement waits for a competing writer before SQLITE_BUSY. Kept
   * short because database calls run synchronously on the event loop.
   */
  busyTimeoutMs: number;
}

/** Documented defaults; overridden by `storage.sqlite` in config. */
export const DEFAULT_SQLITE_OPTIONS: Readonly<SqliteOptions> = Object.freeze({
  synchronous: 'full',
  busyTimeoutMs: 1000,
});

let processOptions: SqliteOptions = { ...DEFAULT_SQLITE_OPTIONS };

/**
 * Set the process-wide SQLite options. The runtime composition root calls this
 * from config before any subsystem opens a database.
 */
export function configureSqlite(options: Partial<SqliteOptions>): void {
  processOptions = { ...DEFAULT_SQLITE_OPTIONS, ...options };
}

/** The SQLite options currently in effect. */
export function sqliteOptions(): Readonly<SqliteOptions> {
  return processOptions;
}

/**
 * Apply the durability pragmas to an open database and return it. Used for
 * injected databases (tests) as well as for {@link openDb}. In-memory databases
 * report journal_mode `memory`; that is expected.
 */
export function applySqlitePragmas(
  db: Database.Database,
  options: SqliteOptions = processOptions,
): Database.Database {
  db.pragma('journal_mode = WAL');
  db.pragma(`synchronous = ${options.synchronous.toUpperCase()}`);
  db.pragma(`busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs))}`);
  return db;
}

/**
 * Open (creating the parent directory if needed) a SQLite database with the
 * gateway's durability pragmas applied.
 */
export function openDb(
  path: string,
  options: SqliteOptions = processOptions,
): Database.Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  return applySqlitePragmas(new Database(path), options);
}
