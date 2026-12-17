/**
 * Backfill Tokemetry from aipp's request history (Task 91).
 *
 * Requests made while export was off never reached Tokemetry. Each
 * `history.jsonl` entry is the final usage of one logical request, so it can
 * be rebuilt as one final `attempt` event (the kind Tokemetry prices) and
 * queued in the normal outbox, where the gateway's batcher sends it like live
 * traffic.
 *
 * Nothing may be counted twice:
 * - subscription traffic is skipped: the Claude Code collector already
 *   reports it from the transcripts;
 * - a request whose logical id is already in the outbox (exported live, or by
 *   an earlier backfill) is skipped;
 * - the event id is derived from the history entry, so a rerun upserts the
 *   same event instead of adding one.
 */

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import {
  deriveEventId,
  type CanonicalUsageEvent,
} from '../../lifecycle/usage-event.js';
import type { HistoryEntry } from '../../ops/trackers/history-sink.js';

/** Attempt id given to backfilled events (history keeps no attempt ids). */
export const BACKFILL_ATTEMPT_SUFFIX = ':backfill';

/** Why an entry was left out. */
export interface BackfillSkips {
  /** Served by a subscription: the collector reports it. */
  subscription: number;
  /** Already in the outbox (exported live or by an earlier backfill). */
  alreadyQueued: number;
  /** Outside `--since` / `--until`. */
  outOfRange: number;
  /** Not a parseable history entry. */
  unreadable: number;
}

export interface BackfillPlan {
  events: CanonicalUsageEvent[];
  skipped: BackfillSkips;
  /** Event count per `provider/model`, for the dry-run summary. */
  byModel: Map<string, number>;
}

export interface BackfillOptions {
  /** Inclusive lower bound (epoch ms) on the entry's completion time. */
  since?: number;
  /** Exclusive upper bound (epoch ms). */
  until?: number;
  /** Logical request ids already in the outbox. */
  queuedLogicalIds: ReadonlySet<string>;
}

/** Rebuild one history entry as a final attempt event. */
export function historyEntryToEvent(entry: HistoryEntry): CanonicalUsageEvent {
  const completed = entry.timestamp;
  const latency = Math.max(0, entry.latencyMs ?? 0);
  const started = new Date(Date.parse(completed) - latency).toISOString();
  const attemptId = `${entry.id}${BACKFILL_ATTEMPT_SUFFIX}`;
  const unknown = entry.inputTokens === null || entry.outputTokens === null;
  // Entries written before the split (Task 65) only have the combined count;
  // book it as 5-minute writes, the default TTL.
  const short =
    entry.cacheWriteShortTokens !== undefined
      ? entry.cacheWriteShortTokens
      : (entry.cacheWriteTokens ?? null);
  const long =
    entry.cacheWriteLongTokens !== undefined ? entry.cacheWriteLongTokens : 0;
  return {
    schemaVersion: 1,
    eventId: deriveEventId(undefined, {
      logicalRequestId: entry.id,
      attemptId,
      provider: entry.provider,
      model: entry.nativeModel,
      timestampStarted: started,
    }),
    logicalRequestId: entry.id,
    attemptId,
    eventKind: 'attempt',
    finality: 'final',
    sequence: 1,
    timestampStarted: started,
    timestampCompleted: completed,
    // History does not record the protocols; 'unknown' says so honestly.
    clientProtocol: 'unknown' as CanonicalUsageEvent['clientProtocol'],
    upstreamProtocol: 'unknown',
    provider: entry.provider,
    requestedModel: entry.requestedModel,
    routedModel: entry.routedModel,
    nativeModel: entry.nativeModel,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.agentId ? { agentId: entry.agentId } : {}),
    inputTokens: unknown ? null : entry.inputTokens,
    outputTokens: unknown ? null : entry.outputTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheWriteShortTokens: short,
    cacheWriteLongTokens: long,
    success: entry.success,
    outcome: entry.outcome,
    latencyMs: latency,
    streaming: false,
    toolCallCount: 0,
    routing: {
      attemptIndex: 0,
      ...(entry.credentialClass
        ? { credentialClass: entry.credentialClass }
        : {}),
    },
    provenance: unknown
      ? 'uncertain'
      : ((entry.provenance as CanonicalUsageEvent['provenance'] | undefined) ??
        'observed'),
    ...(entry.costEstimateUsd !== undefined
      ? { costEstimateUsd: entry.costEstimateUsd }
      : {}),
    extra: { backfilled_from: 'history' },
  };
}

function isHistoryEntry(value: unknown): value is HistoryEntry {
  const e = value as Partial<HistoryEntry> | null;
  return (
    typeof e === 'object' &&
    e !== null &&
    typeof e.id === 'string' &&
    typeof e.timestamp === 'string' &&
    !Number.isNaN(Date.parse(e.timestamp)) &&
    typeof e.provider === 'string' &&
    typeof e.nativeModel === 'string'
  );
}

/** Decide, entry by entry, what a backfill would send. Reads nothing else. */
export async function planBackfill(
  historyPath: string,
  options: BackfillOptions,
): Promise<BackfillPlan> {
  const plan: BackfillPlan = {
    events: [],
    skipped: {
      subscription: 0,
      alreadyQueued: 0,
      outOfRange: 0,
      unreadable: 0,
    },
    byModel: new Map(),
  };
  const seen = new Set<string>();
  const lines = createInterface({
    input: createReadStream(historyPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (line.trim() === '') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      plan.skipped.unreadable += 1;
      continue;
    }
    if (!isHistoryEntry(parsed)) {
      plan.skipped.unreadable += 1;
      continue;
    }
    const at = Date.parse(parsed.timestamp);
    if (
      (options.since !== undefined && at < options.since) ||
      (options.until !== undefined && at >= options.until)
    ) {
      plan.skipped.outOfRange += 1;
      continue;
    }
    if (parsed.credentialClass === 'subscription') {
      plan.skipped.subscription += 1;
      continue;
    }
    if (options.queuedLogicalIds.has(parsed.id) || seen.has(parsed.id)) {
      plan.skipped.alreadyQueued += 1;
      continue;
    }
    seen.add(parsed.id);
    plan.events.push(historyEntryToEvent(parsed));
    const key = `${parsed.provider}/${parsed.nativeModel}`;
    plan.byModel.set(key, (plan.byModel.get(key) ?? 0) + 1);
  }
  return plan;
}
