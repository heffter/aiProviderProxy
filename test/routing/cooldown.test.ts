/**
 * Circuit-breaker unit tests (epic AIPP-10, subtask 10.4; FR-ROUTE-011;
 * Task 106: scopes, half-open probe, rate limits).
 */

import { describe, it, expect } from 'vitest';
import {
  CooldownManager,
  DEFAULT_COOLDOWN_CONFIG,
  type CooldownConfig,
} from '../../src/routing/cooldown.js';

const config: CooldownConfig = {
  enabled: true,
  allowedFails: 3,
  windowSeconds: 60,
  cooldownSeconds: 120,
  rateLimitSeconds: 60,
  maxRetryAfterSeconds: 3600,
  minFailureRatio: 0.5,
};

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function manager(overrides: Partial<CooldownConfig> = {}) {
  const c = clock();
  return {
    c,
    cd: new CooldownManager({ ...config, ...overrides }, { now: c.now }),
  };
}

const sonnetA = { provider: 'anthropic', account: 'key-a', model: 'sonnet' };
const sonnetB = { provider: 'anthropic', account: 'key-b', model: 'sonnet' };
const haikuA = { provider: 'anthropic', account: 'key-a', model: 'haiku' };
const gptA = { provider: 'openai', account: 'key-a', model: 'gpt' };

describe('counting failures', () => {
  it('opens at the failure threshold and skips the provider', () => {
    const { cd } = manager();
    expect(cd.isAvailable('anthropic')).toBe(true);
    cd.recordFailure('anthropic');
    cd.recordFailure('anthropic');
    expect(cd.isAvailable('anthropic')).toBe(true); // 2 < 3
    cd.recordFailure('anthropic');
    expect(cd.isAvailable('anthropic')).toBe(false);
    expect(cd.blockOf('anthropic')).toMatchObject({
      scope: 'provider',
      reason: 'failures',
      retryAt: 1_000_000 + 120_000,
    });
  });

  it('forgets failures that left the sliding window', () => {
    const { cd, c } = manager();
    cd.recordFailure('google');
    cd.recordFailure('google');
    c.advance(61_000);
    cd.recordFailure('google');
    expect(cd.isAvailable('google')).toBe(true); // only 1 fresh failure
  });

  it('does not let one success erase the failures before it', () => {
    // Before Task 106 a success cleared everything, so a provider failing
    // two calls out of three never opened.
    const { cd } = manager();
    cd.recordFailure('zai');
    cd.recordFailure('zai');
    cd.recordSuccess('zai');
    cd.recordFailure('zai');
    expect(cd.isAvailable('zai')).toBe(false); // 3 failures of 4 calls
  });

  it('stays closed when failures are a small share of the calls', () => {
    const { cd } = manager();
    cd.recordFailure('busy');
    for (let i = 0; i < 10; i += 1) cd.recordSuccess('busy');
    cd.recordFailure('busy');
    cd.recordFailure('busy');
    // 3 failures, but 3 of 13 calls: below minFailureRatio 0.5.
    expect(cd.isAvailable('busy')).toBe(true);
  });

  it('opens on the count alone when minFailureRatio is 0', () => {
    const { cd } = manager({ minFailureRatio: 0 });
    cd.recordFailure('busy');
    for (let i = 0; i < 10; i += 1) cd.recordSuccess('busy');
    cd.recordFailure('busy');
    cd.recordFailure('busy');
    expect(cd.isAvailable('busy')).toBe(false);
  });

  it('is a no-op when disabled', () => {
    const { cd } = manager({ enabled: false });
    for (let i = 0; i < 10; i += 1) cd.recordFailure('x');
    cd.recordRateLimit(sonnetA, 60_000);
    expect(cd.isAvailable('x')).toBe(true);
    expect(cd.admit(sonnetA)).toEqual({ admitted: true, probe: false });
  });

  it('fills unset options with the defaults', () => {
    const c = clock();
    const cd = new CooldownManager({ allowedFails: 1 }, { now: c.now });
    cd.recordFailure('p');
    expect(cd.blockOf('p')?.retryAt).toBe(
      1_000_000 + DEFAULT_COOLDOWN_CONFIG.cooldownSeconds * 1000,
    );
    cd.updateConfig({ enabled: false });
    expect(cd.isAvailable('p')).toBe(true);
  });
});

describe('scopes', () => {
  it('a model failure leaves the other models of the provider alone', () => {
    const { cd } = manager({ allowedFails: 1 });
    cd.recordFailure(sonnetA, 'model');
    expect(cd.isAvailable(sonnetA)).toBe(false);
    // The same model is down for every account ...
    expect(cd.isAvailable(sonnetB)).toBe(false);
    expect(cd.blockOf(sonnetB)?.scope).toBe('model');
    // ... and other models and providers are not.
    expect(cd.isAvailable(haikuA)).toBe(true);
    expect(cd.isAvailable(gptA)).toBe(true);
    expect(cd.isAvailable('anthropic')).toBe(true);
  });

  it('a provider failure takes every model and account with it', () => {
    const { cd } = manager({ allowedFails: 1 });
    cd.recordFailure(sonnetA, 'provider');
    expect(cd.isAvailable(sonnetA)).toBe(false);
    expect(cd.isAvailable(sonnetB)).toBe(false);
    expect(cd.isAvailable(haikuA)).toBe(false);
    expect(cd.isAvailable('anthropic')).toBe(false);
    expect(cd.isAvailable(gptA)).toBe(true);
  });

  it('a target failure touches one account and one model only', () => {
    const { cd } = manager({ allowedFails: 1 });
    cd.recordFailure(sonnetA, 'target');
    expect(cd.isAvailable(sonnetA)).toBe(false);
    expect(cd.isAvailable(sonnetB)).toBe(true);
    expect(cd.isAvailable(haikuA)).toBe(true);
  });

  it('counts each scope by itself', () => {
    const { cd } = manager();
    // Two model failures and two provider failures: neither reaches 3.
    cd.recordFailure(sonnetA, 'model');
    cd.recordFailure(sonnetA, 'model');
    cd.recordFailure(sonnetA, 'provider');
    cd.recordFailure(sonnetA, 'provider');
    expect(cd.isAvailable(sonnetA)).toBe(true);
  });

  it('reports the block that lasts longest', () => {
    const { cd } = manager({ allowedFails: 1 });
    cd.recordFailure(sonnetA, 'model'); // 120 s
    cd.recordRateLimit(sonnetA, 600_000); // 600 s
    expect(cd.blockOf(sonnetA)).toMatchObject({
      scope: 'target',
      reason: 'rate_limited',
      retryAt: 1_000_000 + 600_000,
    });
  });
});

describe('rate limits', () => {
  it('opens at once, for exactly the time the provider named', () => {
    const { cd, c } = manager();
    cd.recordRateLimit(sonnetA, 7_000);
    expect(cd.blockOf(sonnetA)).toEqual({
      scope: 'target',
      reason: 'rate_limited',
      retryAt: 1_000_000 + 7_000,
    });
    // Another account, and another model, have their own quota.
    expect(cd.isAvailable(sonnetB)).toBe(true);
    expect(cd.isAvailable(haikuA)).toBe(true);
    c.advance(6_999);
    expect(cd.isAvailable(sonnetA)).toBe(false);
    c.advance(1);
    expect(cd.isAvailable(sonnetA)).toBe(true);
  });

  it('uses rateLimitSeconds when the provider named no time', () => {
    const { cd } = manager({ rateLimitSeconds: 45 });
    cd.recordRateLimit(sonnetA);
    expect(cd.blockOf(sonnetA)?.retryAt).toBe(1_000_000 + 45_000);
  });

  it('believes a retry-after no longer than maxRetryAfterSeconds', () => {
    const { cd } = manager({ maxRetryAfterSeconds: 300 });
    cd.recordRateLimit(sonnetA, 86_400_000); // "come back tomorrow"
    expect(cd.blockOf(sonnetA)?.retryAt).toBe(1_000_000 + 300_000);
  });

  it('never shortens a wait that is already running', () => {
    const { cd } = manager();
    cd.recordRateLimit(sonnetA, 60_000);
    cd.recordRateLimit(sonnetA, 1_000);
    expect(cd.blockOf(sonnetA)?.retryAt).toBe(1_000_000 + 60_000);
  });

  it('can cool a whole model when an overloaded provider names a time', () => {
    const { cd } = manager();
    cd.recordRateLimit(sonnetA, 30_000, 'model');
    expect(cd.blockOf(sonnetB)).toMatchObject({ scope: 'model' });
    expect(cd.isAvailable(haikuA)).toBe(true);
  });

  it('treats a negative wait as none', () => {
    const { cd } = manager();
    cd.recordRateLimit(sonnetA, -5_000);
    expect(cd.isAvailable(sonnetA)).toBe(true);
  });
});

describe('half-open probe', () => {
  function tripped() {
    const m = manager({ allowedFails: 1 });
    m.cd.recordFailure(sonnetA, 'model');
    return m;
  }

  it('admits nothing while open', () => {
    const { cd } = tripped();
    expect(cd.admit(sonnetA)).toEqual({
      admitted: false,
      scope: 'model',
      reason: 'failures',
      retryAt: 1_000_000 + 120_000,
    });
  });

  it('admits exactly one call as the probe once the time has passed', () => {
    const { cd, c } = tripped();
    c.advance(120_000);
    // Looking does not start a probe.
    expect(cd.isAvailable(sonnetA)).toBe(true);
    expect(cd.isAvailable(sonnetA)).toBe(true);
    expect(cd.admit(sonnetA)).toEqual({ admitted: true, probe: true });
    // Everyone else waits for the probe's result.
    expect(cd.admit(sonnetA)).toMatchObject({
      admitted: false,
      reason: 'probing',
    });
    expect(cd.admit(sonnetB)).toMatchObject({ admitted: false });
    expect(cd.isAvailable(sonnetA)).toBe(false);
    // Unrelated calls were never held.
    expect(cd.admit(haikuA)).toEqual({ admitted: true, probe: false });
  });

  it('closes when the probe succeeds, and starts counting afresh', () => {
    const { cd, c } = tripped();
    c.advance(120_000);
    cd.admit(sonnetA);
    cd.recordSuccess(sonnetA);
    expect(cd.admit(sonnetA)).toEqual({ admitted: true, probe: false });
    expect(cd.admit(sonnetB)).toEqual({ admitted: true, probe: false });
  });

  it('opens again for a full cooldown when the probe fails', () => {
    const { cd, c } = tripped();
    c.advance(120_000);
    cd.admit(sonnetA);
    cd.recordFailure(sonnetA, 'model');
    expect(cd.blockOf(sonnetA)).toMatchObject({
      reason: 'failures',
      retryAt: 1_000_000 + 120_000 + 120_000,
    });
  });

  it('opens again when the probe fails in another way than the breaker tripped', () => {
    // The probe of a model breaker comes back as a refused connection. That
    // is one provider failure, below the threshold of three, so only the
    // model breaker can be what blocks afterwards: it must not stay half
    // open, waiting for a result that was already given.
    const { cd, c } = manager();
    for (let i = 0; i < 3; i += 1) cd.recordFailure(sonnetA, 'model');
    c.advance(120_000);
    expect(cd.admit(sonnetA)).toEqual({ admitted: true, probe: true });
    cd.recordFailure(sonnetA, 'provider');
    expect(cd.blockOf(sonnetA)).toEqual({
      scope: 'model',
      reason: 'failures',
      retryAt: 1_000_000 + 120_000 + 120_000,
    });
    expect(cd.isAvailable(haikuA)).toBe(true);
  });

  it('allows another probe when the first never reported', () => {
    const { cd, c } = tripped();
    c.advance(120_000);
    expect(cd.admit(sonnetA)).toMatchObject({ admitted: true, probe: true });
    c.advance(59_999);
    expect(cd.admit(sonnetA)).toMatchObject({ admitted: false });
    c.advance(1); // windowSeconds after the probe went out
    expect(cd.admit(sonnetA)).toEqual({ admitted: true, probe: true });
  });

  it('probes after a rate limit too', () => {
    const { cd, c } = manager();
    cd.recordRateLimit(sonnetA, 10_000);
    c.advance(10_000);
    expect(cd.admit(sonnetA)).toEqual({ admitted: true, probe: true });
    cd.recordRateLimit(sonnetA, 20_000); // still limited
    expect(cd.blockOf(sonnetA)).toMatchObject({
      reason: 'rate_limited',
      retryAt: 1_000_000 + 10_000 + 20_000,
    });
  });

  it('closes when the probe is answered with a non-failure such as a 400', () => {
    const { cd, c } = tripped();
    c.advance(120_000);
    cd.admit(sonnetA);
    cd.recordAnswered(sonnetA);
    expect(cd.admit(sonnetB)).toEqual({ admitted: true, probe: false });
  });

  it('an answer that was not a probe changes nothing', () => {
    const { cd } = tripped();
    cd.recordAnswered(sonnetA);
    expect(cd.isAvailable(sonnetA)).toBe(false);
    cd.recordAnswered(haikuA); // no breaker at all
    expect(cd.isAvailable(haikuA)).toBe(true);
  });

  it('a success that was not the probe does not close an open breaker', () => {
    // A call that was already running when the breaker opened.
    const { cd } = tripped();
    cd.recordSuccess(sonnetA);
    expect(cd.isAvailable(sonnetA)).toBe(false);
  });
});

describe('openBreakers (Task 115)', () => {
  it('lists nothing while every breaker is closed', () => {
    const { cd } = manager();
    cd.recordFailure('anthropic');
    expect(cd.openBreakers()).toEqual([]);
  });

  it('lists an open provider breaker with its reason and retry time', () => {
    const { cd } = manager();
    for (let i = 0; i < 3; i += 1) {
      cd.recordFailure('anthropic');
    }
    expect(cd.openBreakers()).toEqual([
      {
        provider: 'anthropic',
        scope: 'provider',
        reason: 'failures',
        retryAt: 1_000_000 + 120_000,
      },
    ]);
  });

  it('names the model and the account of a narrower breaker', () => {
    const { cd } = manager();
    cd.recordRateLimit(sonnetA, 60_000);
    const open = cd.openBreakers();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      provider: 'anthropic',
      model: 'sonnet',
      account: 'key-a',
      scope: 'target',
      reason: 'rate_limited',
    });
  });

  it('drops a breaker once its time has passed', () => {
    const { cd, c } = manager();
    for (let i = 0; i < 3; i += 1) {
      cd.recordFailure('anthropic');
    }
    c.advance(120_000);
    expect(cd.openBreakers()).toEqual([]);
  });

  it('lists nothing when cooldowns are switched off', () => {
    const { cd } = manager({ enabled: false });
    for (let i = 0; i < 5; i += 1) {
      cd.recordFailure('anthropic');
    }
    expect(cd.openBreakers()).toEqual([]);
  });
});
