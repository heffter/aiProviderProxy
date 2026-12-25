/**
 * Per-provider limits (Task 77): budget per period, rpm/tpm, model list,
 * threshold alerts, persistence, and what never counts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ProviderLimitTracker,
  modelAllowed,
  periodDays,
  type ProviderLimitAlert,
  type ProviderLimits,
} from '../../src/ops/limits/provider-limits.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const DAY = 86_400_000;

function event(
  provider: string,
  over: {
    usd?: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    credentialClass?: 'subscription' | 'client' | 'configured';
  } = {},
): CanonicalUsageEvent {
  return {
    provider,
    inputTokens: over.input ?? 100,
    outputTokens: over.output ?? 10,
    cacheReadTokens: over.cacheRead ?? 0,
    cacheWriteShortTokens: 0,
    cacheWriteLongTokens: 0,
    costEstimateUsd: over.usd,
    routing: {
      attemptIndex: 0,
      credentialClass: over.credentialClass ?? 'configured',
    },
  } as unknown as CanonicalUsageEvent;
}

const limits = (l: Partial<ProviderLimits>): ProviderLimits => ({
  period: '1mo',
  alertThresholds: [50, 80, 95],
  ...l,
});

describe('periodDays', () => {
  it('spans the UTC calendar month to date for 1mo', () => {
    const p = periodDays('1mo', NOW);
    expect(p.key).toBe('2026-12');
    expect(p.days).toHaveLength(12);
    expect(p.days[0]).toBe('2026-12-01');
    expect(p.days.at(-1)).toBe('2026-12-12');
  });

  it('rolls 7 and 30 days, today included', () => {
    expect(periodDays('7d', NOW).days).toEqual([
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
    ]);
    expect(periodDays('30d', NOW).days[0]).toBe('2026-11-13');
    expect(periodDays('1d', NOW)).toEqual({
      days: ['2026-12-12'],
      key: '2026-12-12',
    });
  });
});

describe('modelAllowed', () => {
  it('matches exact names and trailing-star prefixes only', () => {
    expect(modelAllowed(['glm-5.3'], 'glm-5.3')).toBe(true);
    expect(modelAllowed(['glm-5.3'], 'glm-5.3-code')).toBe(false);
    expect(modelAllowed(['glm-*'], 'glm-5.3-code')).toBe(true);
    expect(modelAllowed(['glm-*'], 'kimi-k3')).toBe(false);
  });
});

describe('ProviderLimitTracker', () => {
  let dir: string;
  let now: number;
  let alerts: ProviderLimitAlert[];
  const make = (l: Record<string, ProviderLimits>, file = true) =>
    new ProviderLimitTracker({
      limits: l,
      ...(file ? { file: join(dir, 'provider-limits.json') } : {}),
      now: () => now,
      price: (e) => e.costEstimateUsd,
      onThreshold: (a) => alerts.push(a),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-limits-'));
    now = NOW;
    alerts = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('allows everything for a provider without limits', () => {
    const t = make({ zai: limits({ budgetUsd: 1 }) });
    t.record(event('openai', { usd: 100 }));
    expect(t.check('openai', 'gpt-5')).toEqual({ allowed: true });
  });

  it('skips a provider once its period budget is spent, until the period ends', () => {
    const t = make({ zai: limits({ budgetUsd: 10 }) });
    t.record(event('zai', { usd: 6 }));
    expect(t.check('zai', 'glm-5.3').allowed).toBe(true);
    t.record(event('zai', { usd: 4 }));
    expect(t.check('zai', 'glm-5.3')).toEqual({
      allowed: false,
      reason: 'limits:budget:zai',
    });
    expect(t.spent('zai')).toBe(10);
    // A new calendar month starts from zero.
    now = Date.parse('2027-01-01T00:00:01Z');
    expect(t.check('zai', 'glm-5.3').allowed).toBe(true);
  });

  it('drops days that leave a rolling period', () => {
    const t = make({ zai: limits({ budgetUsd: 10, period: '7d' }) });
    t.record(event('zai', { usd: 10 }));
    now += 6 * DAY;
    expect(t.check('zai', 'm').allowed).toBe(false);
    now += DAY;
    expect(t.check('zai', 'm').allowed).toBe(true);
  });

  it('never books subscription use or unpriced events', () => {
    const t = make({ anthropic: limits({ budgetUsd: 1, rpm: 1 }) });
    t.record(event('anthropic', { usd: 50, credentialClass: 'subscription' }));
    t.record(event('anthropic', { usd: undefined }));
    expect(t.spent('anthropic')).toBe(0);
    // The unpriced API call still counts as a request.
    expect(t.check('anthropic', 'claude-haiku-5-5').reason).toBe(
      'limits:rpm:anthropic',
    );
  });

  it('enforces requests per minute over a sliding minute', () => {
    const t = make({ deepseek: limits({ rpm: 2 }) });
    t.record(event('deepseek'));
    now += 30_000;
    t.record(event('deepseek'));
    expect(t.check('deepseek', 'm').reason).toBe('limits:rpm:deepseek');
    now += 31_000;
    expect(t.check('deepseek', 'm').allowed).toBe(true);
  });

  it('enforces tokens per minute, cached input included', () => {
    const t = make({ deepseek: limits({ tpm: 1_000 }) });
    // DeepSeek counts the 700 cached tokens into its 800 (Task 146).
    t.record(event('deepseek', { input: 800, output: 100, cacheRead: 700 }));
    expect(t.check('deepseek', 'm').allowed).toBe(true);
    t.record(event('deepseek', { input: 50, output: 50 }));
    expect(t.check('deepseek', 'm').reason).toBe('limits:tpm:deepseek');
  });

  it('refuses a model outside the list, but not a token count', () => {
    const t = make({ zai: limits({ models: ['glm-5.3', 'glm-flash*'] }) });
    expect(t.check('zai', 'glm-flash-2').allowed).toBe(true);
    expect(t.check('zai', 'glm-5-code').reason).toBe('limits:model:zai');
    expect(t.check('zai', '').allowed).toBe(true);
  });

  it('alerts the highest crossed threshold once per period', () => {
    const t = make({ zai: limits({ budgetUsd: 10 }) });
    t.record(event('zai', { usd: 8.5 }));
    t.record(event('zai', { usd: 0.1 }));
    t.record(event('zai', { usd: 1 }));
    expect(alerts.map((a) => a.threshold)).toEqual([80, 95]);
    expect(alerts[0]).toMatchObject({
      provider: 'zai',
      budgetUsd: 10,
      period: '1mo',
      periodKey: '2026-12',
    });
    now = Date.parse('2027-01-02T00:00:00Z');
    t.record(event('zai', { usd: 6 }));
    expect(alerts.map((a) => a.threshold)).toEqual([80, 95, 50]);
  });

  it('keeps spend and raised alerts across a restart', () => {
    make({ zai: limits({ budgetUsd: 10 }) }).record(event('zai', { usd: 9 }));
    const again = make({ zai: limits({ budgetUsd: 10 }) });
    expect(again.spent('zai')).toBe(9);
    again.record(event('zai', { usd: 0.1 }));
    // 80 was raised before the restart and is not raised again.
    expect(alerts.map((a) => a.threshold)).toEqual([80]);
  });

  it('starts empty from a torn file and never throws on record', () => {
    writeFileSync(join(dir, 'provider-limits.json'), '{ torn');
    const t = make({ zai: limits({ budgetUsd: 10 }) });
    expect(t.spent('zai')).toBe(0);
    const broken = new ProviderLimitTracker({
      limits: { zai: limits({ budgetUsd: 10 }) },
      file: join(dir, 'missing-dir', 'x.json'),
      price: () => 1,
    });
    expect(() => broken.record(event('zai'))).not.toThrow();
  });
});
