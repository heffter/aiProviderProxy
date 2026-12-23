/** The conformance status as lines of text, for the CLI and `aipp doctor`. */

import {
  usd,
  type ConformancePlan,
  type ConformanceStatus,
} from './service.js';
import { failingChecks } from './store.js';

/** How long ago, in whole hours or days. */
function ago(ms: number): string {
  const hours = Math.max(0, ms) / 3_600_000;
  return hours < 48
    ? `${Math.floor(hours)} h ago`
    : `${Math.floor(hours / 24)} days ago`;
}

/** Checks passed and checks run in the last run. */
export function passCount(status: ConformanceStatus): {
  passed: number;
  total: number;
} {
  const checks = status.lastRun?.targets.flatMap((t) => t.checks) ?? [];
  return { passed: checks.filter((c) => c.ok).length, total: checks.length };
}

/**
 * The status in a few lines. `problems` gets one text per failing check
 * and per skipped target, for a caller that counts warnings.
 */
export function conformanceLines(
  status: ConformanceStatus,
  now?: number,
  problems: (text: string) => void = () => undefined,
): string[] {
  const lines: string[] = [];
  lines.push(
    status.targets.length === 0
      ? '  targets: none configured (conformance.targets)'
      : `  targets: ${status.targets.join(', ')}`,
  );
  lines.push(
    status.enabled
      ? `  schedule: every ${status.intervalHours} h, up to ${usd(status.maxUsdPerRun)} a run`
      : '  schedule: off (conformance.enabled is false)',
  );
  const run = status.lastRun;
  if (!run) {
    lines.push('  last run: never');
    return lines;
  }
  const started = Date.parse(run.startedAt);
  const age =
    now !== undefined && Number.isFinite(started)
      ? `, ${ago(now - started)}`
      : '';
  const { passed, total } = passCount(status);
  lines.push(
    `  last run: ${run.startedAt}${age} (${run.trigger}), ${passed} of ${total} check(s) passed`,
  );
  const regressed = new Set(
    status.changes
      .filter((c) => c.kind === 'regressed')
      .map((c) => `${c.model}\n${c.check}`),
  );
  for (const f of failingChecks(run)) {
    const before = regressed.has(`${f.model}\n${f.check}`)
      ? ' (passed the time before)'
      : '';
    const text = `${f.model} fails the ${f.check} check: ${f.detail}${before}`;
    lines.push(`    FAIL ${text}`);
    problems(`conformance: ${text}`);
  }
  for (const t of run.targets) {
    if (t.skipped !== undefined) {
      lines.push(`    skipped ${t.model}: ${t.skipped}`);
    }
  }
  if (status.nextDueAt) {
    lines.push(`  next run: from ${status.nextDueAt}`);
  }
  return lines;
}

/** What a run would probe and cost, as lines. */
export function planLines(plan: ConformancePlan): string[] {
  return [
    ...plan.targets.map((t) =>
      t.skipped !== undefined
        ? `  ${t.model}: skipped, ${t.skipped}`
        : `  ${t.model}: at most ${usd(t.estimateUsd ?? 0)}`,
    ),
    `  estimate for the run: at most ${usd(plan.estimateUsd)}`,
  ];
}
