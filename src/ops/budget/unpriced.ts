/**
 * What a hop costs when the price snapshot does not say (Task 102).
 *
 * Before, a model without a price reserved nothing at admission and booked
 * nothing when it finished, so a ceiling could be passed without a trace
 * beyond a counter that was lost at restart. Now a missing price is replaced
 * by a deliberately high one:
 *
 * - a provider listed in `freeProviders` (a local runtime such as Ollama)
 *   costs nothing;
 * - a model that has input and output prices but lacks one for a billed
 *   category (cache read, cache write) has that category priced from its
 *   input price times a multiplier;
 * - a model with no price at all is priced at the configured fallback rate
 *   or, when none is configured, at the highest input and the highest output
 *   price the snapshot holds for any model of the same provider.
 *
 * Only when none of these applies (no snapshot, or a provider the snapshot
 * does not know and no configured rate) is a hop still unpriced. With
 * `action: 'refuse'` a hop that needs a fallback price is not sent at all.
 */

import {
  priceUsage,
  ratesFor,
  PRICE_SNAPSHOT_SCHEMA_VERSION,
  type PriceSnapshot,
  type TokenRates,
  type UsageToPrice,
} from '../pricing/snapshot.js';

/** Settings for missing prices (config `budget.unpriced`). */
export interface UnpricedSettings {
  /**
   * `fallback`: send the hop and account for it at the fallback price.
   * `refuse`: do not send a hop whose model has no price of its own.
   */
  action: 'fallback' | 'refuse';
  /**
   * The fallback price in USD per million tokens. Used only when both are
   * set; otherwise the provider's most expensive known model is used.
   */
  inputUsdPerMTok?: number;
  outputUsdPerMTok?: number;
  /** Providers whose traffic is not API spend (local runtimes). */
  freeProviders: string[];
  /** Price of a cache read as a multiple of input, when it has no price. */
  cacheReadMultiplier: number;
  /** The same for a 5-minute cache write. */
  cacheWriteShortMultiplier: number;
  /** The same for a 1-hour cache write. */
  cacheWriteLongMultiplier: number;
}

/** Documented defaults; overridden by `budget.unpriced`. */
export const DEFAULT_UNPRICED_SETTINGS: Readonly<UnpricedSettings> =
  Object.freeze({
    action: 'fallback',
    freeProviders: ['ollama'],
    // A cache read never costs more than fresh input.
    cacheReadMultiplier: 1,
    // Anthropic's published cache write prices: 1.25x input for the
    // 5-minute cache, 2x for the 1-hour cache.
    cacheWriteShortMultiplier: 1.25,
    cacheWriteLongMultiplier: 2,
  });

/** Where a price came from. */
export type PriceBasis =
  /** The snapshot priced every billed category. */
  | 'snapshot'
  /** At least one rate was a fallback (see the file comment). */
  | 'fallback'
  /** A free provider. */
  | 'free'
  /** No price and nothing to fall back on. */
  | 'unpriced';

/** A cost and how it was arrived at. */
export interface PricedUsage {
  /** Undefined only when `basis` is `unpriced`. */
  usd: number | undefined;
  basis: PriceBasis;
}

const PER_MILLION = 1_000_000;

/**
 * The highest input and the highest output price the snapshot holds for
 * `provider`, taken separately, or undefined when it prices none of the
 * provider's models.
 */
export function mostExpensiveRates(
  snapshot: PriceSnapshot | undefined,
  provider: string,
): { input: number; output: number } | undefined {
  if (!snapshot) {
    return undefined;
  }
  let input: number | undefined;
  let output: number | undefined;
  const prefix = `${provider}/`;
  for (const [key, rates] of Object.entries(snapshot.models)) {
    if (
      !key.startsWith(prefix) ||
      rates.input === undefined ||
      rates.output === undefined
    ) {
      continue;
    }
    input = Math.max(input ?? 0, rates.input);
    output = Math.max(output ?? 0, rates.output);
  }
  return input === undefined || output === undefined
    ? undefined
    : { input, output };
}

/**
 * Complete rates for a model the snapshot prices partly or not at all, or
 * undefined when there is nothing to fall back on.
 */
export function fallbackRates(
  snapshot: PriceSnapshot | undefined,
  provider: string,
  model: string,
  settings: UnpricedSettings,
): Required<TokenRates> | undefined {
  const own = snapshot ? ratesFor(snapshot, provider, model) : undefined;
  const configured =
    settings.inputUsdPerMTok !== undefined &&
    settings.outputUsdPerMTok !== undefined
      ? {
          input: settings.inputUsdPerMTok / PER_MILLION,
          output: settings.outputUsdPerMTok / PER_MILLION,
        }
      : undefined;
  const base =
    own?.input !== undefined && own.output !== undefined
      ? { input: own.input, output: own.output }
      : (configured ?? mostExpensiveRates(snapshot, provider));
  if (!base) {
    return undefined;
  }
  return {
    input: base.input,
    output: base.output,
    cacheRead: own?.cacheRead ?? base.input * settings.cacheReadMultiplier,
    cacheWriteShort:
      own?.cacheWriteShort ?? base.input * settings.cacheWriteShortMultiplier,
    cacheWriteLong:
      own?.cacheWriteLong ?? base.input * settings.cacheWriteLongMultiplier,
  };
}

/**
 * The cost of one usage record, from the snapshot where it has the prices
 * and from the fallback rules where it does not.
 */
export function priceWithFallback(
  snapshot: PriceSnapshot | undefined,
  usage: UsageToPrice,
  settings: UnpricedSettings = DEFAULT_UNPRICED_SETTINGS,
): PricedUsage {
  if (settings.freeProviders.includes(usage.provider)) {
    return { usd: 0, basis: 'free' };
  }
  const exact = priceUsage(snapshot, usage);
  if (exact !== undefined) {
    return { usd: exact, basis: 'snapshot' };
  }
  const rates = fallbackRates(snapshot, usage.provider, usage.model, settings);
  if (!rates) {
    return { usd: undefined, basis: 'unpriced' };
  }
  // Priced by the one pricing function, so the fresh-input rule per provider
  // (cached tokens inside or beside the prompt count) is the same.
  const usd = priceUsage(
    {
      schemaVersion: PRICE_SNAPSHOT_SCHEMA_VERSION,
      source: 'tokemetry',
      fetchedAt: snapshot?.fetchedAt ?? '',
      expiresAt: snapshot?.expiresAt ?? '',
      activeOn: snapshot?.activeOn ?? '',
      models: { [`${usage.provider}/${usage.model}`]: rates },
    },
    usage,
  );
  return usd === undefined
    ? { usd: undefined, basis: 'unpriced' }
    : { usd, basis: 'fallback' };
}

/** The weaker of two bases: one unpriced or fallback part marks the whole. */
export function combineBasis(a: PriceBasis, b: PriceBasis): PriceBasis {
  const rank: Record<PriceBasis, number> = {
    free: 0,
    snapshot: 1,
    fallback: 2,
    unpriced: 3,
  };
  return rank[a] >= rank[b] ? a : b;
}

/**
 * Whether a model must not be sent to for want of a price: the action is
 * `refuse`, the provider is not a free one, and the snapshot has no input and
 * output price for the model itself. The gateway and `aipp policy explain` both
 * ask here (Task 146).
 */
export function refusesUnpriced(
  settings: UnpricedSettings,
  snapshot: PriceSnapshot | undefined,
  provider: string,
  model: string,
): boolean {
  if (
    settings.action !== 'refuse' ||
    settings.freeProviders.includes(provider)
  ) {
    return false;
  }
  const own = snapshot ? ratesFor(snapshot, provider, model) : undefined;
  return own?.input === undefined || own.output === undefined;
}
