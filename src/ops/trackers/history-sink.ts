/**
 * History sink (epic AIPP-3, subtask 3.4).
 *
 * Appends one JSONL entry per logical request to history.jsonl. Request/response
 * CONTENT is optional and gated by config (contentLogEnabled): it is supplied
 * out-of-band via a getContent callback and lives ONLY in this local sink -- it
 * is never part of a canonical usage event. With content logging off, entries
 * carry metadata and token counts only.
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { UsageEventSink } from '../../lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import {
  pruneHistory,
  restrictOwnerOnly,
  type PruneResult,
  type RetentionPolicy,
} from '../content-log/retention.js';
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
  costEstimateUsd?: number;
  content?: HistoryContent;
}

export interface HistorySinkOptions {
  dir?: string;
  contentLogEnabled?: boolean;
  /** Supplies local-only content for an event when content logging is enabled. */
  getContent?: (event: CanonicalUsageEvent) => HistoryContent | undefined;
}

export class HistorySink implements UsageEventSink {
  readonly name = 'history';
  private readonly path: string;
  private readonly contentLogEnabled: boolean;
  private readonly getContent?: (
    event: CanonicalUsageEvent,
  ) => HistoryContent | undefined;
  /** Lines held back while a prune rewrites the file (Task 85). */
  private pending: string[] | undefined;
  private pruning: Promise<PruneResult> | undefined;

  constructor(options: HistorySinkOptions = {}) {
    this.path = dataFile(DATA_FILES.history, options.dir);
    this.contentLogEnabled = options.contentLogEnabled ?? false;
    this.getContent = options.getContent;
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
      costEstimateUsd: event.costEstimateUsd,
    };

    if (this.contentLogEnabled && this.getContent) {
      const content = this.getContent(event);
      if (content) {
        entry.content = content;
      }
    }

    mkdirSync(dirname(this.path), { recursive: true });
    // Restrict the log to owner-only on first creation: it may hold full prompt
    // and response content when content logging is on (NFR-PRIV-003).
    const line = `${JSON.stringify(entry)}\n`;
    if (this.pending) {
      // A prune is rewriting the file; the line is appended once it is done.
      this.pending.push(line);
      return;
    }
    const isNew = !existsSync(this.path);
    appendFileSync(this.path, line, 'utf8');
    if (isNew) {
      restrictOwnerOnly(this.path);
    }
  }

  /**
   * Prune the log to a retention policy while the gateway runs (Task 85).
   * Entries finished meanwhile are held in memory and appended after the
   * rewrite, so none is lost or interleaved. A prune already running is
   * joined, not started twice. A failed prune leaves the file as it was.
   */
  prune(policy: RetentionPolicy, now?: number): Promise<PruneResult> {
    if (this.pruning) {
      return this.pruning;
    }
    this.pending = [];
    this.pruning = (async () => {
      try {
        return await pruneHistory(this.path, policy, now);
      } finally {
        const held = this.pending ?? [];
        this.pending = undefined;
        this.pruning = undefined;
        if (held.length > 0) {
          mkdirSync(dirname(this.path), { recursive: true });
          appendFileSync(this.path, held.join(''), 'utf8');
          restrictOwnerOnly(this.path);
        }
      }
    })();
    return this.pruning;
  }
}
