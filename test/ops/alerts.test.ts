/**
 * Alert manager + anomaly-alert sink tests (epic AIPP-11, subtask 11.3).
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  AlertManager,
  AnomalyAlertSink,
  type AlertsConfig,
} from '../../src/ops/alerts/index.js';
import { AnomalyDetector } from '../../src/ops/anomaly/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

const T0 = Date.parse('2026-07-26T12:00:00.000Z');

function config(over: Partial<AlertsConfig> = {}): AlertsConfig {
  return { enabled: true, cooldownMs: 300_000, maxHistory: 500, ...over };
}

function manager(
  cfg: AlertsConfig,
  clock = { t: T0 },
  deliver?: (u: string, p: unknown) => Promise<void>,
) {
  return new AlertManager(cfg, {
    database: new Database(':memory:'),
    now: () => clock.t,
    deliver,
  });
}

describe('AlertManager', () => {
  it('does nothing when disabled', () => {
    const m = manager(config({ enabled: false }));
    expect(m.fireThreshold(80, 82, 8, 10)).toBeNull();
    expect(m.getRecent()).toEqual([]);
  });

  it('records threshold, anomaly, and breach alerts', () => {
    const m = manager(config());
    m.fireThreshold(95, 96, 9.6, 10);
    m.fireBreach('daily', 11, 10);
    m.fireAnomaly({
      type: 'token_explosion',
      message: 'boom',
      severity: 'critical',
      data: {},
    });
    expect(m.getCounts()).toEqual({
      threshold: 1,
      anomaly: 1,
      breach: 1,
      subscription: 0,
      cache: 0,
      conformance: 0,
    });
    expect(m.getRecent()[0].type).toBe('anomaly'); // newest first
  });

  it('records provider budget alerts, one per period and threshold (Task 77)', () => {
    const m = manager(config());
    const a = {
      provider: 'zai',
      threshold: 80,
      spendUsd: 8.5,
      budgetUsd: 10,
      period: '1mo',
      periodKey: '2026-12',
    };
    const first = m.fireProviderLimit(a);
    expect(first?.severity).toBe('warning');
    expect(first?.message).toBe(
      'Provider zai at 80% of its 1mo budget ($8.50 / $10)',
    );
    expect(m.fireProviderLimit(a)).toBeNull();
    expect(m.fireProviderLimit({ ...a, periodKey: '2027-01' })).not.toBeNull();
    expect(m.fireProviderLimit({ ...a, provider: 'deepseek' })).not.toBeNull();
  });

  it('records subscription-window alerts, one per window reset (Task 67)', () => {
    const m = manager(config());
    const a = {
      account: 'acct',
      window: '7d',
      threshold: 95,
      utilization: 0.96,
      resetsAt: Date.parse('2026-12-14T09:00:00.000Z'),
    };
    const first = m.fireSubscriptionWindow(a);
    expect(first?.severity).toBe('critical');
    expect(first?.message).toBe(
      'Subscription 7d window at 96% (threshold 95%); resets 2026-12-14T09:00:00.000Z',
    );
    // Same window: deduplicated. A new window (new reset) alerts again,
    // even within the cooldown.
    expect(m.fireSubscriptionWindow(a)).toBeNull();
    expect(
      m.fireSubscriptionWindow({ ...a, resetsAt: a.resetsAt + 604_800_000 }),
    ).not.toBeNull();
    expect(
      m.fireSubscriptionWindow({
        account: 'acct',
        window: '5h',
        threshold: 80,
        utilization: 0.8,
      })?.severity,
    ).toBe('warning');
    expect(
      m.fireSubscriptionWindow({ ...a, account: 'cx', provider: 'openai' })
        ?.message,
    ).toBe(
      'Subscription (openai) 7d window at 96% (threshold 95%); resets 2026-12-14T09:00:00.000Z',
    );
    expect(m.getCounts().subscription).toBe(4);
  });

  it('deduplicates a repeat within the cooldown, then fires after it', () => {
    const clock = { t: T0 };
    const m = manager(config({ cooldownMs: 1000 }), clock);
    expect(m.fireThreshold(80, 82, 8, 10)).not.toBeNull();
    expect(m.fireThreshold(80, 83, 8.3, 10)).toBeNull(); // within cooldown
    clock.t = T0 + 1001;
    expect(m.fireThreshold(80, 84, 8.4, 10)).not.toBeNull();
  });

  it('delivers to a configured webhook (opt-in egress)', async () => {
    const calls: Array<{ url: string; payload: unknown }> = [];
    const m = manager(
      config({ webhookUrl: 'https://hook.example/alerts' }),
      { t: T0 },
      async (url, payload) => {
        calls.push({ url, payload });
      },
    );
    m.fireBreach('daily', 11, 10);
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://hook.example/alerts');
    expect((calls[0].payload as { source: string }).source).toBe(
      'aiproviderproxy',
    );
  });

  it('does not deliver when no webhook is configured', async () => {
    let delivered = false;
    const m = manager(config(), { t: T0 }, async () => {
      delivered = true;
    });
    m.fireBreach('daily', 11, 10);
    await new Promise((r) => setImmediate(r));
    expect(delivered).toBe(false);
  });
});

describe('alert retention (Task 113)', () => {
  const DAY = 86_400_000;
  const reopenAfter = (days: number, cfg: AlertsConfig): number => {
    const database = new Database(':memory:');
    const first = new AlertManager(config(), { database, now: () => T0 });
    first.fireBreach('daily', 12, 10);
    expect(first.getRecent()).toHaveLength(1);
    // Opened again later on the same store: old alerts are pruned on open.
    const later = new AlertManager(cfg, {
      database,
      now: () => T0 + days * DAY,
    });
    return later.getRecent().length;
  };

  it('keeps an alert for seven days by default', () => {
    expect(reopenAfter(6, config())).toBe(1);
    expect(reopenAfter(8, config())).toBe(0);
  });

  it('keeps it for the configured number of days', () => {
    expect(reopenAfter(8, config({ retentionDays: 30 }))).toBe(1);
    expect(reopenAfter(31, config({ retentionDays: 30 }))).toBe(0);
    expect(reopenAfter(2, config({ retentionDays: 1 }))).toBe(0);
  });
});

describe('AnomalyAlertSink', () => {
  it('counts the cached prompt when it compares requests (Task 113)', () => {
    const clock = { t: T0 };
    const detector = new AnomalyDetector(
      {
        enabled: true,
        velocityThreshold: 1000,
        tokenExplosionUsd: 1000,
        repetitionThreshold: 5,
        windowMs: 300_000,
      },
      { now: () => clock.t },
    );
    const alerts = manager(config({ cooldownMs: 0 }));
    const sink = new AnomalyAlertSink(detector, alerts);
    const turn = (cacheRead: number, shortWrite: number, longWrite: number) =>
      sink.onLogicalRequestFinal({
        nativeModel: 'claude-opus-4-6',
        inputTokens: 3,
        outputTokens: 20,
        cacheReadTokens: cacheRead,
        cacheWriteShortTokens: shortWrite,
        cacheWriteLongTokens: longWrite,
        costEstimateUsd: 0.01,
      } as unknown as CanonicalUsageEvent);
    // Six turns of one growing conversation: no loop.
    for (let i = 0; i < 6; i++) {
      turn(10_000 + i * 700, 300, 400);
    }
    expect(alerts.getCounts().anomaly).toBe(0);
    // Five identical requests: a loop.
    for (let i = 0; i < 5; i++) {
      turn(50_000, 0, 0);
    }
    expect(alerts.getCounts().anomaly).toBeGreaterThan(0);
  });

  it('counts a plan request for its rate, not for money', () => {
    const run = (credentialClass: string, each: (i: number) => object) => {
      const clock = { t: T0 };
      const detector = new AnomalyDetector(
        {
          enabled: true,
          velocityThreshold: 1000,
          tokenExplosionUsd: 5,
          repetitionThreshold: 12,
          windowMs: 300_000,
        },
        { now: () => clock.t },
      );
      const alerts = manager(config({ cooldownMs: 0 }), clock);
      const sink = new AnomalyAlertSink(detector, alerts);
      for (let i = 0; i < 12; i++) {
        clock.t += 1000;
        sink.onLogicalRequestFinal({
          nativeModel: 'claude-opus-5-5',
          inputTokens: 1000 * i,
          outputTokens: 1,
          costEstimateUsd: i < 6 ? 0.01 : 6,
          routing: { credentialClass },
          ...each(i),
        } as unknown as CanonicalUsageEvent);
      }
      return new Set(alerts.getRecent(50).map((a) => a.data.anomalyType));
    };
    expect(run('configured', () => ({}))).toEqual(
      new Set(['token_explosion', 'cost_acceleration']),
    );
    expect(run('subscription', () => ({}))).toEqual(new Set());
    // A loop on the plan is still noticed.
    expect(run('subscription', () => ({ inputTokens: 0 }))).toEqual(
      new Set(['repetition']),
    );
  });

  it('fires an alert for an anomaly surfaced by a completed request', () => {
    const clock = { t: T0 };
    const detector = new AnomalyDetector(
      {
        enabled: true,
        velocityThreshold: 100,
        tokenExplosionUsd: 1,
        repetitionThreshold: 100,
        windowMs: 300_000,
      },
      { now: () => clock.t },
    );
    const alerts = manager(config());
    const sink = new AnomalyAlertSink(detector, alerts);
    sink.onLogicalRequestFinal({
      nativeModel: 'claude-opus-4-6',
      inputTokens: 1,
      outputTokens: 1,
      costEstimateUsd: 9.99, // over the $1 token-explosion threshold
    } as unknown as CanonicalUsageEvent);
    expect(alerts.getCounts().anomaly).toBe(1);
  });
});
