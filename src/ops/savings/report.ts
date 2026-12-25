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
import {
  priceUsage,
  ratesFor,
  type PriceSnapshot,
} from '../pricing/snapshot.js';
import { speaksAnthropicMessages } from '../../models/claude-platforms.js';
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
  model: string,
  fresh: number,
  cacheRead: number,
): number {
  return speaksAnthropicMessages(provider, model) ? fresh : fresh + cacheRead;
}

/**
 * The cost of one history entry's tokens at `m`'s rates, or undefined when
 * the entry has no token counts or `m` has no price.
 */
export function priceEntryAt(
  e: HistoryEntry,
  m: PricedModel,
  snapshot: PriceSnapshot | undefined,
): number | undefined {
  if (e.inputTokens === null || e.outputTokens === null) {
    return undefined;
  }
  const cacheRead = e.cacheReadTokens ?? 0;
  const fresh = uncachedInputTokens(
    e.provider,
    e.nativeModel,
    e.inputTokens,
    cacheRead,
  );
  // Entries written before Task 65 carry only the combined cache writes;
  // they are priced as 5-minute writes, the common case.
  const split =
    e.cacheWriteShortTokens !== undefined ||
    e.cacheWriteLongTokens !== undefined;
  const writeShort = split
    ? (e.cacheWriteShortTokens ?? 0)
    : (e.cacheWriteTokens ?? 0);
  const writeLong = split ? (e.cacheWriteLongTokens ?? 0) : 0;
  // Another model than the one that served it (Task 146): what that provider
  // has no cache price for, it would have charged as plain input. For the model
  // that did serve it, a missing price is a price aipp does not know.
  const rates =
    m.provider === e.provider && m.model === e.nativeModel
      ? undefined
      : snapshot && ratesFor(snapshot, m.provider, m.model);
  const plain = (tokens: number, rate: number | undefined): boolean =>
    rates !== undefined && tokens > 0 && rate === undefined;
  const readPlain = plain(cacheRead, rates?.cacheRead);
  const shortPlain = plain(writeShort, rates?.cacheWriteShort);
  const longPlain = plain(writeLong, rates?.cacheWriteLong);
  const read = readPlain ? 0 : cacheRead;
  return priceUsage(snapshot, {
    provider: m.provider,
    model: m.model,
    inputTokens: reportedInput(
      m.provider,
      m.model,
      fresh +
        (readPlain ? cacheRead : 0) +
        (shortPlain ? writeShort : 0) +
        (longPlain ? writeLong : 0),
      read,
    ),
    outputTokens: e.outputTokens,
    cacheReadTokens: read,
    cacheWriteShortTokens: shortPlain ? 0 : writeShort,
    cacheWriteLongTokens: longPlain ? 0 : writeLong,
  });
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
    const price = (m: PricedModel) => priceEntryAt(e, m, snapshot);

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

/** A shadow decision as the report reads it (Task 68.3). */
export interface ShadowDecision {
  ts: string;
  sessionId: string;
  /** `provider/model` the client asked for. */
  requested: string;
  /** `provider/model` dynamic routing would have chosen. */
  choice: string;
  stay: boolean;
  subscription: boolean;
  /** Task 72: the smaller Claude model, same plan, it would downshift to. */
  downshift?: string;
  /** Kept per session and model asked for; absent in lines before Task 146. */
  perModel?: boolean;
}

/** What dynamic routing would have done to the recorded sessions. */
export interface ShadowReport {
  /** Decisions in the window: one per session and model asked for. */
  sessions: number;
  /** Of those, decisions logged for a session's first request only. */
  beforePerModel: number;
  /** Of those, sessions it would have kept where they were. */
  stayed: number;
  /** Sessions it would have moved, per chosen model. */
  movedTo: Record<string, number>;
  /** Moved subscription sessions: API spend they would have added, USD. */
  subscriptionApiUsd: number;
  /** Their tokens at the requested model's list price: window use freed, USD. */
  subscriptionListUsd: number;
  /** Their tokens (input, output, cache): the window use they would free. */
  subscriptionTokens: number;
  /** Moved API-key sessions: what they cost, USD. */
  apiActualUsd: number;
  /** The same tokens on the chosen model, USD. */
  apiWouldBeUsd: number;
  /** Moved sessions left out of the money: not every request has a price. */
  unpriced: number;
  /**
   * Subscription downshift (Task 72): sessions that would move to a smaller
   * Claude model on the same plan, per target, and their tokens priced at
   * the requested and the target model. If the window is cost-weighted (see
   * `aipp window-burn`), the ratio is the share of window use they keep.
   */
  downshift: {
    to: Record<string, number>;
    requestedListUsd: number;
    targetListUsd: number;
  };
}

/** Book one downshift session; skipped when any request is unpriced. */
function addDownshift(
  r: ShadowReport,
  d: ShadowDecision,
  entries: readonly HistoryEntry[],
  snapshot: PriceSnapshot | undefined,
): void {
  const target = d.downshift ?? '';
  r.downshift.to[target] = (r.downshift.to[target] ?? 0) + 1;
  let requested = 0;
  let downshifted = 0;
  for (const e of entries) {
    const a = priceEntryAt(e, split(d.requested), snapshot);
    const b = priceEntryAt(e, split(target), snapshot);
    if (a === undefined || b === undefined) {
      return;
    }
    requested += a;
    downshifted += b;
  }
  r.downshift.requestedListUsd += requested;
  r.downshift.targetListUsd += downshifted;
}

function split(id: string): PricedModel {
  const slash = id.indexOf('/');
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) };
}

/**
 * What dynamic routing in shadow mode would have changed (Task 68.3): each
 * session's first shadow decision, joined with that session's successful
 * requests in the history log. Moved subscription sessions are reported as
 * the API spend they would add against the window use they would free;
 * moved API-key sessions as actual cost against the chosen model's cost.
 *
 * Naive in the same way as {@link buildSavingsReport}: the chosen model is
 * assumed to need the same tokens and to finish the same work.
 */
export function buildShadowReport(
  decisions: readonly ShadowDecision[],
  entries: readonly HistoryEntry[],
  snapshot: PriceSnapshot | undefined,
  options: {
    since?: Date;
    /** Resolve a requested model name, as the gateway does. */
    resolveRequested?: SavingsOptions['resolveRequested'];
  },
): ShadowReport {
  const since = options.since?.getTime();
  const first = new Map<string, ShadowDecision>();
  for (const d of decisions) {
    if (since !== undefined && !(Date.parse(d.ts) >= since)) {
      continue;
    }
    const key = `${d.sessionId}\n${d.requested}`;
    const seen = first.get(key);
    if (!seen || Date.parse(d.ts) < Date.parse(seen.ts)) {
      first.set(key, d);
    }
  }
  const sessions = new Set([...first.values()].map((d) => d.sessionId));
  /** The session's requests the decision is about (Task 146). */
  const requestsOf = (d: ShadowDecision): HistoryEntry[] =>
    (bySession.get(d.sessionId) ?? []).filter((e) => {
      // A session also asks for other models, for its helpers. Counted under
      // the main one, a Haiku request was priced as Opus. Each request belongs
      // to one decision: that for the model it asked for, else for the one that
      // served it.
      const asked = options.resolveRequested?.(e.requestedModel);
      const ids = [
        ...(asked ? [`${asked.provider}/${asked.model}`] : []),
        `${e.provider}/${e.nativeModel}`,
      ];
      return (
        ids.find((id) => first.has(`${d.sessionId}\n${id}`)) === d.requested
      );
    });
  const bySession = new Map<string, HistoryEntry[]>();
  for (const e of entries) {
    if (e.success && e.sessionId && sessions.has(e.sessionId)) {
      const list = bySession.get(e.sessionId) ?? [];
      list.push(e);
      bySession.set(e.sessionId, list);
    }
  }
  const r: ShadowReport = {
    sessions: first.size,
    beforePerModel: [...first.values()].filter((d) => !d.perModel).length,
    stayed: 0,
    movedTo: {},
    subscriptionApiUsd: 0,
    subscriptionListUsd: 0,
    subscriptionTokens: 0,
    apiActualUsd: 0,
    apiWouldBeUsd: 0,
    unpriced: 0,
    downshift: { to: {}, requestedListUsd: 0, targetListUsd: 0 },
  };
  for (const d of first.values()) {
    if (d.subscription && d.downshift) {
      addDownshift(r, d, requestsOf(d), snapshot);
    }
    if (d.stay) {
      r.stayed += 1;
      continue;
    }
    r.movedTo[d.choice] = (r.movedTo[d.choice] ?? 0) + 1;
    const requested = split(d.requested);
    const choice = split(d.choice);
    let wouldBe = 0;
    let actual = 0;
    let tokens = 0;
    let complete = true;
    for (const e of requestsOf(d)) {
      const at = priceEntryAt(e, choice, snapshot);
      const now = d.subscription
        ? priceEntryAt(e, requested, snapshot)
        : priceEntryAt(
            e,
            { provider: e.provider, model: e.nativeModel },
            snapshot,
          );
      if (at === undefined || now === undefined) {
        complete = false;
        continue;
      }
      wouldBe += at;
      actual += now;
      tokens +=
        uncachedInputTokens(
          e.provider,
          e.nativeModel,
          e.inputTokens ?? 0,
          e.cacheReadTokens ?? 0,
        ) +
        (e.outputTokens ?? 0) +
        (e.cacheReadTokens ?? 0) +
        (e.cacheWriteTokens ?? 0);
    }
    if (!complete) {
      // Part of a session's cost beside all of its tokens would mislead.
      r.unpriced += 1;
      continue;
    }
    if (d.subscription) {
      r.subscriptionApiUsd += wouldBe;
      r.subscriptionListUsd += actual;
      r.subscriptionTokens += tokens;
    } else {
      r.apiActualUsd += actual;
      r.apiWouldBeUsd += wouldBe;
    }
  }
  return r;
}
