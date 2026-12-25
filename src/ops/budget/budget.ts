/**
 * Unified budget enforcement (epic AIPP-11, subtask 11.2; FR-IDENT-006).
 *
 * Collapses the two overlapping legacy trackers (a caps manager and a daily
 * hard-cap tracker) into ONE spend ledger so spend is counted exactly once.
 * Since Task 36 the ledger (ledger.ts) holds a durable reservation per
 * dispatched hop: a hop is admitted against booked spend plus open liability,
 * and settled from its usage event. Daily/hourly/per-request ceilings share
 * one breach action (block, the default, or warn/downgrade/alert).
 *
 * Cost is derived from token counts against the local Tokemetry price snapshot
 * (Task 25). A model without a price is reserved and booked at a fallback
 * price (unpriced.ts, Task 102); only when there is nothing to fall back on
 * is an event counted as unpriced, and never booked as $0. Admission is
 * best-effort: liability is an estimate, so this is not a spend guarantee.
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { applySqlitePragmas, openDb, pingDb } from '../sqlite.js';
import { dataFile } from '../trackers/paths.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import { priceUsage, type PriceSnapshot } from '../pricing/snapshot.js';
import type { PricingStats, PriceSource } from '../pricing/store.js';
import {
  assessLiability,
  DEFAULT_LIABILITY_SETTINGS,
  type LiabilitySettings,
} from './liability.js';
import {
  combineBasis,
  DEFAULT_UNPRICED_SETTINGS,
  priceWithFallback,
  refusesUnpriced,
  type PriceBasis,
  type PricedUsage,
  type UnpricedSettings,
} from './unpriced.js';
import {
  ceilingReached,
  decideBreach,
  LedgerBusyError,
  SqliteLedgerStore,
  type Reservation,
  type WindowTotals,
} from './ledger.js';

/** The fields of a usage event its cost is derived from. */
type PricedEvent = Pick<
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
>;

/**
 * The cost of a usage event and where the price came from (Task 102): the
 * executor's tokens at the event model's price plus each advisor
 * sub-inference at its own model's price (Task 32.4; errata E-02). A
 * provider-reported cost wins. With `unpriced` settings a missing price is
 * replaced by the fallback price; without them a missing price leaves the
 * event unpriced, as before Task 102.
 */
export function priceEvent(
  event: PricedEvent,
  snapshot: PriceSnapshot | undefined,
  unpriced?: UnpricedSettings,
): PricedUsage {
  if (event.costEstimateUsd !== undefined) {
    return { usd: event.costEstimateUsd, basis: 'snapshot' };
  }
  if (event.inputTokens === null || event.outputTokens === null) {
    return { usd: undefined, basis: 'unpriced' };
  }
  // Zero tokens cost nothing at any price (a complete upstream error is an
  // estimated zero, Q12), so a missing price must not make it unpriced.
  if (
    event.inputTokens === 0 &&
    event.outputTokens === 0 &&
    !event.cacheReadTokens &&
    !event.cacheWriteShortTokens &&
    !event.cacheWriteLongTokens &&
    !event.subInferences?.length
  ) {
    return { usd: 0, basis: 'snapshot' };
  }
  const price = (usage: Parameters<typeof priceUsage>[1]): PricedUsage => {
    if (unpriced) {
      return priceWithFallback(snapshot, usage, unpriced);
    }
    const usd = priceUsage(snapshot, usage);
    return { usd, basis: usd === undefined ? 'unpriced' : 'snapshot' };
  };
  let total = price({
    provider: event.provider,
    model: event.nativeModel,
    inputTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    cacheReadTokens: event.cacheReadTokens ?? 0,
    cacheWriteShortTokens: event.cacheWriteShortTokens ?? 0,
    cacheWriteLongTokens: event.cacheWriteLongTokens ?? 0,
  });
  for (const sub of event.subInferences ?? []) {
    if (total.usd === undefined) {
      break;
    }
    // Advisor iterations run on the same provider as the executor.
    const part = price({
      provider: event.provider,
      model: sub.model,
      inputTokens: sub.inputTokens,
      outputTokens: sub.outputTokens,
      cacheReadTokens: sub.cacheReadTokens,
      cacheWriteShortTokens: sub.cacheWriteTokens,
    });
    const basis: PriceBasis = combineBasis(total.basis, part.basis);
    total =
      part.usd === undefined
        ? { usd: undefined, basis: 'unpriced' }
        : { usd: total.usd + part.usd, basis };
  }
  return total;
}

/**
 * {@link priceEvent} as a number: the estimated cost of a usage event, or
 * undefined when anything billed has no price (and, with `unpriced`
 * settings, no fallback either). An unpriced model is never $0.
 */
export function estimateEventCost(
  event: PricedEvent,
  snapshot: PriceSnapshot | undefined,
  unpriced?: UnpricedSettings,
): number | undefined {
  return priceEvent(event, snapshot, unpriced).usd;
}

/** The UTC day window key (YYYY-MM-DD) for a timestamp. */
export function dailyWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** The UTC hour window key (YYYY-MM-DDTHH) for a timestamp. */
export function hourlyWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 13);
}

/** The longest month, which the monthly ceiling looks back over. */
export const MIN_RETENTION_DAYS = 31;

/** The breach action taken when a ceiling is crossed. */
export type BreachAction = 'block' | 'warn' | 'downgrade' | 'alert';

/** Budget configuration. */
export interface BudgetConfig {
  enabled: boolean;
  dailyUsd: number;
  hourlyUsd: number;
  perRequestUsd: number;
  /**
   * Ceiling for the UTC calendar month; absent or 0 means none (Task 75.1).
   */
  monthlyUsd?: number;
  onBreach: BreachAction;
  downgradeTo: string;
  alertThresholds: number[];
  /** How admission estimates a hop's worst-case cost (Task 36). */
  admission?: LiabilitySettings;
  /** What a model without a price costs (Task 102); see unpriced.ts. */
  unpriced?: UnpricedSettings;
  /**
   * Ledger rows older than this many days are compacted (Task 57). Default
   * {@link DEFAULT_RETENTION_DAYS}.
   */
  retentionDays?: number;
}

/** Days of full ledger detail kept before compaction (owner decision, Task 57). */
export const DEFAULT_RETENTION_DAYS = 90;
/** How often this process renews its boot heartbeat (Task 57). */
export const DEFAULT_HEARTBEAT_MS = 30_000;
/**
 * A boot whose heartbeat is older than this is dead and its open
 * reservations are recovered. Four missed heartbeats.
 */
export const DEFAULT_BOOT_STALE_MS = 120_000;
/** How often compaction runs (Task 57). */
export const DEFAULT_COMPACT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The default budget configuration (disabled). */
export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  enabled: false,
  dailyUsd: 50,
  hourlyUsd: 10,
  perRequestUsd: 2,
  monthlyUsd: 0,
  // OD-6 (Task 36): a breach blocks unless configured otherwise.
  onBreach: 'block',
  downgradeTo: 'claude-sonnet-4-6',
  alertThresholds: [50, 80, 95],
};

/** Which ceiling (if any) a check breached. */
export type BreachType =
  'none' | 'daily' | 'hourly' | 'monthly' | 'per-request';

/** The window ceilings a downgrade can follow (Task 60.2, 75.1). */
export type WindowBreach = 'daily' | 'hourly' | 'monthly';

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
  /** Admission is soft and liability estimated: not a spend guarantee. */
  enforcement: 'best-effort';
  /** Booked spend today. */
  dailySpend: number;
  /** Reserved liability of open (in-flight or uncertain) requests today. */
  dailyLiability: number;
  dailyLimit: number;
  /** Booked spend plus open liability, as a percent of the daily ceiling. */
  dailyPercent: number;
  hourlySpend: number;
  hourlyLiability: number;
  hourlyLimit: number;
  hourlyPercent: number;
  /** Booked spend this UTC calendar month (Task 75.1). */
  monthlySpend: number;
  monthlyLiability: number;
  /** 0 means no monthly ceiling. */
  monthlyLimit: number;
  monthlyPercent: number;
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
  /**
   * Events this UTC month that could not be priced at all, fallback
   * included; their spend is unknown and not booked. Read from the ledger,
   * so it survives a restart and counts every process (Task 102).
   */
  unpricedEvents: number;
  /**
   * Events this UTC month booked at a fallback price because the snapshot
   * had none (Task 102). Their booked spend is an upper estimate.
   */
  fallbackPricedEvents: number;
  /** Price snapshot health (Task 25); absent when no price source is wired. */
  pricing?: PricingStats;
  /** Reservations left open by a previous run, settled at startup (Task 36). */
  recoveredAtStart: { released: number; uncertain: number };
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
  /**
   * Where budget alerts go (Task 51): threshold crossings, once per threshold
   * per day, and breaches. Absent when alerts are disabled.
   */
  alerts?: BudgetAlertTarget;
  /**
   * How often a ledger write that found the database busy is retried before
   * its error is reported (Task 54.5). Default {@link DEFAULT_BUSY_RETRIES}.
   */
  busyRetries?: number;
  /** First retry delay, doubled each time. Default {@link DEFAULT_BUSY_RETRY_DELAY_MS}. */
  busyRetryDelayMs?: number;
  /** Delay function (injected for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** This process's boot id (Task 57); a random UUID by default. */
  bootId?: string;
  /**
   * Heartbeat and maintenance interval. Default {@link DEFAULT_HEARTBEAT_MS};
   * 0 runs no timer (tests call {@link BudgetManager.maintain}).
   */
  heartbeatMs?: number;
  /** Default {@link DEFAULT_BOOT_STALE_MS}. */
  bootStaleMs?: number;
  /** Default {@link DEFAULT_COMPACT_INTERVAL_MS}. */
  compactIntervalMs?: number;
}

/**
 * Busy-ledger retries (Task 54.5). With SQLite's own busy timeout per try,
 * five retries from 100 ms ride out roughly eight seconds of contention
 * before a spend write is reported as failed.
 */
export const DEFAULT_BUSY_RETRIES = 5;
export const DEFAULT_BUSY_RETRY_DELAY_MS = 100;

/**
 * The alert calls the budget makes. AlertManager implements it; the
 * interface keeps the ledger free of the alert store and webhook delivery.
 */
export interface BudgetAlertTarget {
  /** Returns the alert, or null or undefined when none was sent. */
  fireThreshold(
    threshold: number,
    currentPercent: number,
    currentSpend: number,
    limit: number,
    period?: 'daily' | 'monthly',
  ): unknown;
  fireBreach(breachType: string, currentSpend: number, limit: number): unknown;
}

/** Ledger counter names (per day; see SqliteLedgerStore.bumpCounter). */
const UNPRICED_COUNTER = 'unpriced_events';
const FALLBACK_COUNTER = 'fallback_priced_events';

/** A hop asking for admission (Task 36). */
export interface HopAdmission {
  /** The attempt id; the reservation's idempotency key. */
  attemptId: string;
  logicalRequestId: string;
  provider: string;
  model: string;
  /**
   * Estimated worst-case cost, or undefined when the model has no price and
   * no fallback (then nothing is reserved).
   */
  liabilityUsd: number | undefined;
  /** Commit the dispatch intent with the admission (sent right after). */
  dispatchNow?: boolean;
}

/** The admission decision for one hop. */
export interface HopAdmissionResult {
  admitted: boolean;
  breachType: BreachType;
  action: 'allow' | BreachAction;
  /** False when budgets are off: nothing was reserved. */
  reserved: boolean;
}

/**
 * The single budget ledger: admits hops, settles their reservations from
 * usage events, and answers status and downgrade checks. Not a sink itself
 * (see BudgetSink), so the request path and control endpoints can use it.
 */
export class BudgetManager {
  private config: BudgetConfig;
  private readonly db: Database.Database;
  private readonly ledgerStore: SqliteLedgerStore;
  private readonly now: () => number;

  private dailyKey = '';
  private hourlyKey = '';
  private totalsCache: WindowTotals = {
    dailyCommitted: 0,
    dailyLiability: 0,
    hourlyCommitted: 0,
    hourlyLiability: 0,
    monthlyCommitted: 0,
    monthlyLiability: 0,
  };
  /** Events with unknown usage since start (Task 32); not persisted. */
  private uncertainEvents = 0;
  private subscriptionEvents = 0;
  private readonly busyRetries: number;
  private readonly busyRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private subscriptionEquivalentUsd = 0;
  /** Set by {@link close}; the ledger is not read after it. */
  private closed = false;
  /** The ledger's data version when the totals were last read (Task 102). */
  private seenDataVersion = -1;
  private recovered = { released: 0, uncertain: 0 };
  private readonly bootStaleMs: number;
  private readonly compactIntervalMs: number;
  private lastCompactAt = 0;
  private readonly timer: ReturnType<typeof setInterval> | undefined;
  private readonly pricing: PriceSource | undefined;
  private readonly firedThresholds = new Set<string>();
  private readonly alerts: BudgetAlertTarget | undefined;

  constructor(
    config: BudgetConfig = DEFAULT_BUDGET_CONFIG,
    options: BudgetManagerOptions = {},
  ) {
    this.config = config;
    this.now = options.now ?? Date.now;
    this.pricing = options.pricing;
    this.alerts = options.alerts;
    this.busyRetries = options.busyRetries ?? DEFAULT_BUSY_RETRIES;
    this.busyRetryDelayMs =
      options.busyRetryDelayMs ?? DEFAULT_BUSY_RETRY_DELAY_MS;
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.db = options.database
      ? applySqlitePragmas(options.database)
      : openDb(dataFile('budget.db', options.dir));
    this.ledgerStore = new SqliteLedgerStore(this.db);
    this.bootStaleMs = options.bootStaleMs ?? DEFAULT_BOOT_STALE_MS;
    this.compactIntervalMs =
      options.compactIntervalMs ?? DEFAULT_COMPACT_INTERVAL_MS;
    // Reservations left open by a crash (Task 36): never sent -> released,
    // possibly billed -> uncertain. Only those of boots that stopped their
    // heartbeat (Task 57): another live process keeps its own. Done before
    // the first admission.
    this.ledgerStore.registerBoot(
      options.bootId ?? randomUUID(),
      process.pid,
      this.now(),
    );
    this.recovered = this.ledgerStore.recoverDeadBoots(
      this.now(),
      this.bootStaleMs,
    );
    this.compactIfDue();
    this.refreshWindows();
    const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    if (heartbeatMs > 0) {
      this.timer = setInterval(() => this.maintain(), heartbeatMs);
      // Maintenance never keeps the process alive.
      this.timer.unref();
    }
  }

  /**
   * One maintenance tick (Task 57): renew this boot's heartbeat, recover
   * the reservations of boots that died since, and compact once a day.
   * Best-effort: a busy or closed ledger skips the tick.
   */
  maintain(): void {
    try {
      const now = this.now();
      this.ledgerStore.heartbeat(now);
      const r = this.ledgerStore.recoverDeadBoots(now, this.bootStaleMs);
      if (r.released + r.uncertain > 0) {
        this.recovered = {
          released: this.recovered.released + r.released,
          uncertain: this.recovered.uncertain + r.uncertain,
        };
        this.refreshWindows();
      }
      this.compactIfDue();
    } catch {
      // The next tick tries again.
    }
  }

  /** Compact rows past the retention window, at most once per interval. */
  private compactIfDue(): void {
    const now = this.now();
    if (
      this.lastCompactAt !== 0 &&
      now - this.lastCompactAt < this.compactIntervalMs
    ) {
      return;
    }
    this.lastCompactAt = now;
    // At least a month (Task 143): the monthly ceiling counts these rows.
    const days = Math.max(
      this.config.retentionDays ?? DEFAULT_RETENTION_DAYS,
      MIN_RETENTION_DAYS,
    );
    this.ledgerStore.compact(now - days * 24 * 60 * 60 * 1000, now);
  }

  /** Replace the active configuration. */
  updateConfig(config: BudgetConfig): void {
    this.config = config;
  }

  getConfig(): BudgetConfig {
    return { ...this.config };
  }

  /** The ledger (CLI release and status, tests). */
  get ledger(): SqliteLedgerStore {
    return this.ledgerStore;
  }

  /** Re-read spend and liability for the current windows. */
  private refreshWindows(): void {
    const nowMs = this.now();
    this.dailyKey = dailyWindow(nowMs);
    this.hourlyKey = hourlyWindow(nowMs);
    // Read before the totals: a commit between the two reads is then seen
    // as a change next time, never missed.
    this.seenDataVersion = this.ledgerStore.dataVersion();
    this.totalsCache = this.ledgerStore.totals(this.dailyKey, this.hourlyKey);
  }

  /**
   * Bring the cached totals up to date: roll the windows forward when the
   * wall clock crosses a boundary, and re-read them when another process
   * has written to the ledger since (Task 102). Before, a second process's
   * spend was seen only at the next hour, so `check()`, the downgrade and
   * the status could report a ceiling as not reached when it was.
   */
  private ensureWindows(): void {
    const nowMs = this.now();
    if (dailyWindow(nowMs) !== this.dailyKey) {
      this.firedThresholds.clear();
    }
    if (
      dailyWindow(nowMs) !== this.dailyKey ||
      hourlyWindow(nowMs) !== this.hourlyKey
    ) {
      this.refreshWindows();
      return;
    }
    if (this.closed) {
      return; // a late read during shutdown keeps the last totals
    }
    try {
      if (this.ledgerStore.dataVersion() !== this.seenDataVersion) {
        this.refreshWindows();
      }
    } catch (err) {
      // A busy ledger keeps the cache; admission reads the ledger itself.
      if (!(err instanceof LedgerBusyError)) {
        throw err;
      }
    }
  }

  /** The settings for models without a price. */
  private get unpriced(): UnpricedSettings {
    return this.config.unpriced ?? DEFAULT_UNPRICED_SETTINGS;
  }

  /** Booked spend plus open liability in the daily window. */
  private get dailyCache(): number {
    return this.totalsCache.dailyCommitted + this.totalsCache.dailyLiability;
  }

  private get hourlyCache(): number {
    return this.totalsCache.hourlyCommitted + this.totalsCache.hourlyLiability;
  }

  /** Booked spend plus open liability in the calendar month. */
  private get monthlyCache(): number {
    return (
      this.totalsCache.monthlyCommitted + this.totalsCache.monthlyLiability
    );
  }

  private get monthlyLimit(): number {
    return this.config.monthlyUsd ?? 0;
  }

  /**
   * Fast check against the cached windows (open liability included), used for
   * downgrade and alert thresholds. Admission itself is {@link admit}. When
   * disabled, always allows.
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

    const decided = decideBreach(estimatedCost ?? 0, this.totalsCache, {
      dailyUsd: this.config.dailyUsd,
      hourlyUsd: this.config.hourlyUsd,
      perRequestUsd: this.config.perRequestUsd,
      monthlyUsd: this.monthlyLimit,
    });
    if (decided !== 'none') {
      return breach(decided);
    }

    return { ...this.allowDecision(), thresholdsCrossed: this.newThresholds() };
  }

  /**
   * The model to route to while a daily, hourly or monthly ceiling is reached and
   * `onBreach` is `downgrade` (Task 60.2), else undefined. The per-request
   * ceiling depends on one hop's estimate and is checked at admission.
   */
  breachDowngrade(): { model: string; breachType: WindowBreach } | undefined {
    if (!this.config.enabled || this.config.onBreach !== 'downgrade') {
      return undefined;
    }
    const { breachType } = this.check();
    if (
      breachType !== 'daily' &&
      breachType !== 'hourly' &&
      breachType !== 'monthly'
    ) {
      return undefined;
    }
    return { model: this.config.downgradeTo, breachType };
  }

  /** Daily thresholds reached (spend plus liability) and not yet fired today. */
  private newThresholds(): number[] {
    const percent = this.dailyPercent();
    return this.config.alertThresholds.filter(
      (t) => percent >= t && !this.firedThresholds.has(`${this.dailyKey}:${t}`),
    );
  }

  /**
   * The ledger counter that says a monthly threshold was told (Task 146). In
   * the ledger, as a month outlives a day's memory and a restart; with the
   * ceiling, as another ceiling makes it another warning.
   */
  private monthlyAlertName(threshold: number): string {
    return `monthly_alert:${this.monthlyLimit}:${threshold}`;
  }

  private monthlyPercent(): number {
    return this.monthlyLimit > 0
      ? (this.monthlyCache / this.monthlyLimit) * 100
      : 0;
  }

  /** The same for the UTC month (Task 146): its ceiling had no warning. */
  private newMonthlyThresholds(): number[] {
    if (this.monthlyLimit <= 0) {
      return [];
    }
    const percent = this.monthlyPercent();
    return this.config.alertThresholds.filter(
      (t) =>
        percent >= t &&
        this.ledgerStore.counterForMonth(
          this.monthlyAlertName(t),
          this.dailyKey,
        ) === 0,
    );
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

  /**
   * Soft admission for one hop (Task 36): reserve its estimated liability in
   * the ledger, or refuse it when a ceiling is reached and the action is
   * `block`. Throws LedgerBusyError when the database stays locked.
   */
  async admit(hop: HopAdmission): Promise<HopAdmissionResult> {
    if (!this.config.enabled) {
      return {
        admitted: true,
        breachType: 'none',
        action: 'allow',
        reserved: false,
      };
    }
    this.ensureWindows();
    const result = await this.ledgerStore.admit(
      {
        id: hop.attemptId,
        logicalRequestId: hop.logicalRequestId,
        provider: hop.provider,
        model: hop.model,
        liabilityUsd: hop.liabilityUsd ?? 0,
        now: this.now(),
        dispatchNow: hop.dispatchNow,
      },
      {
        dailyUsd: this.config.dailyUsd,
        hourlyUsd: this.config.hourlyUsd,
        perRequestUsd: this.config.perRequestUsd,
        monthlyUsd: this.monthlyLimit,
        onBreach: this.config.onBreach,
        dailyKey: this.dailyKey,
        hourlyKey: this.hourlyKey,
      },
    );
    this.totalsCache = result.totals;
    this.raiseAlerts(result.breach, hop.liabilityUsd ?? 0);
    return {
      admitted: result.admitted,
      breachType: result.breach,
      action: result.action,
      reserved: result.admitted,
    };
  }

  /**
   * A hop's worst-case cost from the price snapshot and its body, and where
   * the price came from (Task 102). `usd` is undefined only when the model
   * has no price and nothing to fall back on.
   */
  assessHop(provider: string, model: string, body: unknown): PricedUsage {
    this.pricing?.refreshIfExpired();
    return assessLiability(
      this.pricing?.current(),
      { provider, model, body },
      this.config.admission ?? DEFAULT_LIABILITY_SETTINGS,
      this.unpriced,
    );
  }

  /** {@link assessHop} as a number. */
  estimateLiability(
    provider: string,
    model: string,
    body: unknown,
  ): number | undefined {
    return this.assessHop(provider, model, body).usd;
  }

  /**
   * Whether a hop to `provider/model` must not be sent: budgets are on,
   * `budget.unpriced.action` is `refuse`, the provider is not a free one,
   * and the snapshot has no input and output price for the model itself. A
   * priced model that only lacks a cache price is sent.
   */
  refusesUnpriced(provider: string, model: string): boolean {
    if (!this.config.enabled) {
      return false;
    }
    this.pricing?.refreshIfExpired();
    return refusesUnpriced(
      this.unpriced,
      this.pricing?.current(),
      provider,
      model,
    );
  }

  /** Commit the dispatch intent before sending (Task 36). */
  async markDispatched(attemptId: string): Promise<void> {
    if (this.config.enabled) {
      await this.ledgerStore.markDispatched(attemptId, this.now());
    }
  }

  /** Release a reservation whose hop was never sent. */
  async release(attemptId: string): Promise<void> {
    if (this.config.enabled) {
      await this.ledgerStore.release(attemptId, this.now());
      this.totalsCache = this.ledgerStore.totals(this.dailyKey, this.hourlyKey);
    }
  }

  /**
   * Book spend that had no reservation (updates cache + ledger, once).
   *
   * @returns The ledger write. Await it where a failure must be reported: a
   *   discarded rejection would end the process (Task 54.4).
   */
  recordSpend(amount: number, model: string): Promise<void> {
    if (!this.config.enabled || amount <= 0) {
      return Promise.resolve();
    }
    this.ensureWindows();
    const windows = { dailyKey: this.dailyKey, hourlyKey: this.hourlyKey };
    const at = this.now();
    // A write that succeeded only on a retry changed the totals afterwards.
    const written = this.retryBusy(
      () => this.ledgerStore.recordSpend(amount, model, windows, at),
      () => {
        this.totalsCache = this.ledgerStore.totals(
          this.dailyKey,
          this.hourlyKey,
        );
      },
    );
    this.totalsCache = this.ledgerStore.totals(this.dailyKey, this.hourlyKey);
    this.raiseAlerts('none');
    return written;
  }

  /**
   * Run a ledger write, retrying while the database is busy (Task 54.5).
   * Any other error, or a busy one past the limit, is rethrown for the event
   * registry to report. `afterRetry` runs only when a retry was needed.
   */
  private async retryBusy<T>(
    op: () => Promise<T>,
    afterRetry?: () => void,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await op();
        if (attempt > 0) {
          afterRetry?.();
        }
        return result;
      } catch (err) {
        if (!(err instanceof LedgerBusyError) || attempt >= this.busyRetries) {
          throw err;
        }
        await this.sleep(this.busyRetryDelayMs * 2 ** attempt);
      }
    }
  }

  /**
   * Fire budget alerts after the windows changed (Task 51): the breach an
   * admission reported, then each daily threshold crossed (booked spend plus
   * open liability), once per threshold per day. Best-effort: an alert
   * failure never affects admission or settlement.
   */
  private raiseAlerts(breach: BreachType, liabilityUsd = 0): void {
    if (!this.alerts) {
      return;
    }
    try {
      if (breach === 'daily') {
        this.alerts.fireBreach('daily', this.dailyCache, this.config.dailyUsd);
      } else if (breach === 'hourly') {
        this.alerts.fireBreach(
          'hourly',
          this.hourlyCache,
          this.config.hourlyUsd,
        );
      } else if (breach === 'monthly') {
        this.alerts.fireBreach('monthly', this.monthlyCache, this.monthlyLimit);
      } else if (breach === 'per-request') {
        this.alerts.fireBreach(
          'per-request',
          liabilityUsd,
          this.config.perRequestUsd,
        );
      }
      // Independent of any breach: a full hourly window must not hide the
      // daily thresholds (check() reports none while a ceiling is breached).
      this.ensureWindows();
      for (const threshold of this.newThresholds()) {
        const sent = this.alerts.fireThreshold(
          threshold,
          this.dailyPercent(),
          this.dailyCache,
          this.config.dailyUsd,
        );
        // A suppressed alert (cooldown, alerts off) stays due, or the day's
        // threshold would be lost (Task 54.12).
        if (sent !== null && sent !== undefined) {
          this.markThresholdFired(threshold);
        }
      }
      // The highest one reached; those below it are told with it.
      const due = this.newMonthlyThresholds();
      if (due.length > 0) {
        const sent = this.alerts.fireThreshold(
          Math.max(...due),
          this.monthlyPercent(),
          this.monthlyCache,
          this.monthlyLimit,
          'monthly',
        );
        if (sent !== null && sent !== undefined) {
          for (const threshold of due) {
            this.ledgerStore.bumpCounter(
              this.monthlyAlertName(threshold),
              this.dailyKey,
            );
          }
        }
      }
    } catch {
      // Alerts are advisory; the ledger is the source of truth.
    }
  }

  /**
   * Settle spend from a lifecycle event: the provider-reported cost when
   * present, else an estimate from token counts. Exactly one call per attempt.
   * A hop admitted by {@link admit} settles its reservation; any other event
   * books its spend directly.
   */
  async recordEvent(event: CanonicalUsageEvent): Promise<void> {
    this.pricing?.refreshIfExpired();
    // Subscription traffic (Task 33, D-012) is billed to the owner's plan, not
    // to an API key: counting it would trip API ceilings for free usage. Its
    // API-price equivalent is kept apart (Task 25).
    if (event.routing?.credentialClass === 'subscription') {
      this.subscriptionEvents += 1;
      this.subscriptionEquivalentUsd +=
        estimateEventCost(event, this.pricing?.current()) ?? 0;
      return;
    }
    const usageKnown = !(
      event.costEstimateUsd === undefined &&
      (event.inputTokens === null || event.outputTokens === null)
    );
    const priced = usageKnown
      ? priceEvent(event, this.pricing?.current(), this.unpriced)
      : undefined;
    const cost = priced?.usd;
    if (!usageKnown) {
      // Unknown usage (Task 32) is never priced as $0 or guessed; an admitted
      // hop keeps its reserved liability (Task 36).
      this.uncertainEvents += 1;
    } else if (priced?.basis === 'unpriced' || priced?.basis === 'fallback') {
      // Unpriced (Task 25): visible as a count, never booked as $0. Booked
      // at a fallback price (Task 102): counted too, the spend is an upper
      // estimate. Both counts live in the ledger.
      this.count(
        priced.basis === 'unpriced' ? UNPRICED_COUNTER : FALLBACK_COUNTER,
      );
    }
    if (this.config.enabled && event.attemptId) {
      const attemptId = event.attemptId;
      const at = this.now();
      const outcome = await this.retryBusy(() =>
        this.ledgerStore.reconcile(
          attemptId,
          { actualUsd: cost, usageKnown },
          at,
        ),
      );
      if (outcome !== 'no-reservation') {
        this.ensureWindows();
        this.totalsCache = this.ledgerStore.totals(
          this.dailyKey,
          this.hourlyKey,
        );
        this.raiseAlerts('none');
        return;
      }
    }
    if (cost !== undefined && cost > 0) {
      await this.recordSpend(cost, event.nativeModel);
    }
  }

  /**
   * Add one to a ledger counter for today. Written at once, so that a status
   * read right after the event sees it. A busy ledger is retried in the
   * background; a counter never fails the settlement that follows it.
   */
  private count(name: string): void {
    this.ensureWindows();
    const dailyKey = this.dailyKey;
    try {
      this.ledgerStore.bumpCounter(name, dailyKey);
    } catch (err) {
      if (!(err instanceof LedgerBusyError)) {
        throw err;
      }
      void this.retryBusy(async () =>
        this.ledgerStore.bumpCounter(name, dailyKey),
      ).catch(() => undefined);
    }
  }

  /** Audited manual release of an uncertain reservation (Task 36). */
  async releaseUncertain(
    attemptId: string,
    audit: { reason: string; actor: string; actualUsd?: number },
  ): Promise<Reservation> {
    const released = await this.ledgerStore.manualRelease(
      attemptId,
      audit,
      this.now(),
    );
    this.refreshWindows();
    return released;
  }

  /** Mark a daily threshold as fired so it is not reported again this window. */
  markThresholdFired(threshold: number): void {
    this.firedThresholds.add(`${this.dailyKey}:${threshold}`);
  }

  /** Daily spend plus open liability as a percent of the ceiling (0 when uncapped). */
  dailyPercent(): number {
    return this.config.dailyUsd > 0
      ? (this.dailyCache / this.config.dailyUsd) * 100
      : 0;
  }

  getStatus(): BudgetStatus {
    this.ensureWindows();
    let breachType: BreachType = 'none';
    if (ceilingReached(this.hourlyCache, this.config.hourlyUsd)) {
      breachType = 'hourly';
    } else if (ceilingReached(this.dailyCache, this.config.dailyUsd)) {
      breachType = 'daily';
    } else if (ceilingReached(this.monthlyCache, this.monthlyLimit)) {
      breachType = 'monthly';
    }
    return {
      enabled: this.config.enabled,
      enforcement: 'best-effort',
      dailySpend: this.totalsCache.dailyCommitted,
      dailyLiability: this.totalsCache.dailyLiability,
      dailyLimit: this.config.dailyUsd,
      dailyPercent: this.dailyPercent(),
      hourlySpend: this.totalsCache.hourlyCommitted,
      hourlyLiability: this.totalsCache.hourlyLiability,
      hourlyLimit: this.config.hourlyUsd,
      hourlyPercent:
        this.config.hourlyUsd > 0
          ? (this.hourlyCache / this.config.hourlyUsd) * 100
          : 0,
      monthlySpend: this.totalsCache.monthlyCommitted,
      monthlyLiability: this.totalsCache.monthlyLiability,
      monthlyLimit: this.monthlyLimit,
      monthlyPercent:
        this.monthlyLimit > 0
          ? (this.monthlyCache / this.monthlyLimit) * 100
          : 0,
      breached: breachType !== 'none',
      breachType,
      uncertainEvents: this.uncertainEvents,
      subscriptionEvents: this.subscriptionEvents,
      subscriptionEquivalentUsd: this.subscriptionEquivalentUsd,
      unpricedEvents: this.ledgerStore.counterForMonth(
        UNPRICED_COUNTER,
        this.dailyKey,
      ),
      fallbackPricedEvents: this.ledgerStore.counterForMonth(
        FALLBACK_COUNTER,
        this.dailyKey,
      ),
      recoveredAtStart: { ...this.recovered },
      ...(this.pricing ? { pricing: this.pricing.stats() } : {}),
    };
  }

  /** Throws unless the database answers a query (readiness, Task 115). */
  ping(): void {
    pingDb(this.db);
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
    }
    try {
      // Graceful exit: anything still open is recoverable at once.
      this.ledgerStore.endBoot();
    } catch {
      // Closing anyway.
    }
    this.db.close();
  }
}
