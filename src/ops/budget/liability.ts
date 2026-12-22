/**
 * Worst-case cost estimate for admitting a hop (Task 36).
 *
 * Input is estimated from the request body's text: every string counts at
 * `charsPerToken`, except base64 image and document payloads, which are
 * billed per image rather than per character and count as `imageTokens`
 * each. Output is the request's own maximum output tokens, or a default.
 * Prices come from the Tokemetry snapshot; a model without a price is
 * estimated at a fallback price (see unpriced.ts, Task 102).
 *
 * A request that asks for prompt caching (`cache_control`) is estimated as
 * if its whole input were written to the cache, which costs more than fresh
 * input (1.25x for the 5-minute cache, 2x for the 1-hour cache). Before
 * Task 102 it was estimated as fresh input, below what a first request with
 * a large cached prefix really costs.
 */

import type { PriceSnapshot } from '../pricing/snapshot.js';
import {
  DEFAULT_UNPRICED_SETTINGS,
  priceWithFallback,
  type PricedUsage,
  type UnpricedSettings,
} from './unpriced.js';

/** Admission estimate settings (config `budget.admission`). */
export interface LiabilitySettings {
  /** Characters per input token; low means conservative (more tokens). */
  charsPerToken: number;
  /** Output tokens assumed when the request sets no maximum. */
  defaultMaxOutputTokens: number;
  /** Tokens counted per base64 image or document. */
  imageTokens: number;
}

/** Documented defaults; overridden by `budget.admission`. */
export const DEFAULT_LIABILITY_SETTINGS: Readonly<LiabilitySettings> =
  Object.freeze({
    // The same conservative floor as the abort estimate (Task 32.3).
    charsPerToken: 3,
    defaultMaxOutputTokens: 4096,
    // About the largest standard Anthropic image (1092 x 1092 px).
    imageTokens: 1600,
  });

const DATA_URL = /^data:[^;,]+;base64,/;

/** Input tokens of a request body, text-based with a per-image allowance. */
export function estimateInputTokens(
  body: unknown,
  settings: LiabilitySettings = DEFAULT_LIABILITY_SETTINGS,
): number {
  let chars = 0;
  let images = 0;
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (DATA_URL.test(value)) {
        images += 1;
      } else {
        chars += value.length;
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      // Anthropic `source: { type: 'base64', data }` (images, documents).
      if (obj.type === 'base64' && typeof obj.data === 'string') {
        images += 1;
        return;
      }
      for (const v of Object.values(obj)) walk(v);
    }
  };
  walk(body);
  return (
    Math.ceil(chars / Math.max(1, settings.charsPerToken)) +
    images * settings.imageTokens
  );
}

/** The request's own output ceiling, across the three client protocols. */
export function maxOutputTokens(
  body: unknown,
  settings: LiabilitySettings = DEFAULT_LIABILITY_SETTINGS,
): number {
  const b = (body ?? {}) as Record<string, unknown>;
  for (const key of [
    'max_tokens',
    'max_output_tokens',
    'max_completion_tokens',
  ]) {
    const v = b[key];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return v;
    }
  }
  return settings.defaultMaxOutputTokens;
}

/**
 * The prompt cache a request asks to write to: `long` when any
 * `cache_control` names the 1-hour lifetime, `short` for any other
 * `cache_control`, undefined when the request has none.
 */
export function requestedCacheWrite(
  body: unknown,
): 'short' | 'long' | undefined {
  let found: 'short' | 'long' | undefined;
  const walk = (value: unknown): void => {
    if (found === 'long' || value === null || typeof value !== 'object') {
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const obj = value as Record<string, unknown>;
    const control = obj.cache_control;
    if (control !== null && typeof control === 'object') {
      found = (control as { ttl?: unknown }).ttl === '1h' ? 'long' : 'short';
    }
    for (const v of Object.values(obj)) walk(v);
  };
  walk(body);
  return found;
}

/**
 * Estimated worst-case cost of sending `body` to `provider/model`, and
 * where the price came from. `usd` is undefined only when the model has no
 * price and there is nothing to fall back on.
 */
export function assessLiability(
  snapshot: PriceSnapshot | undefined,
  hop: { provider: string; model: string; body: unknown },
  settings: LiabilitySettings = DEFAULT_LIABILITY_SETTINGS,
  unpriced: UnpricedSettings = DEFAULT_UNPRICED_SETTINGS,
): PricedUsage {
  const input = estimateInputTokens(hop.body, settings);
  const cache = requestedCacheWrite(hop.body);
  return priceWithFallback(
    snapshot,
    {
      provider: hop.provider,
      model: hop.model,
      // Without cache_control, fresh input: a cache hit only lowers the real
      // cost. With it, the whole input as a cache write, the dearest case.
      inputTokens: cache ? 0 : input,
      outputTokens: maxOutputTokens(hop.body, settings),
      ...(cache === 'short' ? { cacheWriteShortTokens: input } : {}),
      ...(cache === 'long' ? { cacheWriteLongTokens: input } : {}),
    },
    unpriced,
  );
}

/** {@link assessLiability} as a number, or undefined when still unpriced. */
export function estimateLiability(
  snapshot: PriceSnapshot | undefined,
  hop: { provider: string; model: string; body: unknown },
  settings: LiabilitySettings = DEFAULT_LIABILITY_SETTINGS,
  unpriced: UnpricedSettings = DEFAULT_UNPRICED_SETTINGS,
): number | undefined {
  return assessLiability(snapshot, hop, settings, unpriced).usd;
}
