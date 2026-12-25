/**
 * What a running gateway can take from a changed configuration file
 * (Task 115).
 *
 * A restart of the gateway interrupts every client that is talking through
 * it, so the settings that can change under a running process are applied
 * without one. Not every setting can: a port is bound, a store is open, a
 * provider's key and address are built into its adapter, and the egress
 * guard was built from the addresses in the file at start. Those keep the
 * value they started with, and the change is reported as waiting for a
 * restart.
 *
 * The list of settings that apply at once is an allow-list. A setting that
 * is not on it waits for a restart, so a new setting is never applied
 * half-way by accident.
 */

import { isDeepStrictEqual } from 'node:util';
import type { Config } from './schema.js';

/**
 * Settings applied without a restart, as `section.key`. Each is either
 * read from the configuration on every request or pushed into its
 * subsystem by the runtime.
 */
export const HOT_SETTINGS: readonly string[] = [
  'models.overrides',
  'protocols.openaiResponses',
  'protocols.chatStreamUsage',
  'protocols.chatDefaultMaxTokens',
  'routing.mode',
  'routing.cascade',
  'routing.complexity',
  'routing.classifier',
  'routing.crossProviderCascade',
  'routing.eligibility',
  'routing.contentUse',
  'routing.dataRegion',
  'routing.retry',
  'routing.downgrade',
  'routing.continuation',
  'routing.cooldown',
  'routing.requestOverrides',
  'routing.secretScan',
  // Task 119: a preset only sets routing settings that are in this list.
  'routing.preset',
  'routing.presets',
];

/**
 * Sections whose settings all apply without a restart, except the keys
 * listed: those decide whether a store or a connection exists, or were
 * built into something at start.
 */
export const HOT_SECTIONS: Readonly<Record<string, readonly string[]>> = {
  budget: [
    'enabled',
    'useTokemetryPricing',
    'pricingTtlMinutes',
    'unpriced',
    'admission',
  ],
  alerts: [
    'enabled',
    'webhookUrl',
    'webhookAllowPrivateNetwork',
    'desktopNotifications',
    'retentionDays',
  ],
  anomaly: ['enabled'],
  cache: ['enabled'],
};

/** Whether a changed setting, as `section.key`, applies without a restart. */
export function isHotSetting(path: string): boolean {
  if (HOT_SETTINGS.includes(path)) {
    return true;
  }
  const dot = path.indexOf('.');
  if (dot < 0) {
    return false;
  }
  const section = path.slice(0, dot);
  const key = path.slice(dot + 1);
  return (
    Object.hasOwn(HOT_SECTIONS, section) && !HOT_SECTIONS[section].includes(key)
  );
}

/** What a changed configuration means for the running gateway. */
export interface ReloadPlan {
  /**
   * The configuration to run with: the running one, with the settings that
   * apply at once taken from the new file.
   */
  effective: Config;
  /** Settings that changed and apply now, as `section.key`, sorted. */
  applied: string[];
  /** Settings that differ from the file and need a restart, sorted. */
  pending: string[];
}

type Section = Record<string, unknown>;

function isPlainObject(value: unknown): value is Section {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The settings that differ between two configurations, as `section.key`.
 * A section that is not an object on both sides is one setting.
 */
export function changedSettings(a: Config, b: Config): string[] {
  const left = a as unknown as Section;
  const right = b as unknown as Section;
  const changed: string[] = [];
  for (const section of new Set([
    ...Object.keys(left),
    ...Object.keys(right),
  ])) {
    const before = left[section];
    const after = right[section];
    if (isDeepStrictEqual(before, after)) {
      continue;
    }
    if (!isPlainObject(before) || !isPlainObject(after)) {
      changed.push(section);
      continue;
    }
    for (const key of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
    ])) {
      if (!isDeepStrictEqual(before[key], after[key])) {
        changed.push(`${section}.${key}`);
      }
    }
  }
  return changed.sort();
}

/**
 * Decide what of `next` the gateway running with `running` takes over.
 *
 * `running` is not modified. `pending` is measured against the running
 * configuration every time, so a setting that is changed back in the file
 * stops being reported.
 */
export function planReload(running: Config, next: Config): ReloadPlan {
  const effective = structuredClone(running) as unknown as Record<
    string,
    Section
  >;
  const source = next as unknown as Record<string, Section>;
  const applied: string[] = [];
  const pending: string[] = [];
  for (const path of changedSettings(running, next)) {
    if (!isHotSetting(path)) {
      pending.push(path);
      continue;
    }
    const dot = path.indexOf('.');
    const section = path.slice(0, dot);
    const key = path.slice(dot + 1);
    if (Object.hasOwn(source[section], key)) {
      effective[section][key] = structuredClone(source[section][key]);
    } else {
      delete effective[section][key];
    }
    applied.push(path);
  }
  return { effective: effective as unknown as Config, applied, pending };
}
