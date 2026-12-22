/**
 * Live overflow state (Task 73): canary bucket, decision store, overflow
 * spend, and the config fields that drive them.
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configSchema } from '../../src/config/schema.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import {
  canaryBucket,
  inCanary,
  monthKey,
  OverflowDecisionStore,
  OverflowSpend,
  type OverflowDecision,
} from '../../src/routing/overflow.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-16T12:00:00Z');

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'aipp-overflow-'));
}

function decision(over: Partial<OverflowDecision> = {}): OverflowDecision {
  return {
    ts: new Date(T0).toISOString(),
    sessionId: 's1',
    requested: 'anthropic/claude-opus-5-5',
    outcome: 'moved',
    choice: 'google/gemini-3.8-flash',
    ...over,
  };
}

function event(
  usd: number,
  routing: Record<string, unknown>,
): CanonicalUsageEvent {
  return {
    provider: 'google',
    inputTokens: 1,
    outputTokens: 1,
    costEstimateUsd: usd,
    routing: { attemptIndex: 0, ...routing },
  } as unknown as CanonicalUsageEvent;
}

describe('routing.dynamic live config (Task 73)', () => {
  it('defaults to a 10% canary and a $60 overflow cap', () => {
    const d = configSchema.parse({}).routing.dynamic;
    expect(d.mode).toBe('off');
    expect(d.canaryPercent).toBe(10);
    expect(d.overflowMonthlyUsd).toBe(60);
  });

  it('accepts live mode and rejects a canary outside 0..100', () => {
    expect(
      configSchema.safeParse({ routing: { dynamic: { mode: 'live' } } })
        .success,
    ).toBe(true);
    expect(
      configSchema.safeParse({ routing: { dynamic: { canaryPercent: 101 } } })
        .success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        routing: { dynamic: { overflowMonthlyUsd: -1 } },
      }).success,
    ).toBe(false);
  });
});

describe('canary bucket', () => {
  it('is stable for a session and within 0..99', () => {
    const b = canaryBucket('session-abc');
    expect(canaryBucket('session-abc')).toBe(b);
    expect(b).toBeGreaterThanOrEqual(0);
    expect(b).toBeLessThan(100);
  });

  it('puts about the configured share of sessions in the canary', () => {
    let n = 0;
    for (let i = 0; i < 10_000; i++) {
      if (inCanary(`session-${i}`, 10)) n += 1;
    }
    // 10% of 10,000; a fair hash lands well within +-1.5 points.
    expect(n).toBeGreaterThan(850);
    expect(n).toBeLessThan(1150);
  });

  it('includes nobody at 0 and everybody at 100', () => {
    expect(inCanary('x', 0)).toBe(false);
    expect(inCanary('x', 100)).toBe(true);
  });
});

describe('OverflowDecisionStore', () => {
  it('keeps one decision per session and requested model', () => {
    const store = new OverflowDecisionStore({ now: () => T0 });
    store.set(decision());
    store.set(
      decision({ requested: 'anthropic/claude-haiku-5-5', outcome: 'stayed' }),
    );
    expect(store.get('s1', 'anthropic/claude-opus-5-5')?.outcome).toBe('moved');
    expect(store.get('s1', 'anthropic/claude-haiku-5-5')?.outcome).toBe(
      'stayed',
    );
    expect(store.get('s2', 'anthropic/claude-opus-5-5')).toBeUndefined();
  });

  it('survives a restart through its file, so a session is never re-decided', () => {
    const file = join(scratch(), 'dynamic-live.jsonl');
    new OverflowDecisionStore({ file, now: () => T0 }).set(decision());
    const reloaded = new OverflowDecisionStore({ file, now: () => T0 + DAY });
    expect(reloaded.get('s1', 'anthropic/claude-opus-5-5')?.choice).toBe(
      'google/gemini-3.8-flash',
    );
  });

  it('forgets decisions past the retention and compacts the file', () => {
    const file = join(scratch(), 'dynamic-live.jsonl');
    const first = new OverflowDecisionStore({ file, now: () => T0 });
    first.set(decision({ sessionId: 'old' }));
    first.set(
      decision({
        sessionId: 'new',
        ts: new Date(T0 + 7 * DAY).toISOString(),
      }),
    );
    const later = new OverflowDecisionStore({
      file,
      now: () => T0 + 8 * DAY + 1,
      retentionMs: 7 * DAY,
    });
    expect(later.get('old', 'anthropic/claude-opus-5-5')).toBeUndefined();
    expect(later.get('new', 'anthropic/claude-opus-5-5')).toBeDefined();
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
  });

  it('leaves the file untouched when read-only', () => {
    const file = join(scratch(), 'dynamic-live.jsonl');
    const old = decision({ sessionId: 'old' });
    writeFileSync(file, `${JSON.stringify(old)}\n${JSON.stringify(old)}\n`);
    const before = readFileSync(file, 'utf8');
    const reader = new OverflowDecisionStore({
      file,
      now: () => T0,
      readOnly: true,
    });
    reader.set(decision({ sessionId: 'new' }));
    expect(reader.get('old', 'anthropic/claude-opus-5-5')).toBeDefined();
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('skips torn and malformed lines', () => {
    const file = join(scratch(), 'dynamic-live.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify(decision())}\n{"ts":"x"\n${JSON.stringify({ ...decision({ sessionId: 's9' }), outcome: 'teleported' })}\n${JSON.stringify(decision({ sessionId: 's8', choice: undefined }))}\n`,
    );
    const store = new OverflowDecisionStore({ file, now: () => T0 });
    expect(store.all().map((d) => d.sessionId)).toEqual(['s1']);
  });

  it('evicts the oldest past its capacity', () => {
    const store = new OverflowDecisionStore({ now: () => T0, maxEntries: 2 });
    store.set(decision({ sessionId: 'a' }));
    store.set(decision({ sessionId: 'b' }));
    store.set(decision({ sessionId: 'c' }));
    expect(store.all().map((d) => d.sessionId)).toEqual(['b', 'c']);
  });
});

describe('OverflowSpend', () => {
  it('counts only overflow attempts on a key other than the subscription', () => {
    const spend = new OverflowSpend({
      price: (e) => e.costEstimateUsd,
      now: () => T0,
    });
    spend.onAttemptFinal(
      event(1.5, {
        fallbackTrigger: 'overflow',
        credentialClass: 'configured',
      }),
    );
    spend.onLogicalRequestFinal(
      event(0.25, {
        fallbackTrigger: 'overflow',
        credentialClass: 'configured',
      }),
    );
    // Not overflow: ordinary API spend, a downgrade, the subscription.
    spend.record(event(9, { credentialClass: 'configured' }));
    spend.record(
      event(9, { fallbackTrigger: 'downgrade', credentialClass: 'configured' }),
    );
    spend.record(
      event(9, {
        fallbackTrigger: 'overflow',
        credentialClass: 'subscription',
      }),
    );
    expect(spend.spent()).toBeCloseTo(1.75);
  });

  it('does not count an event it cannot price', () => {
    const spend = new OverflowSpend({ price: () => undefined, now: () => T0 });
    spend.record(event(5, { fallbackTrigger: 'overflow' }));
    expect(spend.spent()).toBe(0);
  });

  it('starts each UTC month at zero and keeps spend across a restart', () => {
    const file = join(scratch(), 'overflow-spend.json');
    let now = T0;
    const spend = new OverflowSpend({
      file,
      price: (e) => e.costEstimateUsd,
      now: () => now,
    });
    spend.record(event(2, { fallbackTrigger: 'overflow' }));
    const reloaded = new OverflowSpend({
      file,
      price: (e) => e.costEstimateUsd,
      now: () => now,
    });
    expect(reloaded.spent()).toBe(2);
    now = Date.parse('2027-01-01T00:00:00Z');
    expect(reloaded.spent()).toBe(0);
    expect(monthKey(now)).toBe('2027-01');
  });

  it('survives a corrupt spend file', () => {
    const file = join(scratch(), 'overflow-spend.json');
    writeFileSync(file, '{not json');
    const spend = new OverflowSpend({
      file,
      price: (e) => e.costEstimateUsd,
      now: () => T0,
    });
    expect(spend.spent()).toBe(0);
  });
});

describe('OverflowSpend reservations (Task 102)', () => {
  const HOP = { provider: 'openai', model: 'gpt-5-mini', body: {} };
  const make = (estimate: number | undefined, clock = { t: T0 }) =>
    new OverflowSpend({
      price: (e) => e.costEstimateUsd,
      estimate: () => estimate,
      now: () => clock.t,
    });
  const overflow = (usd: number, attemptId: string) =>
    ({
      ...event(usd, { fallbackTrigger: 'overflow' }),
      attemptId,
    }) as CanonicalUsageEvent;

  it('counts open reservations as spent', () => {
    const spend = make(2);
    expect(spend.tryReserve('a1', HOP, 60)).toBe(true);
    expect(spend.reserved()).toBe(2);
    expect(spend.booked()).toBe(0);
    expect(spend.spent()).toBe(2);
  });

  it('refuses the hop after the one that crossed the cap', () => {
    // Before Task 102 the cap saw booked spend only: all three passed.
    const spend = make(40);
    expect(spend.tryReserve('a1', HOP, 60)).toBe(true);
    expect(spend.tryReserve('a2', HOP, 60)).toBe(true); // crosses: 80
    expect(spend.tryReserve('a3', HOP, 60)).toBe(false);
    expect(spend.reserved()).toBe(80);
  });

  it('replaces the reservation by the booked cost when the attempt ends', () => {
    const spend = make(40);
    spend.tryReserve('a1', HOP, 60);
    spend.record(overflow(1.5, 'a1'));
    expect(spend.reserved()).toBe(0);
    expect(spend.spent()).toBe(1.5);
  });

  it('frees the room of a hop that was not sent', () => {
    const spend = make(70);
    spend.tryReserve('a1', HOP, 60);
    expect(spend.tryReserve('a2', HOP, 60)).toBe(false);
    spend.release('a1');
    expect(spend.spent()).toBe(0);
    expect(spend.tryReserve('a2', HOP, 60)).toBe(true);
  });

  it('closes a reservation on any final event of its attempt', () => {
    const spend = make(5);
    spend.tryReserve('a1', HOP, 60);
    // An attempt that failed without cost still reports back.
    spend.record({
      ...event(0, { fallbackTrigger: 'overflow' }),
      attemptId: 'a1',
      costEstimateUsd: undefined,
    } as CanonicalUsageEvent);
    expect(spend.reserved()).toBe(0);
  });

  it('drops a reservation nobody closed after the time limit', () => {
    const clock = { t: T0 };
    const spend = new OverflowSpend({
      price: (e) => e.costEstimateUsd,
      estimate: () => 70,
      reservationTtlMs: 1000,
      now: () => clock.t,
    });
    spend.tryReserve('a1', HOP, 60);
    clock.t += 999;
    expect(spend.tryReserve('a2', HOP, 60)).toBe(false);
    clock.t += 2;
    expect(spend.reserved()).toBe(0);
    expect(spend.tryReserve('a2', HOP, 60)).toBe(true);
  });

  it('reserves nothing, but still admits, for a hop it cannot price', () => {
    const none = make(undefined);
    expect(none.tryReserve('a1', HOP, 60)).toBe(true);
    expect(none.reserved()).toBe(0);
    const throwing = new OverflowSpend({
      price: () => undefined,
      estimate: () => {
        throw new Error('no snapshot');
      },
      now: () => T0,
    });
    expect(throwing.tryReserve('a1', HOP, 60)).toBe(true);
    const absent = new OverflowSpend({ price: () => undefined, now: () => T0 });
    expect(absent.tryReserve('a1', HOP, 60)).toBe(true);
    expect(absent.spent()).toBe(0);
  });
});
