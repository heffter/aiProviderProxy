/**
 * Shadow mode for dynamic routing (Task 68.2): record, once per session,
 * where dynamic routing WOULD have sent it, without moving any traffic.
 * `aipp savings` joins these records with the session's real usage.
 */

import { appendFileSync } from 'node:fs';
import type { Complexity } from './complexity.js';
import type { QualityTier } from './dynamic.js';

/** The shadow log, in the aipp data directory. */
export const SHADOW_FILE = 'dynamic-shadow.jsonl';

/** One shadow decision. */
export interface ShadowRecord {
  /** ISO time of the session's first request. */
  ts: string;
  sessionId: string;
  surface: string;
  complexity: Complexity;
  /** `provider/model` the client asked for. */
  requested: string;
  subscription: boolean;
  /** `provider/model` dynamic routing would have chosen. */
  choice: string;
  stay: boolean;
  floor: QualityTier;
  /** Window pressure; null stands for Infinity (exhausted). */
  pressure: number | null;
  window?: string;
  reason: string;
  /** The cheapest options considered, USD for this request (null: Infinity). */
  options: Array<{ id: string; usd: number | null }>;
  inputTokens: number;
  /**
   * What the classifier mode that is not in effect made of the same
   * request (Task 111), so the two can be compared before
   * `routing.classifier.mode` is switched.
   */
  classifierOther?: {
    mode: 'keywords' | 'structural';
    complexity: Complexity;
    score: number;
  };
  /**
   * Subscription downshift (Task 72): the smaller Claude model, as
   * `provider/model`, this session would move to on the same plan.
   */
  downshift?: string;
}

/** Options for {@link ShadowRecorder}. */
export interface ShadowRecorderOptions {
  file: string;
  /** How many session ids to remember before starting over. */
  maxSessions?: number;
}

/** Appends one shadow decision per session to the shadow log. */
export class ShadowRecorder {
  private readonly seen = new Set<string>();
  private readonly maxSessions: number;

  constructor(private readonly options: ShadowRecorderOptions) {
    this.maxSessions = options.maxSessions ?? 10_000;
  }

  /** Whether this session's decision was already recorded. */
  has(sessionId: string): boolean {
    return this.seen.has(sessionId);
  }

  /**
   * Append a decision. Never throws: a full disk must not fail a request.
   * A gateway restart forgets which sessions were recorded, so a session that
   * spans a restart is recorded again; the savings report keeps its first.
   */
  record(rec: ShadowRecord): void {
    if (this.seen.size >= this.maxSessions) {
      this.seen.clear();
    }
    this.seen.add(rec.sessionId);
    try {
      appendFileSync(this.options.file, `${JSON.stringify(rec)}\n`);
    } catch {
      // Best effort: shadow mode is an observation, not part of serving.
    }
  }
}

/** JSON has no Infinity: store it as null. */
export function finiteOrNull(n: number): number | null {
  return Number.isFinite(n) ? n : null;
}
