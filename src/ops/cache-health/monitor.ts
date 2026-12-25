/**
 * The gateway side of prompt-cache health (Task 118): a usage-event sink
 * that follows every session as requests finish, and tells its owner when
 * a session's cache stops being reused.
 */

import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import type { UsageEventSink } from '../../lifecycle/event-sinks.js';
import {
  CacheHealthTracker,
  cacheObservation,
  type CacheHealthReport,
  type CacheHealthSettings,
  type PromptShape,
} from './cache-health.js';

export interface CacheHealthMonitorOptions {
  settings: CacheHealthSettings;
  /** Called once each time a session's cache stops being reused. */
  onDegraded?: (report: CacheHealthReport) => void;
  /** Called when such a session reads from the cache again. */
  onRecovered?: (report: CacheHealthReport) => void;
  /** Session and model pairs remembered. */
  maxStreams?: number;
}

/** The fingerprint a request carried, if the gateway took one. */
function shapeOf(event: CanonicalUsageEvent): PromptShape | undefined {
  const raw = event.extra?.promptShape;
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const { tools, system } = raw as Record<string, unknown>;
  return {
    ...(typeof tools === 'string' ? { tools } : {}),
    ...(typeof system === 'string' ? { system } : {}),
  };
}

/** Follows cache health from the usage events of finished requests. */
export class CacheHealthMonitor implements UsageEventSink {
  readonly name = 'cache-health';
  private readonly tracker: CacheHealthTracker;

  constructor(private readonly options: CacheHealthMonitorOptions) {
    this.tracker = new CacheHealthTracker(options.settings, options.maxStreams);
  }

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    const shape = shapeOf(event);
    const observation = cacheObservation({
      timestamp: event.timestampCompleted,
      success: event.success,
      provider: event.provider,
      nativeModel: event.nativeModel,
      inputTokens: event.inputTokens,
      cacheReadTokens: event.cacheReadTokens,
      cacheWriteShortTokens: event.cacheWriteShortTokens,
      cacheWriteLongTokens: event.cacheWriteLongTokens,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(shape ? { promptShape: shape } : {}),
    });
    if (!observation) {
      return;
    }
    const update = this.tracker.observe(observation);
    if (update?.transition === 'degraded') {
      this.options.onDegraded?.(update.report);
    } else if (update?.transition === 'recovered') {
      this.options.onRecovered?.(update.report);
    }
  }

  /** The sessions active lately, as the dashboard shows them. */
  reports(now: number): CacheHealthReport[] {
    return this.tracker.reports(now);
  }
}
