/**
 * Per-provider limits (Task 77, owner decision 2026-12-12).
 *
 * `providers.<id>.limits` caps what aipp spends and sends on one provider:
 * a dollar budget per period, requests and tokens per minute, and the models
 * it may be asked for. A provider over a limit is skipped in routing like
 * any other ineligible hop, so a fallback still answers; only when no hop is
 * left does the request fail. This follows Bifrost's provider-level budgets
 * and LiteLLM's `provider_budget_config`.
 *
 * Only API spend counts: a subscription request costs nothing extra and has
 * its own windows (Task 67). Requests and tokens are counted when an attempt
 * finishes, so a burst of concurrent long requests can pass a per-minute
 * limit by the number already in flight.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Reservations, costOrHeld } from '../budget/reservations.js';
import { setAside } from '../trackers/damaged.js';
import type { UsageEventSink } from '../../lifecycle/event-sinks.js';
import {
  uncachedInputTokens,
  type CanonicalUsageEvent,
} from '../../lifecycle/usage-event.js';

/** The file, in the aipp data directory, that holds per-provider spend. */
export const PROVIDER_LIMITS_FILE = 'provider-limits.json';

/** A budget period: one UTC day, rolling 7 or 30 UTC days, or the UTC month. */
export type LimitPeriod = '1d' | '7d' | '30d' | '1mo';

/** One provider's limits; every field is optional except the period. */
export interface ProviderLimits {
  budgetUsd?: number;
  period: LimitPeriod;
  rpm?: number;
  tpm?: number;
  /** Allowed models; a trailing `*` matches a prefix. Absent: all models. */
  models?: string[];
  /** Percent-of-budget thresholds that raise an alert once per period. */
  alertThresholds: number[];
}

/** A budget threshold crossed by one provider in one period. */
export interface ProviderLimitAlert {
  provider: string;
  threshold: number;
  spendUsd: number;
  budgetUsd: number;
  period: LimitPeriod;
  /** The period instance, e.g. `2026-12` or `2026-12-12`. */
  periodKey: string;
}

/** Whether a hop may go to a provider, and why not. */
export interface LimitCheck {
  allowed: boolean;
  /** `limits:<kind>:<provider>`, for the eligibility exclusion header. */
  reason?: string;
}

export interface ProviderLimitTrackerOptions {
  /** Told when the limits file is damaged. */
  warn?: (message: string) => void;
  limits: Record<string, ProviderLimits | undefined>;
  /** Where spend survives a restart; absent keeps it in memory. */
  file?: string;
  now?: () => number;
  /** The event's price in USD, or undefined when unpriced. */
  price: (event: CanonicalUsageEvent) => number | undefined;
  onThreshold?: (alert: ProviderLimitAlert) => void;
}

interface LimitsFile {
  /** provider -> UTC day (YYYY-MM-DD) -> USD. */
  spend: Record<string, Record<string, number>>;
  /** Alerts raised: `provider|periodKey|threshold`. */
  fired: string[];
}

const DAY = 86_400_000;
const MINUTE = 60_000;
/** Day buckets older than this are dropped: the longest period is 31 days. */
const KEEP_DAYS = 62;

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The UTC days a period spans at `now`, oldest first, and its key. */
export function periodDays(
  period: LimitPeriod,
  now: number,
): { days: string[]; key: string } {
  if (period === '1mo') {
    const month = day(now).slice(0, 7);
    const today = new Date(now).getUTCDate();
    const days = Array.from(
      { length: today },
      (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`,
    );
    return { days, key: month };
  }
  const n = period === '1d' ? 1 : period === '7d' ? 7 : 30;
  const days = Array.from({ length: n }, (_, i) =>
    day(now - (n - 1 - i) * DAY),
  );
  // A rolling period has no fixed instance; its key is its first day.
  return { days, key: period === '1d' ? days[0] : `${period}:${days[0]}` };
}

/** Whether `model` is allowed by `patterns` (exact, or prefix with `*`). */
export function modelAllowed(patterns: string[], model: string): boolean {
  return patterns.some((p) =>
    p.endsWith('*') ? model.startsWith(p.slice(0, -1)) : model === p,
  );
}

function readLimitsFile(
  file: string,
  warn?: (message: string) => void,
): LimitsFile {
  if (!existsSync(file)) {
    return { spend: {}, fired: [] };
  }
  try {
    const parsed = JSON.parse(
      readFileSync(file, 'utf8'),
    ) as Partial<LimitsFile>;
    const spend: LimitsFile['spend'] = {};
    for (const [provider, days] of Object.entries(parsed.spend ?? {})) {
      spend[provider] = Object.fromEntries(
        Object.entries(days ?? {}).filter(
          (e): e is [string, number] =>
            typeof e[1] === 'number' && Number.isFinite(e[1]),
        ),
      );
    }
    return {
      spend,
      fired: Array.isArray(parsed.fired)
        ? parsed.fired.filter((f): f is string => typeof f === 'string')
        : [],
    };
  } catch {
    // A torn or hand-edited file must not stop the gateway; spend restarts.
    warn?.(setAside(file, 'Spend against the provider limits starts from $0.'));
    return { spend: {}, fired: [] };
  }
}

/**
 * Tracks per-provider spend and rates from usage events and answers whether
 * a hop is within its provider's limits.
 */
export class ProviderLimitTracker implements UsageEventSink {
  readonly name = 'provider-limits';
  private readonly now: () => number;
  private readonly spend: LimitsFile['spend'];
  private readonly fired: Set<string>;
  private readonly reservations: Reservations;
  /** provider -> recent [timestamp, tokens] per finished attempt. */
  private readonly recent = new Map<string, Array<[number, number]>>();

  constructor(private readonly options: ProviderLimitTrackerOptions) {
    this.now = options.now ?? Date.now;
    const saved = options.file
      ? readLimitsFile(options.file, options.warn)
      : { spend: {}, fired: [] };
    this.spend = saved.spend;
    this.fired = new Set(saved.fired);
    this.reservations = new Reservations(this.now);
  }

  /** Whether spend at a provider is limited, so that hops must reserve. */
  budgeted(provider: string): boolean {
    return this.options.limits[provider]?.budgetUsd !== undefined;
  }

  /**
   * Hold the estimated cost of a hop about to be sent (Task 143).
   * {@link check} counts it, so requests in flight cannot pass the budget
   * together.
   */
  reserve(attemptId: string, provider: string, usd: number | undefined): void {
    this.reservations.hold(attemptId, provider, usd);
  }

  /** Drop the reservation of a hop that was not sent after all. */
  release(attemptId: string): void {
    this.reservations.release(attemptId);
  }

  onAttemptFinal(event: CanonicalUsageEvent): void {
    this.record(event);
  }

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    this.record(event);
  }

  /** Book one finished attempt. Never throws. */
  record(event: CanonicalUsageEvent): void {
    try {
      const held = this.reservations.release(event.attemptId);
      const limits = this.options.limits[event.provider];
      if (!limits || event.routing.credentialClass === 'subscription') {
        return;
      }
      const now = this.now();
      // Providers count cached input toward their per-minute token limits.
      const tokens =
        uncachedInputTokens(
          event.provider,
          event.nativeModel ?? '',
          event.inputTokens ?? 0,
          event.cacheReadTokens ?? 0,
        ) +
        (event.cacheReadTokens ?? 0) +
        (event.cacheWriteShortTokens ?? 0) +
        (event.cacheWriteLongTokens ?? 0) +
        (event.outputTokens ?? 0);
      const list = this.recent.get(event.provider) ?? [];
      list.push([now, tokens]);
      this.recent.set(
        event.provider,
        list.filter(([t]) => now - t < MINUTE),
      );
      const usd = costOrHeld(event, this.options.price(event), held);
      if (usd === undefined || usd <= 0) {
        return;
      }
      const days = (this.spend[event.provider] ??= {});
      days[day(now)] = (days[day(now)] ?? 0) + usd;
      this.checkThresholds(event.provider, limits, now);
      this.persist(now);
    } catch {
      // Accounting must never fail the request that produced the event.
    }
  }

  /** USD spent on `provider` in its current period. */
  spent(provider: string): number {
    const limits = this.options.limits[provider];
    if (!limits) {
      return 0;
    }
    const { days } = periodDays(limits.period, this.now());
    const byDay = this.spend[provider] ?? {};
    return days.reduce((sum, d) => sum + (byDay[d] ?? 0), 0);
  }

  /**
   * Whether a hop to `provider` for `model` is within its limits. An empty
   * model (a token count) skips the model check.
   */
  check(provider: string, model: string): LimitCheck {
    const limits = this.options.limits[provider];
    if (!limits) {
      return { allowed: true };
    }
    const refuse = (kind: string): LimitCheck => ({
      allowed: false,
      reason: `limits:${kind}:${provider}`,
    });
    if (limits.models && model !== '' && !modelAllowed(limits.models, model)) {
      return refuse('model');
    }
    if (
      limits.budgetUsd !== undefined &&
      this.spent(provider) + this.reservations.held(provider) >=
        limits.budgetUsd
    ) {
      return refuse('budget');
    }
    const now = this.now();
    const recent = (this.recent.get(provider) ?? []).filter(
      ([t]) => now - t < MINUTE,
    );
    if (limits.rpm !== undefined && recent.length >= limits.rpm) {
      return refuse('rpm');
    }
    const tokens = recent.reduce((sum, [, n]) => sum + n, 0);
    if (limits.tpm !== undefined && tokens >= limits.tpm) {
      return refuse('tpm');
    }
    return { allowed: true };
  }

  private checkThresholds(
    provider: string,
    limits: ProviderLimits,
    now: number,
  ): void {
    const budget = limits.budgetUsd;
    if (budget === undefined || budget <= 0) {
      return;
    }
    const { key } = periodDays(limits.period, now);
    const spendUsd = this.spent(provider);
    // Only the highest crossed threshold alerts; lower ones are marked so a
    // first reading past two thresholds raises one alert.
    const crossed = [...limits.alertThresholds]
      .sort((a, b) => b - a)
      .filter((t) => (spendUsd / budget) * 100 >= t);
    let alerted = false;
    for (const threshold of crossed) {
      const id = `${provider}|${key}|${threshold}`;
      if (this.fired.has(id)) {
        alerted = true;
        continue;
      }
      this.fired.add(id);
      if (!alerted) {
        alerted = true;
        this.options.onThreshold?.({
          provider,
          threshold,
          spendUsd,
          budgetUsd: budget,
          period: limits.period,
          periodKey: key,
        });
      }
    }
  }

  private persist(now: number): void {
    const file = this.options.file;
    if (!file) {
      return;
    }
    const oldest = day(now - KEEP_DAYS * DAY);
    for (const days of Object.values(this.spend)) {
      for (const d of Object.keys(days)) {
        if (d < oldest) {
          delete days[d];
        }
      }
    }
    // Fired keys of periods that have ended are dropped with their days.
    const fired = [...this.fired].filter((f) => {
      const key = f.split('|')[1] ?? '';
      const first = key.includes(':') ? key.split(':')[1] : key;
      return first >= oldest.slice(0, first.length);
    });
    const body: LimitsFile = { spend: this.spend, fired: fired.sort() };
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
    renameSync(tmp, file);
  }
}
