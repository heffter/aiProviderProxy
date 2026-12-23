/**
 * Provider cooldown / circuit breaking (epic AIPP-10, subtask 10.4;
 * FR-ROUTE-011; made precise in Task 106).
 *
 * A breaker has three states. Closed: calls go through, and failures are
 * counted in a sliding window. Open: calls are skipped until a time. Half
 * open: the time has passed, and exactly one call is let through as a
 * probe; its result closes the breaker or opens it again.
 *
 * There is not one breaker per provider but one per thing that can fail:
 *
 * - `provider`: the endpoint itself (a refused connection, a failed name
 *   lookup). Every model and account behind it is affected.
 * - `model`: one model of a provider, for every account (an overloaded
 *   model, a model that times out). Other models keep working.
 * - `target`: one account's use of one model (its rate limit). Another
 *   account, or another model on the same account, has its own quota.
 *
 * A call is admitted only when all three breakers that cover it allow it.
 * Before Task 106 there was one breaker per provider: a rate limit on one
 * model blocked every model of that provider, and one success erased all
 * recorded failures, so a provider failing half of its calls never tripped.
 *
 * The clock is injectable so the whole thing is deterministic under test.
 */

/** Cooldown configuration. */
export interface CooldownConfig {
  enabled: boolean;
  /** Failures within the window that trip a cooldown. */
  allowedFails: number;
  /** Sliding failure-count window, in seconds. */
  windowSeconds: number;
  /** How long a tripped breaker stays open, in seconds. */
  cooldownSeconds: number;
  /**
   * How long a rate-limited account and model is skipped when the provider
   * did not say when to come back, in seconds.
   */
  rateLimitSeconds: number;
  /**
   * The longest a provider's own "retry after" is believed, in seconds.
   * After that a probe is allowed, whatever the header said.
   */
  maxRetryAfterSeconds: number;
  /**
   * The share of calls in the window that must have failed for the count to
   * trip the breaker (0 to 1). Keeps a busy, mostly healthy provider from
   * tripping on a few scattered failures.
   */
  minFailureRatio: number;
}

/** The default cooldown policy. */
export const DEFAULT_COOLDOWN_CONFIG: CooldownConfig = {
  enabled: true,
  allowedFails: 3,
  windowSeconds: 60,
  cooldownSeconds: 120,
  rateLimitSeconds: 60,
  maxRetryAfterSeconds: 3600,
  minFailureRatio: 0.5,
};

/** What a call is made against. A bare string is a provider. */
export interface CooldownTarget {
  provider: string;
  /** Which credential: an account label, or the credential class. */
  account?: string;
  model?: string;
}

/** Which breaker a failure belongs to; see the module comment. */
export type CooldownScope = 'provider' | 'model' | 'target';

/** Why a call is not admitted. */
export interface CooldownBlock {
  /** The breaker that is open. */
  scope: CooldownScope;
  /** When a probe will be allowed, in epoch ms. */
  retryAt: number;
  /** What opened it. */
  reason: 'failures' | 'rate_limited' | 'probing';
}

/** One open breaker, as {@link CooldownManager.openBreakers} lists it. */
export interface OpenBreaker {
  provider: string;
  model?: string;
  account?: string;
  scope: CooldownScope;
  reason: 'failures' | 'rate_limited';
  /** When a probe will be allowed, in epoch ms. */
  retryAt: number;
}

/** The answer to "may this call go out". */
export type CooldownAdmission =
  { admitted: true; probe: boolean } | ({ admitted: false } & CooldownBlock);

interface Breaker {
  failures: number[];
  successes: number[];
  /** Open until this time; null when closed. */
  openUntil: number | null;
  /** When the half-open probe was let through; null when none is out. */
  probeAt: number | null;
  reason: 'failures' | 'rate_limited';
}

const SCOPES: readonly CooldownScope[] = ['provider', 'model', 'target'];

function asTarget(target: string | CooldownTarget): CooldownTarget {
  return typeof target === 'string' ? { provider: target } : target;
}

/**
 * The breaker key of a target at a scope. A target without a model (or
 * without an account) has no narrower breaker than the one above it.
 */
function keyOf(target: CooldownTarget, scope: CooldownScope): string {
  if (scope === 'provider' || !target.model) {
    return target.provider;
  }
  if (scope === 'model' || !target.account) {
    return `${target.provider}\u0000\u0000${target.model}`;
  }
  return `${target.provider}\u0000${target.account}\u0000${target.model}`;
}

/**
 * Per-provider, per-model and per-account circuit breakers. `recordFailure`,
 * `recordRateLimit` and `recordSuccess` feed them; {@link admit} is asked
 * before a call is dispatched.
 */
export class CooldownManager {
  private readonly breakers = new Map<string, Breaker>();
  private config: CooldownConfig;
  private readonly now: () => number;

  constructor(
    config: Partial<CooldownConfig> = {},
    deps: { now?: () => number } = {},
  ) {
    this.config = { ...DEFAULT_COOLDOWN_CONFIG, ...config };
    this.now = deps.now ?? Date.now;
  }

  /** Replace the active configuration (e.g. on a config reload). */
  updateConfig(config: Partial<CooldownConfig>): void {
    this.config = { ...DEFAULT_COOLDOWN_CONFIG, ...config };
  }

  /**
   * Record a failed call against the breaker of the given scope. A failed
   * probe opens the breaker again at once; otherwise the breaker opens when
   * the window holds `allowedFails` failures and they are at least
   * `minFailureRatio` of the calls in it.
   */
  recordFailure(
    target: string | CooldownTarget,
    scope: CooldownScope = 'provider',
  ): void {
    if (!this.config.enabled) {
      return;
    }
    const now = this.now();
    const t = asTarget(target);
    const scoped = keyOf(t, scope);
    // A failed probe: whatever it was probing is still broken, so every
    // breaker that had let this call through as its probe opens again.
    let reopened = false;
    for (const key of this.keys(t)) {
      const probing = this.breakers.get(key);
      if (probing && probing.probeAt !== null) {
        this.open(
          probing,
          now + this.config.cooldownSeconds * 1000,
          'failures',
        );
        reopened ||= key === scoped;
      }
    }
    if (reopened) {
      return;
    }
    const b = this.breaker(scoped);
    this.trim(b, now);
    b.failures.push(now);
    const calls = b.failures.length + b.successes.length;
    if (
      b.failures.length >= this.config.allowedFails &&
      b.failures.length / calls >= this.config.minFailureRatio
    ) {
      this.open(b, now + this.config.cooldownSeconds * 1000, 'failures');
    }
  }

  /**
   * The provider refused a call for its rate limit, or said when to come
   * back. Opens the breaker at once: one refusal is the whole signal, and
   * sending two more calls to count to a threshold would only use quota.
   *
   * @param retryAfterMs How long the provider asked to wait; the configured
   *   `rateLimitSeconds` when it did not say. Capped at
   *   `maxRetryAfterSeconds`.
   * @param scope `target` for a rate limit (one account's quota for one
   *   model); `model` when an overloaded provider names a time.
   */
  recordRateLimit(
    target: string | CooldownTarget,
    retryAfterMs?: number,
    scope: CooldownScope = 'target',
  ): void {
    if (!this.config.enabled) {
      return;
    }
    const now = this.now();
    const wait = Math.min(
      Math.max(0, retryAfterMs ?? this.config.rateLimitSeconds * 1000),
      this.config.maxRetryAfterSeconds * 1000,
    );
    const b = this.breaker(keyOf(asTarget(target), scope));
    // Never shorten a wait that is already running.
    this.open(b, Math.max(b.openUntil ?? 0, now + wait), 'rate_limited');
  }

  /**
   * Record a successful call. A successful probe closes its breaker and
   * forgets its failures. Any other success is counted in the window and
   * erases nothing: failures leave by age, not because a later call worked.
   */
  recordSuccess(target: string | CooldownTarget): void {
    const now = this.now();
    for (const key of this.keys(asTarget(target))) {
      const b = this.breakers.get(key);
      if (!b) {
        // Nothing has failed here: there is no ratio to keep.
        continue;
      }
      if (b.probeAt !== null) {
        this.breakers.delete(key);
        continue;
      }
      this.trim(b, now);
      b.successes.push(now);
    }
  }

  /**
   * The provider answered a call with something that is not a failure of
   * the provider (a 400 for a bad request, say). That says nothing about a
   * closed breaker, but it is a probe's answer: the provider is reachable
   * and is not refusing for load or quota, so a half-open breaker closes.
   */
  recordAnswered(target: string | CooldownTarget): void {
    for (const key of this.keys(asTarget(target))) {
      if (this.breakers.get(key)?.probeAt != null) {
        this.breakers.delete(key);
      }
    }
  }

  /**
   * Ask to dispatch a call. When a breaker that covers the target is half
   * open, this call becomes its probe: it is admitted, and every other call
   * is refused until the probe's result is recorded (or the probe is given
   * up on after `windowSeconds`).
   */
  admit(target: string | CooldownTarget): CooldownAdmission {
    const t = asTarget(target);
    const blocked = this.blockOf(t);
    if (blocked) {
      return { admitted: false, ...blocked };
    }
    const now = this.now();
    let probe = false;
    for (const key of this.keys(t)) {
      const b = this.breakers.get(key);
      if (b && b.openUntil !== null && now >= b.openUntil) {
        b.probeAt = now;
        probe = true;
      }
    }
    return { admitted: true, probe };
  }

  /**
   * Every breaker that is open now (Task 115), for status displays and
   * metrics. Read-only, like {@link isAvailable}.
   */
  openBreakers(): OpenBreaker[] {
    if (!this.config.enabled) {
      return [];
    }
    const now = this.now();
    const open: OpenBreaker[] = [];
    for (const [key, breaker] of this.breakers) {
      if (breaker.openUntil === null || breaker.openUntil <= now) {
        continue;
      }
      const [provider, account, model] = key.split('\u0000');
      open.push({
        provider,
        ...(model ? { model } : {}),
        ...(account ? { account } : {}),
        scope: model ? (account ? 'target' : 'model') : 'provider',
        reason: breaker.reason,
        retryAt: breaker.openUntil,
      });
    }
    return open;
  }

  /**
   * Whether a call would be admitted now. Read-only: it never starts a
   * probe, so it is safe for status displays and route previews.
   */
  isAvailable(target: string | CooldownTarget): boolean {
    return this.blockOf(asTarget(target)) === undefined;
  }

  /** Why a call would not be admitted now; undefined when it would. */
  blockOf(target: string | CooldownTarget): CooldownBlock | undefined {
    if (!this.config.enabled) {
      return undefined;
    }
    const t = asTarget(target);
    const now = this.now();
    let worst: CooldownBlock | undefined;
    const seen = new Set<string>();
    for (const scope of SCOPES) {
      const key = keyOf(t, scope);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const b = this.breakers.get(key);
      if (!b || b.openUntil === null) {
        continue;
      }
      let block: CooldownBlock | undefined;
      if (now < b.openUntil) {
        block = { scope, retryAt: b.openUntil, reason: b.reason };
      } else if (
        b.probeAt !== null &&
        now - b.probeAt < this.config.windowSeconds * 1000
      ) {
        // A probe is out; its result decides. Other calls wait for it.
        block = {
          scope,
          retryAt: b.probeAt + this.config.windowSeconds * 1000,
          reason: 'probing',
        };
      }
      if (block && (!worst || block.retryAt > worst.retryAt)) {
        worst = block;
      }
    }
    return worst;
  }

  /** The breaker keys that cover a target, without duplicates. */
  private keys(target: CooldownTarget): Set<string> {
    return new Set(SCOPES.map((scope) => keyOf(target, scope)));
  }

  private open(b: Breaker, until: number, reason: Breaker['reason']): void {
    b.openUntil = until;
    b.probeAt = null;
    b.reason = reason;
    b.failures = [];
    b.successes = [];
  }

  private trim(b: Breaker, now: number): void {
    const from = now - this.config.windowSeconds * 1000;
    b.failures = b.failures.filter((t) => t > from);
    b.successes = b.successes.filter((t) => t > from);
  }

  private breaker(key: string): Breaker {
    let b = this.breakers.get(key);
    if (!b) {
      b = {
        failures: [],
        successes: [],
        openUntil: null,
        probeAt: null,
        reason: 'failures',
      };
      this.breakers.set(key, b);
    }
    return b;
  }
}
