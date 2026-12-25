/**
 * History sink (epic AIPP-3, subtask 3.4).
 *
 * Appends one JSONL entry per logical request to history.jsonl. Request/response
 * CONTENT is optional and gated by config (contentLogEnabled): it is supplied
 * out-of-band via a getContent callback and lives ONLY in this local sink -- it
 * is never part of a canonical usage event. With content logging off, entries
 * carry metadata and token counts only.
 */

import type { UsageEventSink } from '../../lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import type { PruneResult, RetentionPolicy } from '../content-log/retention.js';
import { JsonlLog } from '../logfile/jsonl-log.js';
import { dataFile, DATA_FILES } from './paths.js';

/** Local-only request/response content, never present in canonical events. */
export interface HistoryContent {
  request?: unknown;
  response?: unknown;
}

/** A single history.jsonl entry. */
export interface HistoryEntry {
  schemaVersion: 2;
  id: string;
  timestamp: string;
  provider: string;
  requestedModel: string;
  routedModel: string;
  nativeModel: string;
  outcome: string;
  success: boolean;
  /** Null when the usage is unknown (Task 32). */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  /**
   * Cache writes, 5-minute and 1-hour together (Task 54.8). Anthropic's
   * input count excludes them, so without this a cached Claude Code prompt
   * looked like a few input tokens. Null when unknown; absent in entries
   * written before it existed.
   */
  cacheWriteTokens?: number | null;
  /**
   * The 5-minute and 1-hour cache writes separately (Task 65): they are
   * priced at different rates. Absent in entries written before Task 65.
   */
  cacheWriteShortTokens?: number | null;
  cacheWriteLongTokens?: number | null;
  /**
   * Which credential served the request (Task 65). A subscription-served
   * request costs nothing per token, so the savings report leaves it out of
   * the money totals. Absent when unknown.
   */
  credentialClass?: 'subscription' | 'client' | 'configured';
  provenance?: string;
  latencyMs: number;
  sessionId?: string;
  agentId?: string;
  /** Label of the local key the request presented (Task 122). */
  clientKey?: string;
  /**
   * The request's project (Task 142), whose data regions also bind a later
   * replay of its content. Absent when it named none, and in older entries.
   */
  project?: string;
  costEstimateUsd?: number;
  /**
   * Short hashes of the request's tool list and system prompt (Task 118):
   * a change between two turns explains a missed prompt cache. Absent when
   * cache health is off or the request had neither.
   */
  promptShape?: { tools?: string; system?: string };
  content?: HistoryContent;
}

/** The request fingerprint of an event, as a history field (Task 118). */
function promptShapeOf(
  event: CanonicalUsageEvent,
): Pick<HistoryEntry, 'promptShape'> {
  const raw = event.extra?.promptShape;
  if (typeof raw !== 'object' || raw === null) {
    return {};
  }
  const { tools, system } = raw as Record<string, unknown>;
  return {
    promptShape: {
      ...(typeof tools === 'string' ? { tools } : {}),
      ...(typeof system === 'string' ? { system } : {}),
    },
  };
}

export interface HistorySinkOptions {
  dir?: string;
  contentLogEnabled?: boolean;
  /** Supplies local-only content for an event when content logging is enabled. */
  getContent?: (event: CanonicalUsageEvent) => HistoryContent | undefined;
  /**
   * The cost of a request in USD, for an event that carries none. Undefined
   * when it is not known or nothing was charged per token (a subscription).
   */
  price?: (event: CanonicalUsageEvent) => number | undefined;
  /** Time an entry waits in memory before it is written, ms (Task 113). */
  flushIntervalMs?: number;
  /** Told when the log cannot be written. */
  onError?: (message: string) => void;
}

export class HistorySink implements UsageEventSink {
  readonly name = 'history';
  private readonly log: JsonlLog;
  private readonly contentLogEnabled: boolean;
  private readonly getContent?: (
    event: CanonicalUsageEvent,
  ) => HistoryContent | undefined;
  private readonly price?: HistorySinkOptions['price'];

  constructor(options: HistorySinkOptions = {}) {
    // Owner-only on creation: the log may hold full prompt and response
    // content when content logging is on (NFR-PRIV-003).
    this.log = new JsonlLog({
      file: dataFile(DATA_FILES.history, options.dir),
      ownerOnly: true,
      ...(options.flushIntervalMs !== undefined
        ? { flushIntervalMs: options.flushIntervalMs }
        : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    });
    this.contentLogEnabled = options.contentLogEnabled ?? false;
    this.getContent = options.getContent;
    this.price = options.price;
  }

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    const entry: HistoryEntry = {
      schemaVersion: 2,
      id: event.logicalRequestId,
      timestamp: event.timestampCompleted,
      provider: event.provider,
      requestedModel: event.requestedModel,
      routedModel: event.routedModel,
      nativeModel: event.nativeModel,
      outcome: event.outcome,
      success: event.success,
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      cacheReadTokens: event.cacheReadTokens,
      cacheWriteTokens:
        event.cacheWriteShortTokens === null &&
        event.cacheWriteLongTokens === null
          ? null
          : (event.cacheWriteShortTokens ?? 0) +
            (event.cacheWriteLongTokens ?? 0),
      cacheWriteShortTokens: event.cacheWriteShortTokens,
      cacheWriteLongTokens: event.cacheWriteLongTokens,
      ...(event.routing?.credentialClass
        ? { credentialClass: event.routing.credentialClass }
        : {}),
      provenance: event.provenance,
      latencyMs: event.latencyMs,
      sessionId: event.sessionId,
      agentId: event.agentId,
      ...(event.clientKey ? { clientKey: event.clientKey } : {}),
      ...(event.project ? { project: event.project } : {}),
      costEstimateUsd: event.costEstimateUsd ?? this.price?.(event),
      ...promptShapeOf(event),
    };

    if (this.contentLogEnabled && this.getContent) {
      const content = this.getContent(event);
      if (content) {
        entry.content = content;
      }
    }

    // Buffered and written off the event loop (Task 113); a prune that is
    // rewriting the file is waited for, so no line is lost or interleaved.
    this.log.append(entry);
  }

  /** Write the entries accepted so far (shutdown, tests). Never rejects. */
  flush(): Promise<void> {
    return this.log.flush();
  }

  /**
   * Prune the log to a retention policy while the gateway runs (Task 85).
   * Entries finished meanwhile are held in memory and appended after the
   * rewrite, so none is lost or interleaved. A prune already running is
   * joined, not started twice. A failed prune leaves the file as it was.
   */
  prune(policy: RetentionPolicy, now?: number): Promise<PruneResult> {
    return this.log.prune(policy, now);
  }
}
