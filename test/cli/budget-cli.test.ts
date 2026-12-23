/**
 * `aipp budget status|release` (Task 36). Works on the local ledger file and
 * runs no startup recovery, so it is safe next to a running gateway.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliIO } from '../../src/cli/cli.js';
import { SqliteLedgerStore } from '../../src/ops/budget/ledger.js';
import { dailyWindow, hourlyWindow } from '../../src/ops/budget/index.js';
import { openDb } from '../../src/ops/sqlite.js';
import {
  SubscriptionWindowTracker,
  WINDOWS_FILE,
} from '../../src/ops/subscription/windows.js';

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

describe('aipp budget', () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-budgetcli-'));
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  /** An uncertain reservation in this hour's window, as a crash leaves it. */
  async function seedUncertain(id: string, liabilityUsd: number) {
    const db = openDb(join(dir, 'budget.db'));
    const ledger = new SqliteLedgerStore(db);
    const now = Date.now();
    await ledger.admit(
      {
        id,
        logicalRequestId: 'l',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        liabilityUsd,
        now,
      },
      {
        dailyUsd: 100,
        hourlyUsd: 100,
        perRequestUsd: 10,
        onBreach: 'block',
        dailyKey: dailyWindow(now),
        hourlyKey: hourlyWindow(now),
      },
    );
    await ledger.markDispatched(id, now);
    await ledger.reconcile(
      id,
      { actualUsd: undefined, usageKnown: false },
      now,
    );
    db.close();
  }

  it('labels status best-effort and lists open reservations', async () => {
    await seedUncertain('att-1', 0.25);
    const { io, out } = capture();
    expect(await runCli(['budget', 'status'], { io })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('best-effort, not a spend guarantee');
    expect(text).toContain('open liability $0.2500');
    expect(text).toMatch(
      /att-1\s+uncertain\s+\$0\.250000\s+anthropic\/claude-haiku-4-5/,
    );
  });

  it('releases an uncertain reservation with an audited reason', async () => {
    await seedUncertain('att-2', 0.25);
    const { io, out } = capture();
    const code = await runCli(
      [
        'budget',
        'release',
        'att-2',
        '--reason',
        'billed $0.01',
        '--actual',
        '0.01',
      ],
      { io },
    );
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('released att-2');

    const db = openDb(join(dir, 'budget.db'));
    const ledger = new SqliteLedgerStore(db);
    expect(await ledger.listOpen()).toHaveLength(0);
    const audit = ledger.adjustments()[0];
    expect(audit).toMatchObject({
      reservationId: 'att-2',
      reason: 'billed $0.01',
    });
    expect(audit.actor).toMatch(/^cli/);
    db.close();
  });

  it('reads status without creating the ledger (Task 54.13)', async () => {
    // Documented as read-only, but used to create budget.db and its schema.
    for (const args of [
      ['budget', 'status'],
      ['quota', 'status'],
    ]) {
      const { io, out } = capture();
      expect(await runCli(args, { io })).toBe(0);
      expect(out.join('\n')).toContain('Spend admission is best-effort');
    }
    expect(existsSync(join(dir, 'budget.db'))).toBe(false);
  });

  it('shows the subscription windows in quota status (Task 67)', async () => {
    const empty = capture();
    expect(await runCli(['quota', 'status'], { io: empty.io })).toBe(0);
    expect(empty.out.join('\n')).toContain(
      'Subscription windows: no reading yet',
    );

    const tracker = new SubscriptionWindowTracker({
      file: join(dir, WINDOWS_FILE),
      thresholds: [80, 95],
    });
    tracker.observe(
      {
        'anthropic-ratelimit-unified-7d-utilization': '0.91',
        'anthropic-ratelimit-unified-7d-reset': String(
          Math.floor(Date.now() / 1000) + 3 * 86_400,
        ),
        'anthropic-ratelimit-unified-status': 'allowed',
      },
      'abcdef0123456789',
    );
    await tracker.flush();
    const { io, out } = capture();
    // Informational: a high window does not change the exit code.
    expect(await runCli(['quota', 'status'], { io })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('account abcdef01  status allowed');
    // Task 116: 91% used with 3 of 7 days left is projected past 100%.
    expect(text).toMatch(
      /7d {4}91% {2}resets in (2d 23h|3d 0h) {2}runs out in about 16h \d+m at this pace {2}<-- high/,
    );
  });

  it('refuses a release without a reason or with a bad amount', async () => {
    for (const args of [
      ['budget', 'release', 'att-3'],
      ['budget', 'release', 'att-3', '--reason', 'x', '--actual', '-1'],
      // Task 54.9: an infinite amount would block every request for the day.
      ['budget', 'release', 'att-3', '--reason', 'x', '--actual', 'Infinity'],
      ['budget', 'bogus'],
    ]) {
      const { io, err } = capture();
      expect(await runCli(args, { io })).toBe(2);
      expect(err.join('\n')).toContain('usage: aipp budget');
    }
  });

  it('reports an error for an unknown reservation', async () => {
    const { io, err } = capture();
    const code = await runCli(['budget', 'release', 'nope', '--reason', 'x'], {
      io,
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('no reservation nope');
  });
});
