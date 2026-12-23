/**
 * Named routing presets (Task 119): `routing.presets` holds named sets of
 * routing settings, and `routing.preset` names the one in force. The
 * configuration file keeps the settings as written; the preset is applied
 * to a copy when a gateway is composed, so saving the configuration never
 * writes a preset's values into the base settings.
 */

import { type Config, routingSchema } from './schema.js';
import { KEY_PRESET_KEYS, mergePreset, PRESET_KEYS } from './preset-merge.js';

export { KEY_PRESET_KEYS, PRESET_KEYS, PRESET_NAME } from './preset-merge.js';

/**
 * The configuration with its active routing preset applied.
 *
 * @returns `config` itself when no preset is active; otherwise a copy
 *   whose `routing` carries the preset's settings.
 * @throws {Error} when `routing.preset` names no entry of
 *   `routing.presets`, or the merged settings are not valid. A
 *   configuration read by the loader cannot fail here: the schema checks
 *   both.
 */
export function applyRoutingPreset(config: Config): Config {
  const name = config.routing.preset;
  if (name === undefined) {
    return config;
  }
  if (!Object.hasOwn(config.routing.presets, name)) {
    throw new Error(`routing.preset names no preset: "${name}"`);
  }
  const merged = routingSchema.safeParse(
    mergePreset(config.routing, config.routing.presets[name]),
  );
  if (!merged.success) {
    throw new Error(
      `routing preset "${name}" is not valid: ${merged.error.issues[0]?.message ?? 'unknown problem'}`,
    );
  }
  return { ...config, routing: merged.data };
}

/**
 * The routing settings for requests of a local key that names a preset
 * (Task 136). The key's preset replaces the gateway's: it is laid over the
 * settings as written, not over the preset in force.
 *
 * @param written The `routing` section without any preset.
 * @param inForce The routing settings the gateway runs with.
 * @returns `inForce` with the settings of KEY_PRESET_KEYS from the preset,
 *   or undefined when there is no preset of that name.
 */
export function routingForKey(
  written: Config['routing'],
  inForce: Config['routing'],
  name: string,
): Config['routing'] | undefined {
  if (!Object.hasOwn(inForce.presets, name)) {
    return undefined;
  }
  // Checked with the configuration, so parsing only fills in defaults.
  const own = routingSchema.parse(mergePreset(written, inForce.presets[name]));
  const out: Config['routing'] = { ...inForce, preset: name };
  for (const key of KEY_PRESET_KEYS) {
    Object.assign(out, { [key]: own[key] });
  }
  out.crossProviderCascade = {
    ...own.crossProviderCascade,
    triggerStatuses: inForce.crossProviderCascade.triggerStatuses,
  };
  return out;
}

/** The routing settings a preset sets, for a listing. */
export function presetSummary(preset: Record<string, unknown>): string {
  const set = PRESET_KEYS.filter((key) => preset[key] !== undefined);
  const mode = typeof preset.mode === 'string' ? `mode ${preset.mode}` : '';
  const rest = set.filter((key) => key !== 'mode');
  return (
    [mode, rest.length > 0 ? `sets ${rest.join(', ')}` : '']
      .filter(Boolean)
      .join('; ') || 'changes nothing'
  );
}
