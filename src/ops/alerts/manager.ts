/**
 * Alert manager (epic AIPP-11, subtask 11.3; FR-IDENT-006).
 *
 * Records threshold / anomaly / breach alerts to alerts.db, with per-key
 * cooldown deduplication and optional delivery to a USER-configured webhook.
 * The only network egress is that opt-in webhook (default unset); the manager
 * never contacts any first-party endpoint. Disabled by default. Clock, database,
 * and webhook delivery are injectable for deterministic tests.
 */

import type Database from 'better-sqlite3';
import { applySqlitePragmas, migrate, openDb, pingDb } from '../sqlite.js';
import { defaultEgressFetch } from '../../net/egress.js';
import { dataFile } from '../trackers/paths.js';
import type { AnomalyDetail } from '../anomaly/detector.js';

/** A kind of alert. */
export type AlertType =
  'threshold' | 'anomaly' | 'breach' | 'subscription' | 'cache' | 'conformance';

/** Alert severity. */
export type AlertSeverity = 'info' | 'warning' | 'critical';

/** A recorded alert. */
export interface Alert {
  id: string;
  type: AlertType;
  message: string;
  severity: AlertSeverity;
  timestamp: number;
  data: Record<string, unknown>;
  delivered: boolean;
}

/** Alert manager configuration. */
export interface AlertsConfig {
  enabled: boolean;
  /** Opt-in user webhook; the only egress. Unset means no delivery. */
  webhookUrl?: string;
  /** Per-key dedup cooldown in ms. */
  cooldownMs: number;
  /** Maximum retained alerts. */
  maxHistory: number;
  /** Days an alert is kept; older ones are removed on open. Default 7. */
  retentionDays?: number;
}

/** Days an alert is kept when the configuration does not say. */
export const DEFAULT_ALERT_RETENTION_DAYS = 7;

/** The default alerts configuration (disabled). */
export const DEFAULT_ALERTS_CONFIG: AlertsConfig = {
  enabled: false,
  cooldownMs: 300_000,
  maxHistory: 500,
};

/** Delivers an alert payload to a webhook URL. */
export type WebhookDeliver = (url: string, payload: unknown) => Promise<void>;

/**
 * Default delivery through the guarded egress fetch (Task 30): no private
 * destination, no redirects. The runtime injects a delivery bound to the
 * config's allowlist instead.
 */
const defaultDeliver: WebhookDeliver = async (url, payload) => {
  const res = await defaultEgressFetch()(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  await res.body?.cancel();
};

export interface AlertManagerOptions {
  dir?: string;
  database?: Database.Database;
  now?: () => number;
  /** Webhook delivery (injected in tests); defaults to a fetch POST. */
  deliver?: WebhookDeliver;
  /** Told of every alert that is raised, after it is stored. */
  onAlert?: (alert: Alert) => void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  severity TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  data TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alerts(timestamp);`;

export class AlertManager {
  private config: AlertsConfig;
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly deliver: WebhookDeliver;
  private readonly onAlert: AlertManagerOptions['onAlert'];
  private readonly dedup = new Map<string, number>();
  private counter = 0;

  constructor(
    config: AlertsConfig = DEFAULT_ALERTS_CONFIG,
    options: AlertManagerOptions = {},
  ) {
    this.config = config;
    this.now = options.now ?? Date.now;
    this.deliver = options.deliver ?? defaultDeliver;
    this.onAlert = options.onAlert;
    this.db = options.database
      ? applySqlitePragmas(options.database)
      : openDb(dataFile('alerts.db', options.dir));
    migrate(this.db, 'alerts', [
      { name: 'alerts tables', up: (db) => db.exec(SCHEMA) },
    ]);
    // Prune alerts past the retention on open.
    const days = config.retentionDays ?? DEFAULT_ALERT_RETENTION_DAYS;
    this.db
      .prepare('DELETE FROM alerts WHERE timestamp < ?')
      .run(this.now() - days * 24 * 60 * 60 * 1000);
  }

  updateConfig(config: AlertsConfig): void {
    this.config = config;
  }

  getConfig(): AlertsConfig {
    return { ...this.config };
  }

  /** Fire a budget-threshold alert (percent of a limit crossed). */
  fireThreshold(
    threshold: number,
    currentPercent: number,
    currentSpend: number,
    limit: number,
    period: 'daily' | 'monthly' = 'daily',
  ): Alert | null {
    const about = `threshold:${period === 'daily' ? '' : 'monthly:'}${threshold}`;
    if (!this.config.enabled || this.isDuplicate(about)) {
      return null;
    }
    const severity: AlertSeverity =
      threshold >= 95 ? 'critical' : threshold >= 80 ? 'warning' : 'info';
    return this.createAlert(
      'threshold',
      `${period === 'daily' ? 'Budget' : 'Monthly budget'} ${threshold}% threshold crossed (${currentPercent.toFixed(1)}% used: $${currentSpend.toFixed(2)} / $${limit})`,
      severity,
      { threshold, currentPercent, currentSpend, limit, period },
    );
  }

  /** Fire an anomaly alert from a detector result. */
  fireAnomaly(anomaly: AnomalyDetail): Alert | null {
    if (!this.config.enabled || this.isDuplicate(`anomaly:${anomaly.type}`)) {
      return null;
    }
    return this.createAlert(
      'anomaly',
      `Anomaly detected: ${anomaly.message}`,
      anomaly.severity === 'critical' ? 'critical' : 'warning',
      { anomalyType: anomaly.type, ...anomaly.data },
    );
  }

  /**
   * Fire a subscription-window alert (Task 67): a plan window crossed a
   * threshold. The caller raises each window, threshold and reset once, so
   * the dedup key includes the reset: a new window is a new alert.
   */
  fireSubscriptionWindow(a: {
    account: string;
    provider?: string;
    window: string;
    threshold: number;
    utilization: number;
    resetsAt?: number;
  }): Alert | null {
    const key = `subscription:${a.account}:${a.window}:${a.threshold}:${a.resetsAt ?? 0}`;
    if (!this.config.enabled || this.isDuplicate(key)) {
      return null;
    }
    const severity: AlertSeverity =
      a.threshold >= 95 ? 'critical' : a.threshold >= 80 ? 'warning' : 'info';
    const reset =
      a.resetsAt !== undefined
        ? `; resets ${new Date(a.resetsAt).toISOString()}`
        : '';
    return this.createAlert(
      'subscription',
      `Subscription ${a.provider ? `(${a.provider}) ` : ''}${a.window} window at ${Math.round(a.utilization * 100)}% (threshold ${a.threshold}%)${reset}`,
      severity,
      { ...a },
    );
  }

  /**
   * Fire a cache-health alert (Task 118): a session's prompt cache stopped
   * being reused. The caller raises it once per episode; the session and
   * model are in the dedup key, so two sessions alert separately.
   */
  fireCacheHealth(a: {
    sessionId: string;
    model: string;
    readShare: number;
    requests: number;
    rewrittenTokens: number;
    message: string;
  }): Alert | null {
    const key = `cache:${a.sessionId}:${a.model}`;
    if (!this.config.enabled || this.isDuplicate(key)) {
      return null;
    }
    const { message, ...data } = a;
    return this.createAlert('cache', message, 'warning', data);
  }

  /**
   * Fire a per-provider budget alert (Task 77). The tracker raises each
   * provider, period and threshold once; the period is in the dedup key, so
   * a new period alerts again.
   */
  /**
   * A conformance check that passed before and fails now, or fails the
   * first time it is seen (Task 124). One alert per model and check within
   * the cooldown.
   */
  fireConformance(a: {
    model: string;
    check: string;
    kind: string;
    detail: string;
  }): Alert | null {
    const key = `conformance:${a.model}:${a.check}`;
    if (!this.config.enabled || this.isDuplicate(key)) {
      return null;
    }
    return this.createAlert(
      'conformance',
      `Conformance: ${a.model} fails the ${a.check} check (${a.detail})`,
      'warning',
      { ...a },
    );
  }

  fireProviderLimit(a: {
    provider: string;
    threshold: number;
    spendUsd: number;
    budgetUsd: number;
    period: string;
    periodKey: string;
  }): Alert | null {
    const key = `provider:${a.provider}:${a.periodKey}:${a.threshold}`;
    if (!this.config.enabled || this.isDuplicate(key)) {
      return null;
    }
    const severity: AlertSeverity =
      a.threshold >= 95 ? 'critical' : a.threshold >= 80 ? 'warning' : 'info';
    return this.createAlert(
      'threshold',
      `Provider ${a.provider} at ${a.threshold}% of its ${a.period} budget ($${a.spendUsd.toFixed(2)} / $${a.budgetUsd})`,
      severity,
      { ...a },
    );
  }

  /** Fire a budget-breach alert (a limit was exceeded). */
  fireBreach(
    breachType: string,
    currentSpend: number,
    limit: number,
  ): Alert | null {
    if (!this.config.enabled || this.isDuplicate(`breach:${breachType}`)) {
      return null;
    }
    return this.createAlert(
      'breach',
      `Budget breach: ${breachType} limit exceeded ($${currentSpend.toFixed(2)} / $${limit})`,
      'critical',
      { breachType, currentSpend, limit },
    );
  }

  /** The most recent alerts, newest first. */
  getRecent(limit = 20): Alert[] {
    const rows = this.db
      .prepare(
        `SELECT id, type, message, severity, timestamp, data, delivered
         FROM alerts ORDER BY timestamp DESC, id DESC LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      type: string;
      message: string;
      severity: string;
      timestamp: number;
      data: string;
      delivered: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      type: r.type as AlertType,
      message: r.message,
      severity: r.severity as AlertSeverity,
      timestamp: r.timestamp,
      data: JSON.parse(r.data) as Record<string, unknown>,
      delivered: r.delivered === 1,
    }));
  }

  /** Alert counts by type. */
  getCounts(): Record<AlertType, number> {
    const counts: Record<AlertType, number> = {
      threshold: 0,
      anomaly: 0,
      breach: 0,
      subscription: 0,
      cache: 0,
      conformance: 0,
    };
    const rows = this.db
      .prepare('SELECT type, COUNT(*) AS c FROM alerts GROUP BY type')
      .all() as Array<{ type: string; c: number }>;
    for (const r of rows) {
      if (r.type in counts) {
        counts[r.type as AlertType] = r.c;
      }
    }
    return counts;
  }

  /** Throws unless the database answers a query (readiness, Task 115). */
  ping(): void {
    pingDb(this.db);
  }

  close(): void {
    this.db.close();
  }

  private isDuplicate(key: string): boolean {
    const last = this.dedup.get(key);
    const nowMs = this.now();
    if (last !== undefined && nowMs - last < this.config.cooldownMs) {
      return true;
    }
    this.dedup.set(key, nowMs);
    return false;
  }

  private createAlert(
    type: AlertType,
    message: string,
    severity: AlertSeverity,
    data: Record<string, unknown>,
  ): Alert {
    const ts = this.now();
    const alert: Alert = {
      id: `alert-${(this.counter += 1)}-${ts}`,
      type,
      message,
      severity,
      timestamp: ts,
      data,
      delivered: false,
    };
    this.store(alert);
    this.sendWebhook(alert);
    this.onAlert?.(alert);
    return alert;
  }

  private store(alert: Alert): void {
    this.db
      .prepare(
        `INSERT INTO alerts (id, type, message, severity, timestamp, data, delivered)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        alert.id,
        alert.type,
        alert.message,
        alert.severity,
        alert.timestamp,
        JSON.stringify(alert.data),
        alert.delivered ? 1 : 0,
      );
    const { c } = this.db.prepare('SELECT COUNT(*) AS c FROM alerts').get() as {
      c: number;
    };
    if (c > this.config.maxHistory) {
      this.db
        .prepare(
          `DELETE FROM alerts WHERE id IN (
             SELECT id FROM alerts ORDER BY timestamp ASC LIMIT ?
           )`,
        )
        .run(c - this.config.maxHistory);
    }
  }

  private sendWebhook(alert: Alert): void {
    if (!this.config.webhookUrl) {
      return;
    }
    const payload = {
      source: 'aiproviderproxy',
      alert: {
        id: alert.id,
        type: alert.type,
        message: alert.message,
        severity: alert.severity,
        timestamp: new Date(alert.timestamp).toISOString(),
        data: alert.data,
      },
    };
    // Fire and forget: delivery failure must never affect the request path.
    void this.deliver(this.config.webhookUrl, payload)
      .then(() => {
        try {
          this.db
            .prepare('UPDATE alerts SET delivered = 1 WHERE id = ?')
            .run(alert.id);
        } catch {
          // best-effort delivery flag
        }
      })
      .catch(() => {
        // non-fatal
      });
  }
}
