/**
 * Where conformance runs are kept (Task 124): the newest runs in one small
 * JSON file in the state directory, and the comparison of a run with what
 * was seen before it.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { restrictToUser } from '../../config/security.js';
import type { CheckResult, ConformanceCheck } from './probe.js';

/** The file, in the state directory. */
export const CONFORMANCE_FILE = 'conformance.json';

/** How many runs the file keeps. */
export const CONFORMANCE_KEEP_RUNS = 20;

/** One model's part of a run. */
export interface TargetResult {
  model: string;
  /** Why the model was not probed; then there are no checks. */
  skipped?: string;
  /** The cost estimate the run was admitted with, USD. */
  estimateUsd?: number;
  checks: CheckResult[];
}

/** One run over every configured target. */
export interface ConformanceRun {
  startedAt: string;
  finishedAt: string;
  trigger: 'schedule' | 'manual';
  /** The estimate of the whole run, USD. */
  estimateUsd: number;
  targets: TargetResult[];
}

/** How a check differs from the last time it ran. */
export interface ConformanceChange {
  model: string;
  check: ConformanceCheck;
  /**
   * `regressed`: passed before, fails now. `failing`: fails the first time
   * it is seen. `recovered`: failed before, passes now.
   */
  kind: 'regressed' | 'failing' | 'recovered';
  detail: string;
}

function isRun(value: unknown): value is ConformanceRun {
  const run = value as Partial<ConformanceRun> | null;
  return (
    typeof run === 'object' &&
    run !== null &&
    typeof run.startedAt === 'string' &&
    Array.isArray(run.targets) &&
    run.targets.every(
      (t) =>
        typeof t === 'object' &&
        t !== null &&
        typeof t.model === 'string' &&
        Array.isArray(t.checks),
    )
  );
}

/** The kept runs, oldest first. A missing or unreadable file is no runs. */
export function readConformance(path: string): ConformanceRun[] {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      runs?: unknown;
    };
    return Array.isArray(parsed.runs) ? parsed.runs.filter(isRun) : [];
  } catch {
    return [];
  }
}

/** Add a run, keep the newest {@link CONFORMANCE_KEEP_RUNS}, write whole. */
export function appendRun(path: string, run: ConformanceRun): void {
  const runs = [...readConformance(path), run].slice(-CONFORMANCE_KEEP_RUNS);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ schemaVersion: 1, runs })}\n`, {
    mode: 0o600,
  });
  restrictToUser(temp);
  renameSync(temp, path);
}

/**
 * Compare a run with the last result of each of its checks in the runs
 * before it (`earlier`, oldest first). A check that was skipped last time
 * is compared with the time before that.
 */
export function compareRuns(
  earlier: readonly ConformanceRun[],
  run: ConformanceRun,
): ConformanceChange[] {
  const before = (model: string, check: ConformanceCheck) => {
    for (let i = earlier.length - 1; i >= 0; i -= 1) {
      const found = earlier[i].targets
        .find((t) => t.model === model)
        ?.checks.find((c) => c.check === check);
      if (found) {
        return found;
      }
    }
    return undefined;
  };
  const changes: ConformanceChange[] = [];
  for (const target of run.targets) {
    for (const result of target.checks) {
      const last = before(target.model, result.check);
      const kind = result.ok
        ? last && !last.ok
          ? 'recovered'
          : undefined
        : !last
          ? 'failing'
          : last.ok
            ? 'regressed'
            : undefined;
      if (kind) {
        changes.push({
          model: target.model,
          check: result.check,
          kind,
          detail: result.detail,
        });
      }
    }
  }
  return changes;
}

/** The checks of a run that failed, as `model check` pairs. */
export function failingChecks(
  run: ConformanceRun,
): Array<{ model: string; check: ConformanceCheck; detail: string }> {
  return run.targets.flatMap((t) =>
    t.checks
      .filter((c) => !c.ok)
      .map((c) => ({ model: t.model, check: c.check, detail: c.detail })),
  );
}
