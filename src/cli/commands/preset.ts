/**
 * `aipp preset` (Task 119): list the named routing presets, switch to
 * one, or go back to the routing settings as written.
 */

import { loadConfig, redactError, saveConfig } from '../../config/index.js';
import { applyRoutingPreset, presetSummary } from '../../config/presets.js';
import { type CliIO } from '../shared.js';

const USAGE = 'usage: aipp preset list | show <name> | use <name> | clear';

/** How the running gateway learns of the switch. */
function followUp(reload: { enabled: boolean; pollSeconds: number }): string {
  return reload.enabled
    ? `A running gateway applies it within about ${reload.pollSeconds * 2} seconds.`
    : 'Restart the gateway to apply it (server.configReload is off).';
}

export function cmdPreset(args: string[], io: CliIO, file: string): number {
  const [sub, name] = args;
  const known = ['list', 'show', 'use', 'clear'];
  if (
    !sub ||
    !known.includes(sub) ||
    ((sub === 'show' || sub === 'use') && !name) ||
    args.length > (sub === 'list' || sub === 'clear' ? 1 : 2)
  ) {
    io.err(USAGE);
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const presets = config.routing.presets;
    const active = config.routing.preset;
    if (sub === 'list') {
      const names = Object.keys(presets).sort();
      if (names.length === 0) {
        io.out('No routing presets. Define them under routing.presets.');
        return 0;
      }
      for (const n of names) {
        const preset = presets[n];
        io.out(
          `${n === active ? '*' : ' '} ${n}  ${presetSummary(preset)}` +
            (preset.description ? `  (${preset.description})` : ''),
        );
      }
      io.out(
        active
          ? `In force: ${active}.`
          : 'No preset in force: routing is as written.',
      );
      return 0;
    }
    if (sub === 'clear') {
      if (active === undefined) {
        io.out('No preset was in force.');
        return 0;
      }
      delete config.routing.preset;
      saveConfig(config, file);
      io.out(
        `Preset ${active} is no longer in force: routing is as written. ` +
          followUp(config.server.configReload),
      );
      return 0;
    }
    const wanted = name as string;
    if (!Object.hasOwn(presets, wanted)) {
      const names = Object.keys(presets).sort();
      io.err(
        `error: no preset named "${wanted}". ` +
          (names.length > 0
            ? `Known: ${names.join(', ')}.`
            : 'None are defined under routing.presets.'),
      );
      return 1;
    }
    if (sub === 'show') {
      const effective = applyRoutingPreset({
        ...config,
        routing: { ...config.routing, preset: wanted },
      }).routing;
      io.out(`${wanted}: ${presetSummary(presets[wanted])}`);
      io.out(`  mode: ${effective.mode}`);
      for (const [key, value] of Object.entries(presets[wanted])) {
        if (key !== 'mode' && key !== 'description') {
          io.out(`  ${key}: ${JSON.stringify(value)}`);
        }
      }
      return 0;
    }
    if (active === wanted) {
      io.out(`Preset ${wanted} is already in force.`);
      return 0;
    }
    config.routing.preset = wanted;
    saveConfig(config, file);
    io.out(
      `Preset ${wanted} is now in force (${presetSummary(presets[wanted])}). ` +
        followUp(config.server.configReload),
    );
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
