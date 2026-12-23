/**
 * Routing-log sink (epic AIPP-3, subtask 3.4; wired for cascade in AIPP-10, 10.2).
 *
 * Appends one JSONL v2 record per attempt to routing-log.jsonl. Records carry
 * attempt-linkage fields (logicalRequestId, attemptId, attemptIndex, fallbackFrom,
 * fallbackTrigger) so cascade hops correlate as structured attempts rather than
 * console logs. Superseded fallback attempts arrive as attempt-final events; the
 * winning (or final-error) attempt arrives as the logical-request event -- both
 * are recorded, so the log holds exactly one record per attempt. Content never
 * appears here.
 */

import type { UsageEventSink } from '../../lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import { JsonlLog } from '../logfile/jsonl-log.js';
import { dataFile, DATA_FILES } from './paths.js';

/** A single routing-log v2 record. */
export interface RoutingLogRecord {
  schemaVersion: 2;
  timestamp: string;
  logicalRequestId: string;
  attemptId: string;
  attemptIndex: number;
  provider: string;
  requestedModel: string;
  routedModel: string;
  nativeModel: string;
  outcome: string;
  success: boolean;
  httpStatus?: number;
  latencyMs: number;
  fallbackFrom?: string;
  fallbackTrigger?: string;
  policy?: string;
  reason?: string; /** Hops skipped by eligibility before this attempt (Task 34; additive). */
  eligibilityExclusions?: string[];
}

export interface RoutingLogSinkOptions {
  dir?: string;
  /** Time a record waits in memory before it is written, ms (Task 113). */
  flushIntervalMs?: number;
  /** Told when the log cannot be written. */
  onError?: (message: string) => void;
}

/** Serialize a canonical event into a routing-log record (allowlist copy). */
export function toRoutingLogRecord(
  event: CanonicalUsageEvent,
): RoutingLogRecord {
  return {
    schemaVersion: 2,
    timestamp: event.timestampCompleted,
    logicalRequestId: event.logicalRequestId,
    attemptId: event.attemptId,
    attemptIndex: event.routing.attemptIndex,
    provider: event.provider,
    requestedModel: event.requestedModel,
    routedModel: event.routedModel,
    nativeModel: event.nativeModel,
    outcome: event.outcome,
    success: event.success,
    httpStatus: event.httpStatus,
    latencyMs: event.latencyMs,
    fallbackFrom: event.routing.fallbackFrom,
    fallbackTrigger: event.routing.fallbackTrigger,
    policy: event.routing.policy,
    reason: event.routing.reason,
    ...(event.routing.eligibilityExclusions?.length
      ? { eligibilityExclusions: event.routing.eligibilityExclusions }
      : {}),
  };
}

export class RoutingLogSink implements UsageEventSink {
  readonly name = 'routing-log';
  /** The log file, for retention (Task 113). */
  readonly log: JsonlLog;

  constructor(options: RoutingLogSinkOptions = {}) {
    this.log = new JsonlLog({
      file: dataFile(DATA_FILES.routingLog, options.dir),
      ...(options.flushIntervalMs !== undefined
        ? { flushIntervalMs: options.flushIntervalMs }
        : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    });
  }

  private append(event: CanonicalUsageEvent): void {
    this.log.append(toRoutingLogRecord(event));
  }

  /** Write the records accepted so far (shutdown, tests). Never rejects. */
  flush(): Promise<void> {
    return this.log.flush();
  }

  /** A superseded fallback hop. */
  onAttemptFinal(event: CanonicalUsageEvent): void {
    this.append(event);
  }

  /** The winning (or final-error) attempt of a logical request. */
  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    this.append(event);
  }
}
