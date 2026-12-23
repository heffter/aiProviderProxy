/**
 * Merging a routing preset into the routing settings (Task 119). Kept
 * free of imports so the configuration schema can use it to check every
 * preset when a configuration is read.
 */

/**
 * The routing settings a preset may set. These decide which model a
 * request goes to and how failures are handled. The rules that protect
 * data and money (eligibility, content use, data region, dynamic routing
 * and its overflow, the handling of provider-bound state) are not here on
 * purpose: switching a preset must never loosen them.
 */
export const PRESET_KEYS = [
  'mode',
  'complexity',
  'classifier',
  'cascade',
  'crossProviderCascade',
  'retry',
  'downgrade',
  'cooldown',
] as const;

/**
 * What a preset changes when a local key names it (Task 136): how a request
 * is routed. The rest of a preset stays gateway-wide, because it steers
 * parts all clients share: `cooldown` the circuit breakers, `retry` (and
 * the cascade's `triggerStatuses`) how their failures are counted.
 */
export const KEY_PRESET_KEYS = [
  'mode',
  'complexity',
  'classifier',
  'cascade',
  'crossProviderCascade',
  'downgrade',
] as const satisfies ReadonlyArray<(typeof PRESET_KEYS)[number]>;

/** A preset name: letters, digits, `-` and `_`; at most 40 characters. */
export const PRESET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `over` on top of `base`: objects merge key by key, all else replaces. */
function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) {
    return structuredClone(over);
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    out[key] = deepMerge(base[key], value);
  }
  return out;
}

/**
 * The routing settings with a preset applied. Neither argument is
 * changed.
 *
 * @param routing The `routing` section.
 * @param preset One entry of `routing.presets`.
 */
export function mergePreset<T extends Record<string, unknown>>(
  routing: T,
  preset: Record<string, unknown>,
): T {
  const out: Record<string, unknown> = { ...routing };
  for (const key of PRESET_KEYS) {
    if (preset[key] !== undefined) {
      out[key] = deepMerge(routing[key], preset[key]);
    }
  }
  return out as T;
}
