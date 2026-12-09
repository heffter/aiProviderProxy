/**
 * Unified budget enforcement (epic AIPP-11, subtask 11.2; FR-IDENT-006).
 *
 * Collapses the two overlapping legacy trackers (a caps manager and a daily
 * hard-cap tracker) into ONE spend ledger so spend is counted exactly once. A
 * SQLite-backed spend log records every attempt's cost; an in-memory per-window
 * cache serves a fast pre-request check. Daily/hourly/per-request ceilings each
 * have the same configurable breach action (block/warn/downgrade/alert).
 *
 * Cost is derived from token counts against the local Tokemetry price snapshot
 * (Task 25); an unpriced event is counted, never booked as $0. The request path
 * never blocks on the database (writes are synchronous but tiny, and any DB
 * failure degrades to memory-only).
 */

import type Database from 'better-sqlite3';
import { applySqlitePragmas, openDb } from '../sqlite.js';
import { dataFile } from '../trackers/paths.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import { priceUsage, type PriceSnapshot } from '../pricing/snapshot.js';
import type { PricingStats, PriceSource } from '../pricing/store.js';

/**
 * Estimated cost of a usage event with known token counts, from the local
 * Tokemetry price snapshot (Task 25; D-013): the executor's tokens at the
 * event model's price plus each advisor sub-inference at its own model's price
 * (Task 32.4; errata E-02). A provider-reported cost wins. Returns undefined
 * when anything billed is unpriced: an unpriced model is never $0.
 */
export function estimateEventCost(
  event: Pick<
    CanonicalUsageEvent,
    | 'provider'
    | 'nativeModel'
    | 'inputTokens'
    | 'outputTokens'
    | 'cacheReadTokens'
    | 'cacheWriteShortTokens'
    | 'cacheWriteLongTokens'
    | 'costEstimateUsd'
    | 'subInferences'
  >,
  snapshot: PriceSnapshot | undefined,
): number | undefined {
  if (event.costEstimateUsd !== undefined) {
    return event.costEstimateUsd;
  }
  if (event.inputTokens === null || event.outputTokens === null) {
    return undefined;
  }
  let cost = priceUsage(snapshot, {
    provider: event.provider,
    model: event.nativeModel,
    inputTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    cacheReadTokens: event.cacheReadTokens ?? 0,
    cacheWriteShortTokens: event.cacheWriteShortTokens ?? 0,
    cacheWriteLongTokens: event.cacheWriteLongTokens ?? 0,
  });
  for (const sub of event.subInferences ?? []) {
    if (cost === undefined) {
      return undefined;
    }
    // Advisor iterations run on the same provider as the executor.
    const subCost = priceUsage(snapshot, {
      provider: event.provider,
      model: sub.model,
      inputTokens: sub.inputTokens,
      outputTokens: sub.outputTokens,
      cacheReadTokens: sub.cacheReadTokens,
      cacheWriteShortTokens: sub.cacheWriteTokens,
    });
    cost = subCost === undefined ? undefined : cost + subCost;
  }
  return cost;
}

/** The UTC day window key (YYYY-MM-DD) for a timestamp. */
export function dailyWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** The UTC hour window key (YYYY-MM-DDTHH) for a timestamp. */
export function hourlyWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 13);
}

/** The breach action taken when a ceiling is crossed. */
export type BreachAction = 'block' | 'warn' | 'downgrade' | 'alert';

/** Budget configuration. */
export interface BudgetConfig {
  enabled: boolean;
  dailyUsd: number;
  hourlyUsd: number;
  perRequestUsd: number;
  onBreach: BreachAction;
  downgradeTo: string;
  alertThresholds: number[];
}

/** The default budget configuration (disabled). */
export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  enabled: false,
  dailyUsd: 50,
  hourlyUsd: 10,
  perRequestUsd: 2,
  onBreach: 'downgrade',
  downgradeTo: 'claude-sonnet-4-6',
  alertThresholds: [50, 80, 95],
};

/** Which ceiling (if any) a check breached. */
export type BreachType = 'none' | 'daily' | 'hourly' | 'per-request';

/** The outcome of a pre-request budget check. */
export interface BudgetDecision {
  allowed: boolean;
  breached: boolean;
  breachType: BreachType;
  action: 'allow' | BreachAction;
  dailySpend: number;
  hourlySpend: number;
  dailyPercent: number;
  thresholdsCrossed: number[];
}

/** A snapshot of current budget state. */
export interface BudgetStatus {
  enabled: boolean;
  dailySpend: number;
  dailyLimit: number;
  dailyPercent: number;
  hourlySpend: number;
  hourlyLimit: number;
  hourlyPercent: number;
  breached: boolean;
  breachType: BreachType;
  /** Events with unknown usage since start; their spend is not recorded. */
  uncertainEvents: number;
  /**
   * Events billed to the client's Claude subscription since start (Task 33);
   * not API spend, so not recorded against the ceilings.
   */
  subscriptionEvents: number;
  /**
   * What the subscription traffic since start would have cost at API prices
   * (unpriced parts excluded). Never part of the spend above.
   */
  subscriptionEquivalentUsd: number;
  /** Events whose model has no price in the snapshot; their spend is unknown. */
  unpricedEvents: number;
  /** Price snapshot health (Task 25); absent when no price source is wired. */
  pricing?: PricingStats;
}

export interface BudgetManagerOptions {
  dir?: string;
  /** Inject a database (e.g. `new Database(':memory:')`) for tests. */
  database?: Database.Database;
  /** Clock (injected for deterministic tests). */
  now?: () => number;
  /**
   * The local Tokemetry price snapshot (Task 25). Without it every event is
   * unpriced: counted, never recorded as $0 spend.
   */
  pricing?: PriceSource;
}

/** `model` value of the offsetting rows written by {@link BudgetManager.reset}. */
export const RESET_ADJUSTMENT_MODEL = 'adjustment:reset';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spend_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  amount REAL NOT NULL,
  model TEXT NOT NULL,
  daily_window TEXT NOT NULL,
  hourly_window TEXT NOT NULL,
  timestamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spend_daily ON spend_log(daily_window);
CREATE INDEX IF NOT EXISTS idx_spend_hourly ON spend_log(hourly_window);`;

/**
 * The single budget ledger: records spend and answers pre-request checks. Not a
 * sink itself (see BudgetSink), so it can also be consulted synchronously on the
 * request path and by control endpoints.
 */
export class BudgetManager {
  private config: BudgetConfig;
  private readonly db: Database.Database;
  private readonly now: () => number;

  private dailyKey = '';
  private hourlyKey = '';
  private dailyCache = 0;
  private hourlyCache = 0;
  /** Events with unknown usage since start (Task 32); not persisted. */
  private uncertainEvents = 0;
  private subscriptionEvents = 0;
  private subscriptionEquivalentUsd = 0;
  private unpricedEvents = 0;
  private readonly pricing: PriceSource | undefined;
  private readonly firedThresholds = new Set<string>();

  constructor(
    config: BudgetConfig = DEFAULT_BUDGET_CONFIG,
    options: BudgetManagerOptions = {},
  ) {
    this.config = config;
    this.now = options.now ?? Date.now;
    this.pricing = options.pricing;
    this.db = options.database
      ? applySqlitePragmas(options.database)
      : openDb(dataFile('budget.db', options.dir));
    this.db.exec(SCHEMA);
    this.refreshWindows();
  }

  /** Replace the active configuration. */
  updateConfig(config: BudgetConfig): void {
    this.config = config;
  }

  getConfig(): BudgetConfig {
    return { ...this.config };
  }

  /** Recompute the in-memory window caches from the ledger for the current time. */
  private refreshWindows(): void {
    const nowMs = this.now();
    this.dailyKey = dailyWindow(nowMs);
    this.hourlyKey = hourlyWindow(nowMs);
    this.dailyCache = this.sumFor('daily_window', this.dailyKey);
    this.hourlyCache = this.sumFor('hourly_window', this.hourlyKey);
  }

  /** Roll the caches forward when the wall clock crosses a window boundary. */
  private ensureWindows(): void {
    const nowMs = this.now();
    if (dailyWindow(nowMs) !== this.dailyKey) {
      this.dailyKey = dailyWindow(nowMs);
      this.dailyCache = this.sumFor('daily_window', this.dailyKey);
      this.firedThresholds.clear();
    }
    if (hourlyWindow(nowMs) !== this.hourlyKey) {
      this.hourlyKey = hourlyWindow(nowMs);
      this.hourlyCache = this.sumFor('hourly_window', this.hourlyKey);
    }
  }

  private sumFor(
    column: 'daily_window' | 'hourly_window',
    key: string,
  ): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM spend_log WHERE ${column} = ?`,
      )
      .get(key) as { total: number };
    return row.total;
  }

  /**
   * Fast pre-request check against the in-memory caches. When disabled, always
   * allows. A `block` breach denies the request; other actions allow it and let
   * the caller downgrade/warn/alert.
   */
  check(estimatedCost?: number): BudgetDecision {
    if (!this.config.enabled) {
      return this.allowDecision();
    }
    this.ensureWindows();

    const breach = (
      breachType: Exclude<BreachType, 'none'>,
    ): BudgetDecision => ({
      allowed: this.config.onBreach !== 'block',
      breached: true,
      breachType,
      action: this.config.onBreach,
      dailySpend: this.dailyCache,
      hourlySpend: this.hourlyCache,
      dailyPercent: this.dailyPercent(),
      thresholdsCrossed: [],
    });

    if (
      estimatedCost !== undefined &&
      estimatedCost > this.config.perRequestUsd
    ) {
      return breach('per-request');
    }
    if (this.hourlyCache >= this.config.hourlyUsd) {
      return breach('hourly');
    }
    if (this.dailyCache >= this.config.dailyUsd) {
      return breach('daily');
    }

    const thresholdsCrossed: number[] = [];
    for (const threshold of this.config.alertThresholds) {
      const key = `${this.dailyKey}:${threshold}`;
      if (this.dailyPercent() >= threshold && !this.firedThresholds.has(key)) {
        thresholdsCrossed.push(threshold);
      }
    }
    return { ...this.allowDecision(), thresholdsCrossed };
  }

  private allowDecision(): BudgetDecision {
    return {
      allowed: true,
      breached: false,
      breachType: 'none',
      action: 'allow',
      dailySpend: this.dailyCache,
      hourlySpend: this.hourlyCache,
      dailyPercent: this.dailyPercent(),
      thresholdsCrossed: [],
    };
  }

  /** Record spend for a completed request (updates cache + ledger, once). */
  recordSpend(amount: number, model: string): void {
    if (!this.config.enabled || amount <= 0) {
      return;
    }
    this.ensureWindows();
    this.dailyCache += amount;
    this.hourlyCache += amount;
    this.db
      .prepare(
        `INSERT INTO spend_log (amount, model, daily_window, hourly_window, timestamp)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(amount, model, this.dailyKey, this.hourlyKey, this.now());
  }

  /**
   * Record spend derived from a lifecycle event: the provider-reported cost when
   * present, else an estimate from token counts. Exactly one call per attempt.
   */
  recordEvent(event: CanonicalUsageEvent): void {
    this.pricing?.refreshIfExpired();
    // Subscription traffic (Task 33, D-012) is billed to the owner's plan, not
    // to an API key: counting it would trip API ceilings for free usage. Its
    // API-price equivalent is kept apart (Task 25: api_billed vs
    // subscription_equivalent).
    if (event.routing?.credentialClass === 'subscription') {
      this.subscriptionEvents += 1;
      this.subscriptionEquivalentUsd +=
        estimateEventCost(event, this.pricing?.current()) ?? 0;
      return;
    }
    // Unknown usage (Task 32) is never priced as $0 or guessed: it is counted
    // so the gap is visible. Holding a reservation for it is task 36.
    if (
      event.costEstimateUsd === undefined &&
      (event.inputTokens === null || event.outputTokens === null)
    ) {
      this.uncertainEvents += 1;
      return;
    }
    const cost = estimateEventCost(event, this.pricing?.current());
    if (cost === undefined) {
      // Unpriced (Task 25): visible as a count, never booked as $0.
      this.unpricedEvents += 1;
      return;
    }
    if (cost > 0) {
      this.recordSpend(cost, event.nativeModel);
    }
  }

  /** Mark a daily threshold as fired so it is not reported again this window. */
  markThresholdFired(threshold: number): void {
    this.firedThresholds.add(`${this.dailyKey}:${threshold}`);
  }

  /** Current daily spend as a percent of the daily ceiling (0 when uncapped). */
  dailyPercent(): number {
    return this.config.dailyUsd > 0
      ? (this.dailyCache / this.config.dailyUsd) * 100
      : 0;
  }

  getStatus(): BudgetStatus {
    this.ensureWindows();
    let breachType: BreachType = 'none';
    if (this.hourlyCache >= this.config.hourlyUsd) {
      breachType = 'hourly';
    } else if (this.dailyCache >= this.config.dailyUsd) {
      breachType = 'daily';
    }
    return {
      enabled: this.config.enabled,
      dailySpend: this.dailyCache,
      dailyLimit: this.config.dailyUsd,
      dailyPercent: this.dailyPercent(),
      hourlySpend: this.hourlyCache,
      hourlyLimit: this.config.hourlyUsd,
      hourlyPercent:
        this.config.hourlyUsd > 0
          ? (this.hourlyCache / this.config.hourlyUsd) * 100
          : 0,
      breached: breachType !== 'none',
      breachType,
      uncertainEvents: this.uncertainEvents,
      subscriptionEvents: this.subscriptionEvents,
      subscriptionEquivalentUsd: this.subscriptionEquivalentUsd,
      unpricedEvents: this.unpricedEvents,
      ...(this.pricing ? { pricing: this.pricing.stats() } : {}),
    };
  }

  /**
   * Clear today's spend (control-endpoint reset). Spend history is never
   * deleted (PRD v2.3 s9.4: administrative adjustments are separate ledger
   * events): for each hourly window of today an offsetting row
   * (`model = RESET_ADJUSTMENT_MODEL`, negative amount) brings that hour, and
   * therefore the day, back to zero.
   */
  reset(): void {
    const totals = this.db
      .prepare(
        `SELECT hourly_window, SUM(amount) AS total FROM spend_log
         WHERE daily_window = ? GROUP BY hourly_window`,
      )
      .all(this.dailyKey) as Array<{ hourly_window: string; total: number }>;
    const insert = this.db.prepare(
      `INSERT INTO spend_log (amount, model, daily_window, hourly_window, timestamp)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const now = this.now();
    this.db.transaction(() => {
      for (const row of totals) {
        if (row.total !== 0) {
          insert.run(
            -row.total,
            RESET_ADJUSTMENT_MODEL,
            this.dailyKey,
            row.hourly_window,
            now,
          );
        }
      }
    })();
    this.firedThresholds.clear();
    this.refreshWindows();
  }

  close(): void {
    this.db.close();
  }
}
