/**
 * Fetching and keeping the local price snapshot (Task 25; D-013).
 *
 * The store loads the last snapshot from disk at startup, so prices are
 * available immediately after a restart, and refreshes it from Tokemetry when
 * it expires. A failed refresh keeps the previous snapshot (flagged stale once
 * expired) and records the error for the budget status; it never clears prices
 * and never blocks a request.
 */

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import {
  isPriceSnapshot,
  isStale,
  snapshotFromRateCards,
  type PriceSnapshot,
} from './snapshot.js';

/** The fetch the client uses: the egress-guarded fetch in production. */
export type PricingFetch = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string> },
) => Promise<{ status: number; json(): Promise<unknown> }>;

/** Where and how to fetch Tokemetry rate cards. */
export interface TokemetryPricingSource {
  baseUrl: string;
  /** Bearer token with the `query:read` scope. */
  token: string;
  fetch: PricingFetch;
}

/**
 * Fetch Tokemetry's rate cards active today and build a snapshot.
 * @throws {Error} on a network failure, a non-200 status (401: bad token, 403:
 *   token lacks `query:read`) or a malformed body.
 */
export async function fetchTokemetryPricing(
  source: TokemetryPricingSource,
  options: { now: Date; ttlMs: number },
): Promise<PriceSnapshot> {
  const activeOn = options.now.toISOString().slice(0, 10);
  const url = `${source.baseUrl.replace(/\/+$/, '')}/api/v2/pricing?active_on=${activeOn}`;
  const res = await source.fetch(url, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${source.token}`,
    },
  });
  if (res.status !== 200) {
    const hint =
      res.status === 401
        ? ' (token missing or invalid)'
        : res.status === 403
          ? ' (token lacks the query:read scope)'
          : '';
    throw new Error(`Tokemetry pricing returned HTTP ${res.status}${hint}`);
  }
  return snapshotFromRateCards(await res.json(), {
    now: options.now,
    ttlMs: options.ttlMs,
    activeOn,
  });
}

/** Pricing health, as the budget status reports it. */
export interface PricingStats {
  /** Models with at least an input and output price. */
  knownModels: number;
  fetchedAt?: string;
  expiresAt?: string;
  /** True when there is no snapshot or it is past its expiry. */
  stale: boolean;
  /** The last refresh failure, if the latest attempt failed. */
  lastError?: string;
}

/** What the budget and anomaly sinks read prices from. */
export interface PriceSource {
  current(): PriceSnapshot | undefined;
  stats(): PricingStats;
  /** Start a background refresh when the snapshot is missing or expired. */
  refreshIfExpired(): void;
}

/** Options for {@link PriceSnapshotStore}. */
export interface PriceSnapshotStoreOptions {
  /** Snapshot file; omit to keep the snapshot in memory only. */
  path?: string;
  /** Builds a fresh snapshot; omit for a store that only reads the file. */
  fetchSnapshot?: () => Promise<PriceSnapshot>;
  now?: () => Date;
  warn?: (message: string) => void;
  /**
   * Wait after a failed refresh before {@link PriceSnapshotStore.refreshIfExpired}
   * tries again, doubled per consecutive failure (Task 54.11). Default
   * {@link DEFAULT_PRICING_RETRY_BASE_MS}.
   */
  retryBaseMs?: number;
  /** Longest such wait. Default {@link DEFAULT_PRICING_RETRY_MAX_MS}. */
  retryMaxMs?: number;
}

/**
 * Back-off after a failed price refresh (Task 54.11): without it, an expired
 * snapshot and an unreachable Tokemetry meant a fetch and a warning for every
 * request.
 */
export const DEFAULT_PRICING_RETRY_BASE_MS = 5_000;
export const DEFAULT_PRICING_RETRY_MAX_MS = 300_000;

/** The process-wide holder of the current price snapshot. */
export class PriceSnapshotStore implements PriceSource {
  private snapshot: PriceSnapshot | undefined;
  private inFlight: Promise<void> | undefined;
  private lastError: string | undefined;
  private failures = 0;
  private retryAt = 0;
  private readonly now: () => Date;
  private readonly warn: (message: string) => void;

  constructor(private readonly options: PriceSnapshotStoreOptions) {
    this.now = options.now ?? (() => new Date());
    this.warn = options.warn ?? (() => undefined);
  }

  /** Load the persisted snapshot, if any. A missing or foreign file is ignored. */
  load(): void {
    if (!this.options.path) {
      return;
    }
    let raw: string;
    try {
      raw = readFileSync(this.options.path, 'utf8');
    } catch {
      return; // first run: nothing persisted yet
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPriceSnapshot(parsed)) {
        this.snapshot = parsed;
      } else {
        this.warn(
          `pricing: ignoring ${this.options.path}: not a snapshot this version can read`,
        );
      }
    } catch {
      this.warn(`pricing: ignoring ${this.options.path}: not valid JSON`);
    }
  }

  current(): PriceSnapshot | undefined {
    return this.snapshot;
  }

  stats(): PricingStats {
    const s = this.snapshot;
    return {
      knownModels: s
        ? Object.values(s.models).filter(
            (r) => r.input !== undefined && r.output !== undefined,
          ).length
        : 0,
      fetchedAt: s?.fetchedAt,
      expiresAt: s?.expiresAt,
      stale: !s || isStale(s, this.now()),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * Fetch a fresh snapshot and persist it. Concurrent calls share one fetch.
   * A failure keeps the previous snapshot and is recorded, never thrown.
   */
  refresh(): Promise<void> {
    const fetchSnapshot = this.options.fetchSnapshot;
    if (!fetchSnapshot) {
      return Promise.resolve();
    }
    this.inFlight ??= (async () => {
      try {
        const next = await fetchSnapshot();
        this.snapshot = next;
        this.lastError = undefined;
        this.failures = 0;
        this.retryAt = 0;
        this.persist(next);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.failures += 1;
        const wait = Math.min(
          this.options.retryMaxMs ?? DEFAULT_PRICING_RETRY_MAX_MS,
          (this.options.retryBaseMs ?? DEFAULT_PRICING_RETRY_BASE_MS) *
            2 ** (this.failures - 1),
        );
        this.retryAt = this.now().getTime() + wait;
        this.warn(
          `pricing: refresh failed: ${this.lastError} (next try in ${Math.round(wait / 1000)}s)`,
        );
      } finally {
        this.inFlight = undefined;
      }
    })();
    return this.inFlight;
  }

  /**
   * Start a refresh when the snapshot is missing or expired, unless a recent
   * failure is still backing off (Task 54.11). {@link refresh} itself always
   * tries.
   */
  refreshIfExpired(): void {
    const now = this.now();
    if (now.getTime() < this.retryAt) {
      return;
    }
    if (!this.snapshot || isStale(this.snapshot, now)) {
      void this.refresh();
    }
  }

  /** Write atomically (temp file + rename) so a crash never leaves half a file. */
  private persist(snapshot: PriceSnapshot): void {
    const path = this.options.path;
    if (!path) {
      return;
    }
    try {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
      renameSync(tmp, path);
    } catch (err) {
      this.warn(
        `pricing: could not save ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
