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

/**
 * Ask an open database a trivial question (Task 115). Throws when the
 * handle is closed or the file cannot be read; used by the readiness check.
 */
export function pingDb(db: Database.Database): void {
  db.prepare('SELECT 1').get();
}

/** One step that brings a database from version n to n+1. */
export interface Migration {
  /** What the step does, for an error message. */
  name: string;
  /** Apply the step. Runs inside the migration's transaction. */
  up: (db: Database.Database) => void;
}

/** What {@link migrate} found and did. */
export interface MigrationResult {
  /** The version the file had. */
  from: number;
  /** The version it has now. */
  to: number;
}

/** Times a migration waits again for another process that holds the lock. */
export const MIGRATION_LOCK_ATTEMPTS = 5;

function isBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
}

/**
 * Bring a database to the newest version of its owner's schema (Task 114).
 * The version is SQLite's `user_version`: the number of steps of
 * `migrations` that have been applied. One component owns each database
 * file, so one number per file is enough.
 *
 * Every store used to run `CREATE TABLE IF NOT EXISTS` and then look for
 * missing columns on every open, each in its own way. Two processes that
 * started together could both find a column missing and both add it; the
 * second failed with "duplicate column name". Here the pending steps run
 * in one `BEGIN IMMEDIATE` transaction, and the version is read again
 * inside it: the second process waits for the first, then finds nothing to
 * do. A step that fails rolls the whole upgrade back.
 *
 * A file from before this mechanism has version 0 whatever it holds, so
 * the steps that existed then are written to tolerate their own result
 * ({@link addColumnIfMissing}, `CREATE TABLE IF NOT EXISTS`). Steps added
 * later need not be.
 *
 * A file with a higher version than this build knows (it was opened by a
 * newer build) is left as it is.
 *
 * @param component The owner's name, for error messages.
 */
export function migrate(
  db: Database.Database,
  component: string,
  migrations: readonly Migration[],
): MigrationResult {
  const read = (): number =>
    db.pragma('user_version', { simple: true }) as number;
  const from = read();
  // The common case costs one read and takes no lock.
  if (from >= migrations.length) {
    return { from, to: from };
  }
  const upgrade = db.transaction((): number => {
    // Another process may have finished the upgrade while this one waited.
    const current = read();
    for (let i = current; i < migrations.length; i++) {
      const step = migrations[i];
      try {
        step.up(db);
      } catch (err) {
        throw new Error(
          `${component}: database migration ${i + 1} (${step.name}) failed: ${String(
            (err as Error)?.message ?? err,
          )}`,
          { cause: err },
        );
      }
    }
    if (current < migrations.length) {
      db.pragma(`user_version = ${migrations.length}`);
    }
    return Math.max(current, migrations.length);
  });
  for (let attempt = 1; ; attempt++) {
    try {
      return { from, to: upgrade.immediate() };
    } catch (err) {
      // busy_timeout has already waited once; another process is still
      // migrating a large file. Wait again, a bounded number of times.
      if (!isBusy(err) || attempt >= MIGRATION_LOCK_ATTEMPTS) {
        throw err;
      }
    }
  }
}

/**
 * Add a column unless the table already has it. For the steps that existed
 * before {@link migrate} did: a version-0 file may or may not have them.
 *
 * @returns Whether the column was added.
 */
export function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  definition: string,
): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (columns.some((c) => c.name === column)) {
    return false;
  }
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}
