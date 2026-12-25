/**
 * Live overflow state (Task 73, D-012 amendment of 2026-12-16).
 *
 * In live mode a canary share of new subscription sessions may move, once at
 * their start, to a cheaper adequate model on aipp's own key. This module
 * holds what that needs besides the routing decision itself:
 *
 * - {@link canaryBucket} / {@link inCanary}: a stable per-session bucket, so a
 *   session is in or out of the canary for its whole life.
 * - {@link OverflowDecisionStore}: the decision per session and requested
 *   model, kept on disk so a gateway restart never re-decides a session and
 *   moves it mid-way (the owner's rule: decided once, never moved mid-session).
 * - {@link OverflowSpend}: a usage sink counting only overflow spend per UTC
 *   month, for the overflow cap (`routing.dynamic.overflowMonthlyUsd`).
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import {
  DEFAULT_RESERVATION_TTL_MS,
  Reservations,
  costOrHeld,
} from '../ops/budget/reservations.js';
import { setAside } from '../ops/trackers/damaged.js';
import type { UsageEventSink } from '../lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../lifecycle/usage-event.js';

/** Decisions per session, appended one JSON line each, under the aipp home. */
export const OVERFLOW_DECISIONS_FILE = 'dynamic-live.jsonl';

/** Overflow spend per UTC month, under the aipp home. */
export const OVERFLOW_SPEND_FILE = 'overflow-spend.json';

/**
 * Requests asking for fewer output tokens than this are Claude Code's own
 * probes (quota and connectivity checks with `max_tokens` 1), not turns of a
 * session (Task 71.5). Overflow never decides on, or moves, one.
 */
export const PROBE_MAX_TOKENS = 256;

/**
 * How long a session's decision is kept (default 7 days). Longer than the
 * session-binding idle time on purpose: a Claude Code session resumed the
 * next day must keep its model, or it would move mid-session.
 */
export const DEFAULT_DECISION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Most decisions held in memory; the oldest go first. */
export const DEFAULT_MAX_DECISIONS = 10_000;

/** Months of overflow spend kept in the spend file. */
const KEEP_MONTHS = 3;

/**
 * A session's stable bucket, 0..99: the first 4 bytes of the SHA-256 of its
 * id, modulo 100.
 */
export function canaryBucket(sessionId: string): number {
  const digest = createHash('sha256').update(sessionId).digest();
  return digest.readUInt32BE(0) % 100;
}

/** Whether a session is in a canary of `percent` (0..100) of sessions. */
export function inCanary(sessionId: string, percent: number): boolean {
  return canaryBucket(sessionId) < percent;
}

/**
 * What live overflow decided for a session and requested model:
 * - `moved`: it runs on `choice`, on aipp's key;
 * - `stayed`: dynamic routing kept the subscription (still the cheapest);
 * - `control`: outside the canary, never considered;
 * - `cap`: would have moved, but the overflow cap was reached;
 * - `guard`: would have moved, but the chosen model cannot continue the
 *   conversation's provider-bound state (a resumed session).
 */
export type OverflowOutcome = 'moved' | 'stayed' | 'control' | 'cap' | 'guard';

/** One decision, as stored and as read back. */
export interface OverflowDecision {
  ts: string;
  sessionId: string;
  /** The planned `provider/model` the client's request named. */
  requested: string;
  outcome: OverflowOutcome;
  /** The `provider/model` a moved session runs on. */
  choice?: string;
  complexity?: string;
  /** Subscription pressure when decided (0..1; null when exhausted). */
  pressure?: number | null;
  reason?: string;
}

/** Options for {@link OverflowDecisionStore}. */
export interface OverflowDecisionStoreOptions {
  /** The JSONL file; none keeps decisions in memory only (tests). */
  file?: string;
  /** Defaults to {@link DEFAULT_DECISION_RETENTION_MS}. */
  retentionMs?: number;
  /** Defaults to {@link DEFAULT_MAX_DECISIONS}. */
  maxEntries?: number;
  now?: () => number;
  /**
   * Read the file without compacting it or writing to it: for a reader such
   * as `aipp overflow` while the gateway owns the file.
   */
  readOnly?: boolean;
}

const OUTCOMES = new Set<OverflowOutcome>([
  'moved',
  'stayed',
  'control',
  'cap',
  'guard',
]);

function isDecision(v: unknown): v is OverflowDecision {
  const d = v as Partial<OverflowDecision> | null;
  return (
    d !== null &&
    typeof d === 'object' &&
    typeof d.ts === 'string' &&
    typeof d.sessionId === 'string' &&
    typeof d.requested === 'string' &&
    typeof d.outcome === 'string' &&
    OUTCOMES.has(d.outcome) &&
    (d.outcome !== 'moved' || typeof d.choice === 'string')
  );
}

/**
 * Live overflow decisions, one per session and requested model. Loaded from
 * the file at start (entries within the retention), compacted, then appended
 * to. Never throws: a broken file starts empty, a failed write keeps memory.
 */
export class OverflowDecisionStore {
  private readonly entries = new Map<string, OverflowDecision>();
  private readonly now: () => number;
  private readonly retentionMs: number;
  private readonly maxEntries: number;

  constructor(private readonly options: OverflowDecisionStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.retentionMs = options.retentionMs ?? DEFAULT_DECISION_RETENTION_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_DECISIONS;
    this.load();
  }

  /** The key of a session and requested model. */
  static key(sessionId: string, requested: string): string {
    return `${sessionId}\u0000${requested}`;
  }

  /** The decision for a session and requested model, if still kept. */
  get(sessionId: string, requested: string): OverflowDecision | undefined {
    const key = OverflowDecisionStore.key(sessionId, requested);
    const d = this.entries.get(key);
    if (d && this.expired(d)) {
      this.entries.delete(key);
      return undefined;
    }
    return d;
  }

  /** Record a decision (memory and file). */
  set(decision: OverflowDecision): void {
    this.put(decision);
    const file = this.options.file;
    if (!file || this.options.readOnly) {
      return;
    }
    try {
      appendFileSync(file, `${JSON.stringify(decision)}\n`);
    } catch {
      // The decision holds in memory; only a restart could lose it.
    }
  }

  /** Every kept decision, oldest first. */
  all(): OverflowDecision[] {
    return [...this.entries.values()].filter((d) => !this.expired(d));
  }

  private put(decision: OverflowDecision): void {
    const key = OverflowDecisionStore.key(
      decision.sessionId,
      decision.requested,
    );
    this.entries.delete(key);
    this.entries.set(key, decision);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private expired(d: OverflowDecision): boolean {
    const at = Date.parse(d.ts);
    return !Number.isFinite(at) || this.now() - at > this.retentionMs;
  }

  private load(): void {
    const file = this.options.file;
    if (!file || !existsSync(file)) {
      return;
    }
    try {
      for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (line.trim().length === 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue; // a torn last line from a crash
        }
        if (isDecision(parsed) && !this.expired(parsed)) {
          this.put(parsed);
        }
      }
      if (this.options.readOnly) {
        return;
      }
      // Compact: only the kept decisions, written atomically.
      const tmp = `${file}.tmp`;
      writeFileSync(
        tmp,
        [...this.entries.values()]
          .map((d) => `${JSON.stringify(d)}\n`)
          .join(''),
      );
      renameSync(tmp, file);
    } catch {
      // An unreadable file must not stop the gateway.
    }
  }
}

/** The UTC calendar month of an epoch-millis time, `YYYY-MM`. */
export function monthKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

/** Options for {@link OverflowSpend}. */
export interface OverflowSpendOptions {
  /** Told when the spend file is damaged. */
  warn?: (message: string) => void;
  /** The JSON file; none keeps spend in memory only (tests). */
  file?: string;
  /** Prices an event in USD; undefined when it cannot be priced. */
  price: (event: CanonicalUsageEvent) => number | undefined;
  /**
   * The worst-case cost of a hop about to be sent (Task 102), for its
   * reservation against the cap; undefined when it cannot be priced.
   */
  estimate?: (hop: {
    provider: string;
    model: string;
    body: unknown;
  }) => number | undefined;
  /**
   * A reservation whose attempt never reported back is dropped after this
   * long. Default {@link DEFAULT_OVERFLOW_RESERVATION_TTL_MS}.
   */
  reservationTtlMs?: number;
  now?: () => number;
}

/**
 * How long an overflow reservation may stay open (Task 102). Every attempt
 * ends in a usage event that closes its reservation; this bounds the damage
 * of one that does not. Thirty minutes is longer than any request lives.
 */
export const DEFAULT_OVERFLOW_RESERVATION_TTL_MS = DEFAULT_RESERVATION_TTL_MS;

/** The cap has one owner: all overflow together. */
const OVERFLOW_OWNER = 'overflow';

/**
 * Counts overflow spend (attempts marked `fallbackTrigger: 'overflow'` on a
 * key other than the subscription) per UTC month. Each attempt fires exactly
 * one of the two final events, so each upstream call counts once. An attempt
 * that ended without usage counts at its reservation (Task 143); an event that
 * cannot be priced is not counted.
 *
 * A hop about to be sent reserves its estimated cost (Task 102), and
 * {@link spent} includes the open reservations. Before, the cap was compared
 * with booked spend only, so any number of requests in flight at once could
 * each see room under the cap and together pass it. Reservations live in
 * memory: they belong to requests of this process and end with it.
 */
export class OverflowSpend implements UsageEventSink {
  readonly name = 'overflow-spend';
  /** Spend writes are never dropped: a lost event would under-count the cap. */
  readonly lossless = true;
  private readonly now: () => number;
  private readonly months: Record<string, number>;
  private readonly reservations: Reservations;

  constructor(private readonly options: OverflowSpendOptions) {
    this.now = options.now ?? Date.now;
    this.reservations = new Reservations(this.now, options.reservationTtlMs);
    this.months = this.read();
  }

  /**
   * Reserve an overflow hop's estimated cost against `capUsd`, or refuse it
   * when booked spend plus open reservations has reached the cap. A soft
   * limit, like the budget's: the hop that crosses the cap is still
   * admitted, the next one is not. Checking and reserving are one
   * synchronous step, so two requests cannot both take the last room.
   *
   * @returns False when the hop must not be sent.
   */
  tryReserve(
    attemptId: string,
    hop: { provider: string; model: string; body: unknown },
    capUsd: number,
  ): boolean {
    if (this.spent() >= capUsd) {
      return false;
    }
    let usd: number | undefined;
    try {
      usd = this.options.estimate?.(hop);
    } catch {
      usd = undefined;
    }
    this.reservations.hold(attemptId, OVERFLOW_OWNER, usd);
    return true;
  }

  /** Drop the reservation of a hop that was not sent after all. */
  release(attemptId: string): void {
    this.reservations.release(attemptId);
  }

  /** USD held by open reservations; stale ones are dropped first. */
  reserved(): number {
    return this.reservations.held(OVERFLOW_OWNER);
  }

  onAttemptFinal(event: CanonicalUsageEvent): void {
    this.record(event);
  }

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    this.record(event);
  }

  /** Book one finished attempt if it was overflow. Never throws. */
  record(event: CanonicalUsageEvent): void {
    try {
      // The attempt is over: its real cost is booked below, or what was
      // reserved for it when the provider never said (Task 143).
      const held = this.reservations.release(event.attemptId);
      if (
        event.routing.fallbackTrigger !== 'overflow' ||
        event.routing.credentialClass === 'subscription'
      ) {
        return;
      }
      const usd = costOrHeld(event, this.options.price(event), held);
      if (usd === undefined || !(usd > 0)) {
        return;
      }
      const key = monthKey(this.now());
      this.months[key] = (this.months[key] ?? 0) + usd;
      this.persist();
    } catch {
      // Accounting must never fail the request that produced the event.
    }
  }

  /**
   * USD of overflow in the current UTC month: booked spend plus what the
   * requests in flight have reserved.
   */
  spent(): number {
    return this.booked() + this.reserved();
  }

  /** USD of overflow booked in the current UTC month. */
  booked(): number {
    return this.months[monthKey(this.now())] ?? 0;
  }

  private read(): Record<string, number> {
    const file = this.options.file;
    if (!file || !existsSync(file)) {
      return {};
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        months?: Record<string, unknown>;
      };
      return Object.fromEntries(
        Object.entries(parsed.months ?? {}).filter(
          (e): e is [string, number] =>
            typeof e[1] === 'number' && Number.isFinite(e[1]),
        ),
      );
    } catch {
      // A torn or hand-edited file must not stop the gateway; spend restarts.
      this.options.warn?.(
        setAside(file, "This month's overflow spend starts from $0."),
      );
      return {};
    }
  }

  private persist(): void {
    const file = this.options.file;
    if (!file) {
      return;
    }
    const keep = Object.keys(this.months).sort().slice(-KEEP_MONTHS);
    for (const k of Object.keys(this.months)) {
      if (!keep.includes(k)) delete this.months[k];
    }
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ months: this.months }, null, 2)}\n`);
    renameSync(tmp, file);
  }
}
