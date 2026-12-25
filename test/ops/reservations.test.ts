/**
 * Task 143: caps count requests in flight, and an answer the client did not
 * wait for is booked at what was reserved for it.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Reservations } from '../../src/ops/budget/reservations.js';
import { ProviderLimitTracker } from '../../src/ops/limits/provider-limits.js';
import { OverflowSpend } from '../../src/routing/overflow.js';
import {
  LocalKeySpend,
  LocalKeySpendSink,
} from '../../src/clients/key-spend.js';
import {
  LocalKeyGate,
  createLocalKey,
  hasBudgetedKey,
} from '../../src/clients/local-keys.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-reserve-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** An attempt whose usage the provider never reported. */
const broken = (attemptId: string, extra: object = {}): CanonicalUsageEvent =>
  ({
    attemptId,
    provider: 'openai',
    clientKey: 'ci',
    provenance: 'uncertain',
    inputTokens: null,
    outputTokens: null,
    routing: { attemptIndex: 0, credentialClass: 'configured', ...extra },
  }) as unknown as CanonicalUsageEvent;

const priced = (attemptId: string, usd: number): CanonicalUsageEvent =>
  ({
    ...broken(attemptId),
    provenance: 'observed',
    costEstimateUsd: usd,
  }) as CanonicalUsageEvent;
const price = (e: { costEstimateUsd?: number }) => e.costEstimateUsd;

describe('Reservations', () => {
  it('hold per owner and drop one that never ended', () => {
    let now = 0;
    const r = new Reservations(() => now, 100);
    r.hold('a', 'x', 2);
    r.hold('b', 'y', 3);
    r.hold('c', 'x', undefined);
    expect(r.held('x')).toBe(2);
    expect(r.release('b')).toBe(3);
    expect(r.release('b')).toBeUndefined();
    now = 101;
    expect(r.held('x')).toBe(0);
  });
});

describe('a provider budget', () => {
  const tracker = () =>
    new ProviderLimitTracker({
      limits: {
        openai: { budgetUsd: 1, period: '1mo', alertThresholds: [] },
      },
      price,
    });

  it('counts requests in flight', () => {
    const t = tracker();
    expect(t.check('openai', 'm').allowed).toBe(true);
    t.reserve('a', 'openai', 1);
    expect(t.check('openai', 'm').allowed).toBe(false);
    t.record(priced('a', 0.1));
    expect(t.check('openai', 'm').allowed).toBe(true);
    expect(t.spent('openai')).toBeCloseTo(0.1);
  });

  it('books a broken answer at its reservation', () => {
    const t = tracker();
    t.reserve('a', 'openai', 0.4);
    t.record(broken('a'));
    expect(t.spent('openai')).toBeCloseTo(0.4);
  });
});

describe('the overflow cap', () => {
  it('books a broken answer at its reservation', () => {
    const spend = new OverflowSpend({ price, estimate: () => 0.7 });
    spend.tryReserve('a', { provider: 'openai', model: 'm', body: {} }, 5);
    spend.record(broken('a', { fallbackTrigger: 'overflow' }));
    expect(spend.booked()).toBeCloseTo(0.7);
    expect(spend.reserved()).toBe(0);
  });
});

describe('a key budget', () => {
  it('counts requests in flight and books a broken answer', () => {
    const { record } = createLocalKey(home, 'ci', { dailyUsd: 1 });
    const spend = new LocalKeySpend(home);
    const gate = new LocalKeyGate(home, spend);
    const sink = new LocalKeySpendSink(spend, price);
    gate.reserve(record, 'a', 1);
    expect(gate.refusal(record, [])?.status).toBe(429);
    sink.onLogicalRequestFinal(broken('a'));
    // Still over: it was billed, though nobody reported how much.
    expect(gate.refusal(record, [])?.status).toBe(429);
    spend.close();
  });

  it('refuses when there is no price to hold it to, and only then', () => {
    const { record } = createLocalKey(home, 'ci', { dailyUsd: 1 });
    const free = createLocalKey(home, 'free').record;
    let known = false;
    const gate = new LocalKeyGate(home, new LocalKeySpend(home), {
      canPrice: () => known,
    });
    expect(gate.refusal(record, [])?.message).toMatch(/no prices/);
    expect(gate.refusal(free, [])).toBeUndefined();
    known = true;
    expect(gate.refusal(record, [])).toBeUndefined();
  });

  it('is noticed at start, so that prices are loaded for it', () => {
    createLocalKey(home, 'free');
    expect(hasBudgetedKey(home)).toBe(false);
    createLocalKey(home, 'ci', { monthlyUsd: 1 });
    expect(hasBudgetedKey(home)).toBe(true);
  });
});

describe('a damaged spend file', () => {
  it.each([
    [
      'overflow-spend.json',
      (file: string, warn: (m: string) => void) =>
        new OverflowSpend({ file, price, warn }),
    ],
    [
      'provider-limits.json',
      (file: string, warn: (m: string) => void) =>
        new ProviderLimitTracker({ limits: {}, file, price, warn }),
    ],
    [
      'local-key-spend.json',
      (_: string, warn: (m: string) => void) =>
        new LocalKeySpend(home, { warn }),
    ],
  ])('%s is kept aside and reported', (name, open) => {
    const file = join(home, name);
    writeFileSync(file, '{"months": {"2026-12": 4');
    const said: string[] = [];
    open(file, (m) => said.push(m));
    expect(said.join()).toContain('damaged');
    expect(existsSync(file)).toBe(false);
    expect(
      readdirSync(home).filter((f) => f.startsWith(`${name}.damaged-`)),
    ).toHaveLength(1);
  });
});
