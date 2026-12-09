/**
 * Spend admission overhead (Task 36; feeds the DF1 worker-thread trigger).
 *
 * Measures, on a file database with the default durability pragmas
 * (WAL, synchronous=FULL, so every commit pays a real fsync):
 *   - admission + dispatch intent latency per hop (p50/p95/p99);
 *   - event-loop lag (p99) while N hops are admitted in parallel.
 * Not part of the coverage gate (timing-sensitive); run explicitly:
 *
 *   npx vitest run test/perf/admission.test.ts --config vitest.gates.config.ts
 *
 * Results go in docs/architecture/performance-baseline.md.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { configureSqlite } from '../../src/ops/sqlite.js';
import {
  BudgetManager,
  type BudgetConfig,
} from '../../src/ops/budget/index.js';

// AIPP_PERF_SYNC=normal measures the opt-in storage.sqlite.synchronous
// trade-off (a committed admission may roll back on power loss).
if (process.env.AIPP_PERF_SYNC === 'normal') {
  configureSqlite({ synchronous: 'normal' });
}
afterAll(() => configureSqlite({}));

const dir = mkdtempSync(join(tmpdir(), 'aipp-perf-admission-'));
const managers: BudgetManager[] = [];
afterAll(() => {
  for (const m of managers) m.close();
  rmSync(dir, { recursive: true, force: true });
});

const CONFIG: BudgetConfig = {
  enabled: true,
  dailyUsd: 1e9,
  hourlyUsd: 1e9,
  perRequestUsd: 1e9,
  onBreach: 'block',
  downgradeTo: 'x',
  alertThresholds: [],
};

function pct(samples: number[], p: number): number {
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

function manager(name: string): BudgetManager {
  const m = new BudgetManager(CONFIG, { dir: join(dir, name) });
  managers.push(m);
  return m;
}

/** One hop as the gateway admits it: admission and intent in one commit. */
async function admitOne(m: BudgetManager, id: string): Promise<void> {
  await m.admit({
    attemptId: id,
    logicalRequestId: id,
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    liabilityUsd: 0.01,
    dispatchNow: true,
  });
}

describe('spend admission overhead', () => {
  it('measures per-hop admission latency', async () => {
    const m = manager('latency');
    for (let i = 0; i < 50; i++) await admitOne(m, `warm-${i}`);
    const samples: number[] = [];
    for (let i = 0; i < 500; i++) {
      const t0 = performance.now();
      await admitOne(m, `lat-${i}`);
      samples.push(performance.now() - t0);
    }
    const p50 = pct(samples, 50);
    const p95 = pct(samples, 95);
    const p99 = pct(samples, 99);
    console.log(
      `[perf] (${process.env.AIPP_PERF_SYNC ?? 'full'}) admission (with intent) p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms p99=${p99.toFixed(3)}ms`,
    );
    // Generous bound: the reported percentiles are the baseline.
    expect(p95).toBeLessThan(250);
  });

  it('measures event-loop lag under parallel admissions', async () => {
    const N = 32;
    const m = manager('parallel');
    const h = monitorEventLoopDelay({ resolution: 1 });
    h.enable();
    const t0 = performance.now();
    for (let round = 0; round < 20; round++) {
      await Promise.all(
        Array.from({ length: N }, (_, i) => admitOne(m, `p-${round}-${i}`)),
      );
      // Let the monitor's timer run between rounds.
      await new Promise((r) => setTimeout(r, 2));
    }
    const elapsed = performance.now() - t0;
    h.disable();
    const p99 = h.percentile(99) / 1e6;
    const max = h.max / 1e6;
    console.log(
      `[perf] ${N} parallel admissions x20: loop lag p99=${p99.toFixed(2)}ms max=${max.toFixed(2)}ms ` +
        `(${((20 * N) / (elapsed / 1000)).toFixed(0)} admissions/sec)`,
    );
    expect(p99).toBeLessThan(5_000);
  });
});
