/**
 * Local price snapshot (Task 25; D-013).
 *
 * Tokemetry is the pricing authority. aipp keeps a versioned, expiring copy of
 * its current rate cards for one purpose: estimating cost for budget and
 * anomaly decisions before Tokemetry has seen the event. A model the snapshot
 * does not price is reported as unpriced (undefined), never as $0.
 *
 * Tokemetry's `GET /api/v2/pricing` returns a bare array of rate cards, one
 * row per (provider, native_model, unit_type, ...) grain, with `unit_price` a
 * decimal string in USD per single unit (docs/architecture/pricing-v2.md in the
 * Tokemetry repo). This module pivots the token units into one rate set per
 * model.
 */

import { speaksAnthropicMessages } from '../../models/claude-platforms.js';
import {
  anthropicModelOf,
  platformPriceFactor,
} from '../../models/claude-platforms.js';
import { uncachedInputTokens } from '../../lifecycle/usage-event.js';

/** Bumped when the persisted snapshot shape changes. */
export const PRICE_SNAPSHOT_SCHEMA_VERSION = 1;

/** USD per single token, per billed category. Absent means not priced. */
export interface TokenRates {
  input?: number;
  output?: number;
  cacheRead?: number;
  /** Anthropic 5-minute cache write (`cache_write_short_token`). */
  cacheWriteShort?: number;
  /** Anthropic 1-hour cache write (`cache_write_long_token`). */
  cacheWriteLong?: number;
}

/** A versioned, expiring copy of Tokemetry's current token prices. */
export interface PriceSnapshot {
  schemaVersion: typeof PRICE_SNAPSHOT_SCHEMA_VERSION;
  source: 'tokemetry';
  /** ISO time the rate cards were fetched. */
  fetchedAt: string;
  /** ISO time after which the snapshot is stale and should be refreshed. */
  expiresAt: string;
  /** The `active_on` date the rate cards were requested for (YYYY-MM-DD). */
  activeOn: string;
  /** Rates keyed by `provider/native_model`. */
  models: Record<string, TokenRates>;
}

/** One Tokemetry rate card (`RateCardOut`), as far as this module reads it. */
interface RateCard {
  provider: string;
  native_model: string;
  unit_type: string;
  effective_from: string;
  currency: string;
  region: string | null;
  service_tier: string | null;
  mode: string;
  context_bracket: string | null;
  unit_price: string;
  priority: number;
  override: boolean;
}

/** Tokemetry token unit types and the rate field each one fills. */
const UNIT_FIELDS: Readonly<Record<string, keyof TokenRates>> = {
  input_token: 'input',
  output_token: 'output',
  cache_read_token: 'cacheRead',
  cache_write_short_token: 'cacheWriteShort',
  cache_write_long_token: 'cacheWriteLong',
};

/** Thrown when a rate-card response is not the documented shape. */
export class PriceSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PriceSnapshotError';
  }
}

function isRateCard(value: unknown): value is RateCard {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.provider === 'string' &&
    typeof r.native_model === 'string' &&
    typeof r.unit_type === 'string' &&
    typeof r.effective_from === 'string' &&
    typeof r.currency === 'string' &&
    typeof r.mode === 'string' &&
    (typeof r.unit_price === 'string' || typeof r.unit_price === 'number') &&
    typeof r.priority === 'number' &&
    typeof r.override === 'boolean'
  );
}

/**
 * True when `a` should win over `b` for the same grain, following Tokemetry's
 * precedence after the tier and bracket filter: higher priority, then
 * override, then the latest effective date.
 */
function wins(a: RateCard, b: RateCard): boolean {
  if (a.priority !== b.priority) {
    return a.priority > b.priority;
  }
  if (a.override !== b.override) {
    return a.override;
  }
  return a.effective_from > b.effective_from;
}

/**
 * Build a snapshot from a `GET /api/v2/pricing?active_on=<date>` response.
 * Only the base grain is kept: USD, realtime mode, no region, service tier or
 * context bracket (Tokemetry's importers do not populate brackets today), and
 * the five token units above. Reasoning tokens are not priced separately:
 * providers count them inside output tokens.
 *
 * `unit_price` is a decimal string; it is read as a JS number. For an estimate
 * used in admission decisions, double precision (15-17 significant digits) is
 * ample; Tokemetry keeps the exact decimal for reporting.
 *
 * @throws {PriceSnapshotError} when the body is not an array of rate cards.
 */
export function snapshotFromRateCards(
  body: unknown,
  options: { now: Date; ttlMs: number; activeOn: string },
): PriceSnapshot {
  if (!Array.isArray(body)) {
    throw new PriceSnapshotError(
      'pricing response is not an array of rate cards',
    );
  }
  const best = new Map<string, RateCard>();
  for (const row of body) {
    if (!isRateCard(row)) {
      throw new PriceSnapshotError(
        'pricing response contains a malformed rate card',
      );
    }
    if (
      !(row.unit_type in UNIT_FIELDS) ||
      row.currency !== 'USD' ||
      row.mode !== 'realtime' ||
      row.region !== null ||
      row.service_tier !== null ||
      row.context_bracket !== null
    ) {
      continue;
    }
    const grain = `${row.provider}/${row.native_model}\u0000${row.unit_type}`;
    const current = best.get(grain);
    if (!current || wins(row, current)) {
      best.set(grain, row);
    }
  }
  const models: Record<string, TokenRates> = {};
  for (const row of best.values()) {
    const price = Number(row.unit_price);
    if (!Number.isFinite(price) || price < 0) {
      throw new PriceSnapshotError(
        `rate card for ${row.provider}/${row.native_model} has an invalid unit_price`,
      );
    }
    const key = `${row.provider}/${row.native_model}`;
    (models[key] ??= {})[UNIT_FIELDS[row.unit_type]] = price;
  }
  // Task 143: a price list that prices nothing is a failed answer (a rebuilt
  // database, an importer that did not run). Taken as prices it would replace
  // good ones, and every spending cap would see requests that cost nothing.
  if (
    !Object.values(models).some(
      (r) => r.input !== undefined && r.output !== undefined,
    )
  ) {
    throw new PriceSnapshotError(
      'pricing response has no model with an input and an output price',
    );
  }
  return {
    schemaVersion: PRICE_SNAPSHOT_SCHEMA_VERSION,
    source: 'tokemetry',
    fetchedAt: options.now.toISOString(),
    expiresAt: new Date(options.now.getTime() + options.ttlMs).toISOString(),
    activeOn: options.activeOn,
    models,
  };
}

/** A line that says a report used expired prices, or undefined (Task 146). */
export function priceAgeNote(
  snapshot: PriceSnapshot | undefined,
  now: Date,
): string | undefined {
  return snapshot && isStale(snapshot, now)
    ? `NOTE: these prices expired; they were fetched ${snapshot.fetchedAt}.`
    : undefined;
}

/**
 * Price the `usage` of an Anthropic message the gateway answered with, whatever
 * provider served it (Task 146). In that shape the input leaves cached tokens
 * out. {@link priceUsage} takes a provider's own counts, in which most include
 * them, so they are put back first; without that they were subtracted twice.
 */
export function priceMessagesUsage(
  snapshot: PriceSnapshot | undefined,
  model: { provider: string; model: string },
  usage: Readonly<Record<string, unknown>>,
): number | undefined {
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const read = count(usage.cache_read_input_tokens);
  const written = count(usage.cache_creation_input_tokens);
  const split = usage.cache_creation as
    { ephemeral_1h_input_tokens?: unknown } | null | undefined;
  const long = Math.min(written, count(split?.ephemeral_1h_input_tokens));
  const fresh = count(usage.input_tokens);
  return priceUsage(snapshot, {
    ...model,
    inputTokens: speaksAnthropicMessages(model.provider, model.model)
      ? fresh
      : fresh + read,
    outputTokens: count(usage.output_tokens),
    cacheReadTokens: read,
    cacheWriteShortTokens: written - long,
    cacheWriteLongTokens: long,
  });
}

/** True when a persisted value is a snapshot this version can use. */
export function isPriceSnapshot(value: unknown): value is PriceSnapshot {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const s = value as Record<string, unknown>;
  return (
    s.schemaVersion === PRICE_SNAPSHOT_SCHEMA_VERSION &&
    s.source === 'tokemetry' &&
    typeof s.fetchedAt === 'string' &&
    typeof s.expiresAt === 'string' &&
    typeof s.models === 'object' &&
    s.models !== null
  );
}

/** True once the snapshot is past its expiry. */
export function isStale(snapshot: PriceSnapshot, now: Date): boolean {
  return now.getTime() >= Date.parse(snapshot.expiresAt);
}

/**
 * The rates for a model: exact `provider/model` first, then the model with a
 * trailing date stamp removed (`claude-haiku-4-5-20251001` ->
 * `claude-haiku-4-5`), as Tokemetry's resolver does.
 */
export function ratesFor(
  snapshot: PriceSnapshot,
  provider: string,
  model: string,
): TokenRates | undefined {
  const direct =
    snapshot.models[`${provider}/${model}`] ??
    snapshot.models[`${provider}/${model.replace(/-\d{8}$/, '')}`];
  if (direct) {
    return direct;
  }
  // Task 107: Claude on Bedrock or Vertex has no rate card of its own in
  // the snapshot. It is priced from the Anthropic card of the same model,
  // with the platform's premium for a regional endpoint. A card for the
  // platform id itself, when the snapshot has one, wins above.
  const anthropicModel = anthropicModelOf(provider, model);
  if (anthropicModel === undefined) {
    return undefined;
  }
  const base = ratesFor(snapshot, 'anthropic', anthropicModel);
  const factor = platformPriceFactor(provider, model);
  if (!base || factor === 1) {
    return base;
  }
  return Object.fromEntries(
    Object.entries(base).map(([k, v]) => [
      k,
      typeof v === 'number' ? v * factor : v,
    ]),
  ) as TokenRates;
}

/** Token counts to price, as the usage event carries them. */
export interface UsageToPrice {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteShortTokens?: number;
  cacheWriteLongTokens?: number;
}

/**
 * Estimated USD cost of one usage record, or undefined when the model, or a
 * category with a non-zero count, has no price in the snapshot.
 *
 * Anthropic reports `input_tokens` excluding cache reads and writes, so the
 * categories add up. OpenAI-format providers report cached tokens as a subset
 * of the prompt count, so fresh input is the prompt minus the cache reads.
 */
export function priceUsage(
  snapshot: PriceSnapshot | undefined,
  usage: UsageToPrice,
): number | undefined {
  if (!snapshot) {
    return undefined;
  }
  const rates = ratesFor(snapshot, usage.provider, usage.model);
  if (!rates || rates.input === undefined || rates.output === undefined) {
    return undefined;
  }
  const cacheRead = usage.cacheReadTokens ?? 0;
  const freshInput = uncachedInputTokens(
    usage.provider,
    usage.model,
    usage.inputTokens,
    cacheRead,
  );
  const parts: Array<[number, number | undefined]> = [
    [freshInput, rates.input],
    [usage.outputTokens, rates.output],
    [cacheRead, rates.cacheRead],
    [usage.cacheWriteShortTokens ?? 0, rates.cacheWriteShort],
    [usage.cacheWriteLongTokens ?? 0, rates.cacheWriteLong],
  ];
  let cost = 0;
  for (const [tokens, rate] of parts) {
    if (tokens === 0) {
      continue;
    }
    if (rate === undefined) {
      return undefined; // a billed category without a price: unpriced, not $0
    }
    cost += tokens * rate;
  }
  return cost;
}
