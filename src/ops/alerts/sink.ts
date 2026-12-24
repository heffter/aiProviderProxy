/**
 * Anomaly-alert sink (epic AIPP-11, subtask 11.3).
 *
 * A lifecycle consumer that feeds each completed logical request to the anomaly
 * detector and fires an alert for anything it surfaces. Best-effort and
 * content-free: it reads only token counts and the cost estimate from the
 * canonical event, never prompt or response content.
 */

import type { UsageEventSink } from '../../lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import { estimateEventCost } from '../budget/budget.js';
import type { AnomalyDetector } from '../anomaly/detector.js';
import type { AlertManager } from './manager.js';
import type { PriceSource } from '../pricing/store.js';

export class AnomalyAlertSink implements UsageEventSink {
  readonly name = 'anomaly-alerts';

  constructor(
    private readonly detector: AnomalyDetector,
    private readonly alerts: AlertManager,
    /** The local price snapshot (Task 25); unpriced events are skipped. */
    private readonly pricing?: PriceSource,
  ) {}

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    // Unknown usage (Task 32) is not fed to the token and cost heuristics as
    // zero; such requests are skipped rather than distorting the baselines.
    if (event.inputTokens === null || event.outputTokens === null) {
      return;
    }
    // A plan request costs nothing per token. Priced at list price, ordinary
    // work on a subscription raised a cost warning many times a day. It still
    // counts for the rate and repetition checks.
    const costUsd =
      event.routing?.credentialClass === 'subscription'
        ? 0
        : estimateEventCost(event, this.pricing?.current());
    if (costUsd === undefined) {
      // Unpriced (Task 25): a $0 would distort the cost baselines.
      return;
    }
    const result = this.detector.recordAndAnalyze({
      model: event.nativeModel,
      tokensIn: event.inputTokens,
      tokensOut: event.outputTokens,
      cacheTokens:
        (event.cacheReadTokens ?? 0) +
        (event.cacheWriteShortTokens ?? 0) +
        (event.cacheWriteLongTokens ?? 0),
      costUsd,
    });
    for (const anomaly of result.anomalies) {
      this.alerts.fireAnomaly(anomaly);
    }
  }
}
