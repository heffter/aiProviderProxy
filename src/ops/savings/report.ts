/**
 * Routing savings report (Task 65).
 *
 * For each successful request in the history log, the tokens the served model
 * used are priced twice from the Tokemetry price snapshot: at the served
 * model's rates (what routing spent) and at the rates of the model the client
 * asked for (what it would have spent). The difference is the NAIVE saving.
 *
 * It is an upper bound, not a measurement. It assumes the requested model
 * would have needed the same tokens and solved the same tasks; neither holds
 * in general (a stronger model may finish in fewer turns, a weaker one may
 * fail and be retried). Measuring that needs paired benchmark runs, as
 * weave-os/router's token-efficiency kit does; see docs/savings.md.
 *
 * Requests served on a subscription credential cost nothing per token, so
 * they are counted but kept out of the money totals. The report is pure: the
 * CLI reads the log and the snapshot and resolves the requested model.
 */

import type { HistoryEntry } from '../trackers/history-sink.js';
import { priceUsage, type PriceSnapshot } from '../pricing/snapshot.js';
import { uncachedInputTokens } from '../../lifecycle/usage-event.js';

/** A provider and model to price against. */
export interface PricedModel {
  provider: string;
  model: string;
}

/** Report options. */
export interface SavingsOptions {
  /** Only requests completed at or after this time. */
  since?: Date;
  /**
   * The provider and model the client's requested model resolves to, or
   * undefined when it does not resolve (an unknown alias).
   */
  resolveRequested: (requestedModel: string) => PricedModel | undefined;
}

/** Money totals over a set of priced requests. */
export interface SavingsTotals {
  /** Priced requests. */
  requests: number;
  /** Of those, requests served by a model other than the one requested. */
  switched: number;
  /** Cost at the served model's rates, USD. */
  actualUsd: number;
  /** Cost of the same tokens at the requested model's rates, USD. */
  comparisonUsd: number;
  /** comparisonUsd - actualUsd; negative when routing cost more. */
  savingsUsd: number;
}

/** Totals for one session. */
export interface SessionSavings extends SavingsTotals {
  sessionId: string;
}

/** The savings report. */
export interface SavingsReport {
  /** Successful requests in the window. */
  considered: number;
  /** Totals over the priced requests. */
  priced: SavingsTotals;
  /** Requests served on a subscription credential (no per-token cost). */
  subscription: number;
  /** Requests that could not be priced. */
  unpriced: number;
  /** Models that had no price, sorted. */
  unpricedModels: string[];
  /** Per-session totals, largest saving first. */
  sessions: SessionSavings[];
}

/** The session bucket for requests that carried no session id. */
export const NO_SESSION = '(no session)';

const emptyTotals = (): SavingsTotals => ({
  requests: 0,
  switched: 0,
  actualUsd: 0,
  comparisonUsd: 0,
  savingsUsd: 0,
});

/** A model id without a trailing date stamp, for comparing served vs asked. */
const undated = (model: string): string => model.replace(/-\d{8}$/, '');

/**
 * The input count as `provider` would report it, from the uncached count.
 * Anthropic excludes cache reads from input; the others include them.
 */
function reportedInput(
  provider: string,
  fresh: number,
  cacheRead: number,
): number {
  return provider === 'anthropic' ? fresh : fresh + cacheRead;
}

function add(t: SavingsTotals, switched: boolean, actual: number, cmp: number) {
  t.requests += 1;
  t.switched += switched ? 1 : 0;
  t.actualUsd += actual;
  t.comparisonUsd += cmp;
  t.savingsUsd += cmp - actual;
}

/**
 * Build the savings report from history entries.
 *
 * @param entries - History log entries, in any order.
 * @param snapshot - The price snapshot; without one nothing is priced.
 * @param options - Window and requested-model resolution.
 */
export function buildSavingsReport(
  entries: readonly HistoryEntry[],
  snapshot: PriceSnapshot | undefined,
  options: SavingsOptions,
): SavingsReport {
  const since = options.since?.getTime();
  const priced = emptyTotals();
  const sessions = new Map<string, SessionSavings>();
  const unpricedModels = new Set<string>();
  let considered = 0;
  let subscription = 0;
  let unpriced = 0;

  for (const e of entries) {
    if (!e.success) {
      continue;
    }
    if (since !== undefined && !(Date.parse(e.timestamp) >= since)) {
      continue;
    }
    considered += 1;
    if (e.credentialClass === 'subscription') {
      subscription += 1;
      continue;
    }
    if (e.inputTokens === null || e.outputTokens === null) {
      unpriced += 1;
      continue;
    }
    const cacheRead = e.cacheReadTokens ?? 0;
    const fresh = uncachedInputTokens(e.provider, e.inputTokens, cacheRead);
    // Entries written before Task 65 carry only the combined cache writes;
    // they are priced as 5-minute writes, the common case.
    const split =
      e.cacheWriteShortTokens !== undefined ||
      e.cacheWriteLongTokens !== undefined;
    const writeShort = split
      ? (e.cacheWriteShortTokens ?? 0)
      : (e.cacheWriteTokens ?? 0);
    const writeLong = split ? (e.cacheWriteLongTokens ?? 0) : 0;
    const price = (m: PricedModel) =>
      priceUsage(snapshot, {
        provider: m.provider,
        model: m.model,
        inputTokens: reportedInput(m.provider, fresh, cacheRead),
        outputTokens: e.outputTokens ?? 0,
        cacheReadTokens: cacheRead,
        cacheWriteShortTokens: writeShort,
        cacheWriteLongTokens: writeLong,
      });

    const served = { provider: e.provider, model: e.nativeModel };
    const requested = options.resolveRequested(e.requestedModel);
    const actual = price(served);
    const cmp = requested ? price(requested) : undefined;
    if (actual === undefined || cmp === undefined || !requested) {
      unpriced += 1;
      if (actual === undefined) {
        unpricedModels.add(`${served.provider}/${served.model}`);
      }
      if (requested && cmp === undefined) {
        unpricedModels.add(`${requested.provider}/${requested.model}`);
      } else if (!requested) {
        unpricedModels.add(e.requestedModel);
      }
      continue;
    }
    const switched =
      requested.provider !== served.provider ||
      undated(requested.model) !== undated(served.model);
    add(priced, switched, actual, cmp);
    const id = e.sessionId ?? NO_SESSION;
    let s = sessions.get(id);
    if (!s) {
      s = { sessionId: id, ...emptyTotals() };
      sessions.set(id, s);
    }
    add(s, switched, actual, cmp);
  }

  return {
    considered,
    priced,
    subscription,
    unpriced,
    unpricedModels: [...unpricedModels].sort(),
    sessions: [...sessions.values()].sort(
      (a, b) => b.savingsUsd - a.savingsUsd,
    ),
  };
}
