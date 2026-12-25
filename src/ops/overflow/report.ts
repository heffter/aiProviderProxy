/**
 * `aipp overflow` (Task 73.4): what live overflow did, for the owner's
 * canary review and sign-off (Decision 7). Reads local files only.
 *
 * - Sessions: the decisions kept by the live store (dynamic-live.jsonl),
 *   by outcome, and the moved ones by model and difficulty.
 * - Requests: the overflow attempts of the current UTC month in the
 *   routing log, by model, with failures and cap refusals.
 * - Spend: overflow spend this month against the overflow cap.
 */

import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { RoutingLogRecord } from '../trackers/routing-log-sink.js';
import type {
  OverflowDecision,
  OverflowOutcome,
} from '../../routing/overflow.js';

/** Requests served by (or refused for) one overflow model. */
export interface OverflowModelRequests {
  total: number;
  succeeded: number;
}

/** The report `aipp overflow` prints. */
export interface OverflowReport {
  mode: string;
  canaryPercent: number;
  month: string;
  capUsd: number;
  spentUsd: number;
  sessions: Record<OverflowOutcome, number>;
  movedByModel: Record<string, number>;
  movedByComplexity: Record<string, number>;
  requests: {
    total: number;
    succeeded: number;
    failed: number;
    /** Moved sessions refused at the cap. */
    refusedAtCap: number;
    byModel: Record<string, OverflowModelRequests>;
  };
}

/** Inputs to {@link buildOverflowReport}. */
export interface OverflowReportInput {
  mode: string;
  canaryPercent: number;
  capUsd: number;
  spentUsd: number;
  /** The current UTC month, `YYYY-MM`. */
  month: string;
  decisions: OverflowDecision[];
  /** Overflow attempts (fallbackTrigger `overflow`) from the routing log. */
  attempts: RoutingLogRecord[];
}

/** Build the overflow report from decisions and this month's attempts. */
export function buildOverflowReport(
  input: OverflowReportInput,
): OverflowReport {
  const sessions: Record<OverflowOutcome, number> = {
    moved: 0,
    stayed: 0,
    control: 0,
    cap: 0,
    guard: 0,
  };
  const movedByModel: Record<string, number> = {};
  const movedByComplexity: Record<string, number> = {};
  for (const d of input.decisions) {
    sessions[d.outcome] += 1;
    if (d.outcome === 'moved' && d.choice) {
      movedByModel[d.choice] = (movedByModel[d.choice] ?? 0) + 1;
      const c = d.complexity ?? 'unknown';
      movedByComplexity[c] = (movedByComplexity[c] ?? 0) + 1;
    }
  }
  const requests: OverflowReport['requests'] = {
    total: 0,
    succeeded: 0,
    failed: 0,
    refusedAtCap: 0,
    byModel: {},
  };
  for (const a of input.attempts) {
    if (!a.timestamp.startsWith(input.month)) continue;
    if (a.outcome === 'budget_exceeded') {
      requests.refusedAtCap += 1;
      continue;
    }
    requests.total += 1;
    const model = `${a.provider}/${a.routedModel}`;
    const m = (requests.byModel[model] ??= { total: 0, succeeded: 0 });
    m.total += 1;
    if (a.success) {
      requests.succeeded += 1;
      m.succeeded += 1;
    } else {
      requests.failed += 1;
    }
  }
  return {
    mode: input.mode,
    canaryPercent: input.canaryPercent,
    month: input.month,
    capUsd: input.capUsd,
    spentUsd: input.spentUsd,
    sessions,
    movedByModel,
    movedByComplexity,
    requests,
  };
}

/**
 * The overflow attempts in a routing log, read line by line; other lines
 * are skipped before parsing, since the log grows with every request.
 */
export async function readOverflowAttempts(
  file: string,
): Promise<RoutingLogRecord[]> {
  if (!existsSync(file)) {
    return [];
  }
  const out: RoutingLogRecord[] = [];
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.includes('"fallbackTrigger":"overflow"')) continue;
    try {
      const r = JSON.parse(line) as RoutingLogRecord;
      if (r.fallbackTrigger === 'overflow' && typeof r.timestamp === 'string') {
        out.push(r);
      }
    } catch {
      // A torn line is skipped.
    }
  }
  return out;
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '-';
}

/** The report as printable lines. */
export function overflowLines(r: OverflowReport): string[] {
  const s = r.sessions;
  const considered = s.moved + s.stayed + s.cap + s.guard;
  const lines = [
    `Live overflow (Task 73): mode ${r.mode}, canary ${r.canaryPercent}%`,
    `Spend ${r.month}: $${r.spentUsd.toFixed(2)} of $${r.capUsd.toFixed(2)} overflow cap (${pct(r.spentUsd, r.capUsd)})`,
    '',
    'Sessions (kept decisions):',
    `  moved ${s.moved}, stayed ${s.stayed}, at cap ${s.cap}, guard ${s.guard} (of ${considered} in the canary); control ${s.control}`,
  ];
  for (const [model, n] of Object.entries(r.movedByModel).sort(
    (a, b) => b[1] - a[1],
  )) {
    lines.push(`  moved to ${model}: ${n}`);
  }
  const byComplexity = Object.entries(r.movedByComplexity)
    .sort()
    .map(([c, n]) => `${c} ${n}`)
    .join(', ');
  if (byComplexity) {
    lines.push(`  moved by difficulty: ${byComplexity}`);
  }
  const q = r.requests;
  lines.push(
    '',
    `Requests ${r.month}: ${q.total} served by overflow, ${q.succeeded} succeeded (${pct(q.succeeded, q.total)}), ${q.failed} failed; ${q.refusedAtCap} refused for money (the overflow cap, a budget, or no price)`,
  );
  for (const [model, m] of Object.entries(q.byModel).sort(
    (a, b) => b[1].total - a[1].total,
  )) {
    lines.push(
      `  ${model}: ${m.total} requests, ${pct(m.succeeded, m.total)} succeeded`,
    );
  }
  return lines;
}
