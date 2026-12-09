/**
 * SQLite durability helper (Task 28; PRD v2.3 s10.2-10.3).
 *
 * better-sqlite3 is compiled with SQLITE_DEFAULT_WAL_SYNCHRONOUS=1, so a WAL
 * database reopened without an explicit pragma runs at synchronous=NORMAL and
 * can lose recently committed rows on power loss. Every database the gateway
 * opens must therefore set its pragmas explicitly on every open.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  applySqlitePragmas,
  configureSqlite,
  DEFAULT_SQLITE_OPTIONS,
  openDb,
} from '../../src/ops/sqlite.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import { BudgetManager } from '../../src/ops/budget/budget.js';

/** synchronous pragma values: 1 = NORMAL, 2 = FULL. */
const FULL = 2;
const NORMAL = 1;

function tempFile(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'aipp-sqlite-')), name);
}

function pragma(db: Database.Database, name: string): unknown {
  return db.pragma(name, { simple: true });
}

afterEach(() => configureSqlite(DEFAULT_SQLITE_OPTIONS));

describe('openDb', () => {
  it('sets WAL, synchronous=FULL and the busy timeout on first open and on reopen', () => {
    const path = tempFile('a.db');
    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      expect(pragma(db, 'journal_mode')).toBe('wal');
      expect(pragma(db, 'synchronous')).toBe(FULL);
      expect(pragma(db, 'busy_timeout')).toBe(
        DEFAULT_SQLITE_OPTIONS.busyTimeoutMs,
      );
      db.exec('CREATE TABLE IF NOT EXISTS t (x INTEGER)');
      db.close();
    }
  });

  it('honours configured options (the operator opt-in to NORMAL)', () => {
    configureSqlite({ synchronous: 'normal', busyTimeoutMs: 250 });
    const db = openDb(tempFile('b.db'));
    expect(pragma(db, 'synchronous')).toBe(NORMAL);
    expect(pragma(db, 'busy_timeout')).toBe(250);
    db.close();
  });

  it('applies the same pragmas to an injected database', () => {
    const db = applySqlitePragmas(new Database(tempFile('c.db')));
    expect(pragma(db, 'synchronous')).toBe(FULL);
    db.close();
  });
});

describe('subsystems use the helper', () => {
  it('the Tokemetry outbox runs at synchronous=FULL after a reopen', () => {
    const path = tempFile('outbox.db');
    new TokemetryOutbox({ path }).close();
    const outbox = new TokemetryOutbox({ path });
    const db = (outbox as unknown as { db: Database.Database }).db;
    expect(pragma(db, 'synchronous')).toBe(FULL);
    outbox.close();
  });

  it('the budget ledger runs at synchronous=FULL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-budget-'));
    const budget = new BudgetManager(undefined, { dir });
    const db = (budget as unknown as { db: Database.Database }).db;
    expect(pragma(db, 'journal_mode')).toBe('wal');
    expect(pragma(db, 'synchronous')).toBe(FULL);
    budget.close();
  });

  it('no source file opens a database directly', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (
          full.endsWith('.ts') &&
          !full.replace(/\\/g, '/').endsWith('src/ops/sqlite.ts') &&
          /new Database\(/.test(
            readFileSync(full, 'utf8').replace(/^\s*(\/\/|\/?\*).*$/gm, ''),
          )
        ) {
          offenders.push(full);
        }
      }
    };
    walk(join(__dirname, '../../src'));
    expect(offenders).toEqual([]);
  });
});

describe('budget reset keeps history', () => {
  it('zeroes the daily and hourly totals without deleting spend rows', () => {
    const db = new Database(':memory:');
    const clock = { t: Date.parse('2026-07-26T10:15:00.000Z') };
    const budget = new BudgetManager(
      {
        enabled: true,
        dailyUsd: 10,
        hourlyUsd: 5,
        perRequestUsd: 2,
        onBreach: 'warn',
        downgradeTo: 'claude-sonnet-4-6',
        alertThresholds: [],
      },
      { database: db, now: () => clock.t },
    );
    budget.recordSpend(3, 'model-a');
    clock.t += 60 * 60 * 1000; // next hour, same day
    budget.recordSpend(2, 'model-b');
    const count = (): number =>
      (db.prepare('SELECT COUNT(*) AS n FROM spend_log').get() as { n: number })
        .n;
    const before = count();
    budget.reset();
    // History is preserved: reset appends adjustment rows instead of deleting.
    expect(count()).toBeGreaterThan(before);
    expect(budget.getStatus().dailySpend).toBe(0);
    expect(budget.getStatus().hourlySpend).toBe(0);
    // A later hour of the same day starts from zero too, not from a negative.
    clock.t += 60 * 60 * 1000;
    budget.recordSpend(1, 'model-c');
    expect(budget.getStatus().dailySpend).toBe(1);
    expect(budget.getStatus().hourlySpend).toBe(1);
    budget.close();
  });
});
