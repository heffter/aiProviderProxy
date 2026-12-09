/**
 * Worst-case cost estimate for admitting a hop (Task 36).
 *
 * Input is estimated from the request body's text: every string counts at
 * `charsPerToken`, except base64 image and document payloads, which are
 * billed per image rather than per character and count as `imageTokens`
 * each. Output is the request's own maximum output tokens, or a default.
 * Prices come from the Tokemetry snapshot; an unpriced model has no estimate.
 */

import { priceUsage, type PriceSnapshot } from '../pricing/snapshot.js';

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
 * Estimated worst-case cost of sending `body` to `provider/model`, or
 * undefined when the snapshot does not price the model.
 */
export function estimateLiability(
  snapshot: PriceSnapshot | undefined,
  hop: { provider: string; model: string; body: unknown },
  settings: LiabilitySettings = DEFAULT_LIABILITY_SETTINGS,
): number | undefined {
  return priceUsage(snapshot, {
    provider: hop.provider,
    model: hop.model,
    // Priced as fresh input: a cache hit only makes the real cost lower.
    inputTokens: estimateInputTokens(hop.body, settings),
    outputTokens: maxOutputTokens(hop.body, settings),
  });
}
