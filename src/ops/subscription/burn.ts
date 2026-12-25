/**
 * Window-burn analysis (Task 72, owner Decision 1: measure first).
 *
 * The question: does a Claude subscription window fill by what a turn would
 * cost at list price (then a Haiku turn uses a fraction of an Opus turn's
 * window, and moving easy turns to Haiku or Sonnet stretches the plan), or
 * by something else, such as tokens or turns?
 *
 * The window-burn log records each change in a window's utilization (whole
 * percent). Between two readings of the same window instance, the window
 * rose by a known amount; the subscription requests in that interval, from
 * history.jsonl, are what used it. Intervals where one model carried at
 * least {@link DOMINANT_SHARE} of the list-price cost give that model's USD
 * and tokens per 1% of the window. Similar USD per 1% across models means
 * the window is cost-weighted.
 *
 * It assumes one subscription: history records the credential class, not
 * which subscription account served it.
 */

import { priceUsage, type PriceSnapshot } from '../pricing/snapshot.js';
import type { BurnReading } from './windows.js';

/** The share of an interval's cost one model must carry to be attributed. */
export const DOMINANT_SHARE = 0.9;

/** One rise of one window instance between two readings. */
export interface BurnInterval {
  account: string;
  window: string;
  /** Exclusive start and inclusive end, epoch ms. */
  from: number;
  to: number;
  /** Utilization gained, as a fraction (0.01 per percent). */
  delta: number;
}

/** The fields of a history line the analysis needs. */
export interface BurnRequest {
  ts: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteShortTokens: number;
  cacheWriteLongTokens: number;
}

/** What one interval's requests cost, at list price, by model. */
export interface AttributedInterval extends BurnInterval {
  requests: number;
  usd: number;
  tokens: number;
  usdByModel: Record<string, number>;
  /** The model with at least DOMINANT_SHARE of the cost, if one has. */
  dominant?: string;
}

/** Parse the window-burn log; bad lines are skipped. */
export function parseBurnLog(text: string): BurnReading[] {
  const out: BurnReading[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') {
      continue;
    }
    try {
      const r = JSON.parse(line) as Partial<BurnReading>;
      if (
        typeof r.ts === 'number' &&
        typeof r.account === 'string' &&
        typeof r.window === 'string' &&
        typeof r.utilization === 'number'
      ) {
        out.push({
          ...(typeof r.provider === 'string' ? { provider: r.provider } : {}),
          ts: r.ts,
          account: r.account,
          window: r.window,
          utilization: r.utilization,
          ...(typeof r.resetsAt === 'number' ? { resetsAt: r.resetsAt } : {}),
        });
      }
    } catch {
      // A torn last line while the gateway is writing is expected.
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/**
 * The readings of Claude plans (Task 146). The log holds those of a ChatGPT
 * plan too, and its rises were set against the Claude requests of the same
 * time. Older lines name no provider; their account is looked up in the latest
 * readings, and one that is not known there counts as Claude's.
 */
export function claudeReadings(
  readings: BurnReading[],
  snapshots: readonly { account: string; provider?: string }[],
): BurnReading[] {
  const others = new Set(
    snapshots
      .filter((s) => s.provider !== undefined && s.provider !== 'anthropic')
      .map((s) => s.account),
  );
  return readings.filter((r) =>
    r.provider === undefined
      ? !others.has(r.account)
      : r.provider === 'anthropic',
  );
}

/**
 * The rises between consecutive readings of the same window instance (same
 * account, window and reset). A reset, or a drop, starts over.
 */
export function burnIntervals(readings: BurnReading[]): BurnInterval[] {
  const last = new Map<string, BurnReading>();
  const out: BurnInterval[] = [];
  for (const r of readings) {
    const key = `${r.account}|${r.window}`;
    const prev = last.get(key);
    last.set(key, r);
    if (!prev || prev.resetsAt !== r.resetsAt) {
      continue;
    }
    const delta = Math.round((r.utilization - prev.utilization) * 1e6) / 1e6;
    if (delta > 0) {
      out.push({
        account: r.account,
        window: r.window,
        from: prev.ts,
        to: r.ts,
        delta,
      });
    }
  }
  return out;
}

const CONTENT_FIELD = ',"content":';

/**
 * Read the fields the analysis needs from one history.jsonl line, or
 * undefined when it is not a subscription Anthropic request. Lines carry
 * whole request and response bodies, so the content is cut off before
 * parsing; the fields needed all come before it.
 */
export function parseHistoryLine(line: string): BurnRequest | undefined {
  if (!line.includes('"credentialClass":"subscription"')) {
    return undefined;
  }
  const cut = line.indexOf(CONTENT_FIELD);
  try {
    const e = JSON.parse(cut >= 0 ? `${line.slice(0, cut)}}` : line) as {
      timestamp?: string;
      provider?: string;
      nativeModel?: string;
      inputTokens?: number | null;
      outputTokens?: number | null;
      cacheReadTokens?: number | null;
      cacheWriteShortTokens?: number | null;
      cacheWriteLongTokens?: number | null;
    };
    const ts = e.timestamp ? Date.parse(e.timestamp) : NaN;
    if (e.provider !== 'anthropic' || !e.nativeModel || Number.isNaN(ts)) {
      return undefined;
    }
    return {
      ts,
      model: e.nativeModel,
      inputTokens: e.inputTokens ?? 0,
      outputTokens: e.outputTokens ?? 0,
      cacheReadTokens: e.cacheReadTokens ?? 0,
      cacheWriteShortTokens: e.cacheWriteShortTokens ?? 0,
      cacheWriteLongTokens: e.cacheWriteLongTokens ?? 0,
    };
  } catch {
    return undefined;
  }
}

/**
 * Attribute requests to the intervals they fall in (`from < ts <= to`),
 * priced at list. Unpriced requests count as requests and tokens only.
 * `requests` must be sorted by time.
 */
export function attribute(
  intervals: BurnInterval[],
  requests: BurnRequest[],
  snapshot: PriceSnapshot | undefined,
): AttributedInterval[] {
  return intervals.map((iv) => {
    const usdByModel: Record<string, number> = {};
    let usd = 0;
    let tokens = 0;
    let count = 0;
    for (const r of requests) {
      if (r.ts <= iv.from) {
        continue;
      }
      if (r.ts > iv.to) {
        break;
      }
      count += 1;
      tokens +=
        r.inputTokens +
        r.outputTokens +
        r.cacheReadTokens +
        r.cacheWriteShortTokens +
        r.cacheWriteLongTokens;
      const cost = priceUsage(snapshot, { provider: 'anthropic', ...r });
      if (cost !== undefined) {
        usd += cost;
        usdByModel[r.model] = (usdByModel[r.model] ?? 0) + cost;
      }
    }
    const dominant = Object.entries(usdByModel).find(
      ([, v]) => usd > 0 && v / usd >= DOMINANT_SHARE,
    )?.[0];
    return {
      ...iv,
      requests: count,
      usd,
      tokens,
      usdByModel,
      ...(dominant ? { dominant } : {}),
    };
  });
}

function median(values: number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Per window and dominant model: medians of USD and tokens per 1%. */
export interface BurnSummaryRow {
  window: string;
  model: string;
  intervals: number;
  usdPerPercent?: number;
  tokensPerPercent?: number;
}

/** Summarize attributed intervals; mixed or empty ones are counted apart. */
export function summarizeBurn(attributed: AttributedInterval[]): {
  rows: BurnSummaryRow[];
  mixed: number;
  empty: number;
} {
  const groups = new Map<string, AttributedInterval[]>();
  let mixed = 0;
  let empty = 0;
  for (const a of attributed) {
    if (a.requests === 0) {
      empty += 1;
    } else if (!a.dominant) {
      mixed += 1;
    } else {
      const key = `${a.window}|${a.dominant}`;
      groups.set(key, [...(groups.get(key) ?? []), a]);
    }
  }
  const rows: BurnSummaryRow[] = [...groups.entries()]
    .map(([key, list]) => {
      const [window, model] = key.split('|');
      const pct = (a: AttributedInterval) => a.delta * 100;
      const usd = median(list.map((a) => a.usd / pct(a)));
      const tok = median(list.map((a) => a.tokens / pct(a)));
      return {
        window,
        model,
        intervals: list.length,
        ...(usd !== undefined ? { usdPerPercent: usd } : {}),
        ...(tok !== undefined ? { tokensPerPercent: tok } : {}),
      };
    })
    .sort((a, b) =>
      a.window === b.window
        ? a.model.localeCompare(b.model)
        : a.window.localeCompare(b.window),
    );
  return { rows, mixed, empty };
}

/** The report `aipp window-burn` prints. */
export function burnReportLines(
  summary: ReturnType<typeof summarizeBurn>,
): string[] {
  const lines = ['Window burn per 1% of a window, by the model that used it'];
  if (summary.rows.length === 0) {
    lines.push(
      '  no single-model intervals yet: keep the gateway running; each 1% rise of a window adds one',
    );
  }
  for (const r of summary.rows) {
    const usd =
      r.usdPerPercent !== undefined
        ? `$${r.usdPerPercent.toFixed(2)} list`
        : 'unpriced';
    const tok =
      r.tokensPerPercent !== undefined
        ? `${Math.round(r.tokensPerPercent).toLocaleString('en-US')} tokens`
        : '';
    lines.push(
      `  ${r.window.padEnd(4)} ${r.model.padEnd(22)} ${String(r.intervals).padStart(4)} interval(s)  ${usd} per 1%  ${tok}`,
    );
  }
  lines.push(
    `  ${summary.mixed} mixed-model and ${summary.empty} empty interval(s) not attributed`,
    ...costWeightingLines(summary.rows),
  );
  return lines;
}

/**
 * Largest ratio of $ per 1% between two models of one window that still
 * reads as the same: interval sizes are whole percents and turns vary, so
 * measurements of one model alone spread this much.
 */
export const COST_WEIGHTED_SPREAD = 1.5;

/**
 * What the rows say about cost-weighting, stated only when one window has
 * at least two priced models to compare (Task 78: one model alone cannot
 * show it, and an unconditional line read like a finding).
 */
export function costWeightingLines(
  rows: ReturnType<typeof summarizeBurn>['rows'],
): string[] {
  const byWindow = new Map<string, number[]>();
  for (const r of rows) {
    if (r.usdPerPercent !== undefined && r.usdPerPercent > 0) {
      byWindow.set(r.window, [
        ...(byWindow.get(r.window) ?? []),
        r.usdPerPercent,
      ]);
    }
  }
  const compared = [...byWindow].filter(([, usd]) => usd.length >= 2);
  if (compared.length === 0) {
    const models = [...new Set(rows.map((r) => r.model))];
    return [
      `  Cost-weighting not known yet: no window has two priced models to compare${
        models.length ? ` (measured: ${models.join(', ')})` : ''
      }.`,
      '  It needs single-model intervals on Haiku or Sonnet as well.',
    ];
  }
  return compared.map(([window, usd]) => {
    const spread = Math.max(...usd) / Math.min(...usd);
    return spread <= COST_WEIGHTED_SPREAD
      ? `  ${window}: similar $ per 1% across models (within ${spread.toFixed(1)}x): cost-weighted, so easy turns on Haiku or Sonnet use proportionally less of it.`
      : `  ${window}: $ per 1% differs ${spread.toFixed(1)}x across models: not cost-weighted, so a cheaper model saves less of the window than of the list price.`;
  });
}
