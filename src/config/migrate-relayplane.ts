/**
 * migrate-from-relayplane importer (epic AIPP-2, subtask 2.5; FR-CONFIG-002, FR-IDENT-003).
 *
 * Reads a legacy `~/.relayplane/config.json` (schema v4 -- a superset of the
 * config.ts and standalone-proxy local schemas), maps it to config schema v1,
 * and copies the legacy data files into `~/.aiproviderproxy`. The source
 * `~/.relayplane` tree is never modified, so rollback is simply "keep using the
 * old install" (see docs/migration.md).
 *
 * Idempotent: a marker file records the migration; a second run is a no-op
 * unless `force` is set. The target config write goes through the loader's
 * atomic write + backup.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { configHome, saveConfig } from './loader.js';
import { configSchema, ROUTING_MODES, type Config } from './schema.js';
import { secureFile } from './security.js';
import { isPrivateHost } from './ssrf.js';

/** True when a base URL would need the SSRF opt-in (http or a private host). */
function baseUrlNeedsOptIn(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || isPrivateHost(url.hostname);
  } catch {
    return false;
  }
}

/** Legacy data files copied verbatim: the name there, and the place here. */
const DATA_FILES: ReadonlyArray<readonly [string, string]> = [
  ...[
    'history.jsonl',
    'routing-log.jsonl',
    'agents.json',
    'sessions.db',
    'budget.db',
    'alerts.db',
    'osmosis.db',
  ].map((name) => [name, name] as const),
  ['mesh.db', join('mesh', 'mesh.db')],
];

/** Legacy data directories copied recursively into the new home. */
const DATA_DIRS = ['traces', 'cache'];

/** Marker file recording that a migration has run. */
export const MIGRATION_MARKER = '.migrated-from-relayplane.json';

/** Thrown when the legacy config cannot be mapped to a valid v1 config. */
export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export interface MigrateOptions {
  /** Source `.relayplane` home; defaults to {@link relayplaneHomeDefault}. */
  relayplaneHome?: string;
  /** Target home; defaults to the aipp config home. */
  targetHome?: string;
  /** Re-run even if the migration marker is present. */
  force?: boolean;
  /** Replace a config that exists, after a copy; runs again like `force`. */
  replaceConfig?: boolean;
}

export interface MigrationResult {
  alreadyMigrated: boolean;
  /** The config that was there stayed. */
  keptConfig?: boolean;
  configPath: string;
  copiedFiles: string[];
  warnings: string[];
  sourceHome: string;
  targetHome: string;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** The default legacy home (`RELAYPLANE_HOME_OVERRIDE` or `~/.relayplane`). */
export function relayplaneHomeDefault(): string {
  const override = process.env.RELAYPLANE_HOME_OVERRIDE;
  return override
    ? join(override, '.relayplane')
    : join(homedir(), '.relayplane');
}

/**
 * Map a legacy v4 config object to a validated v1 {@link Config}. Unmodelled
 * legacy sections (rateLimit, traces) are preserved via passthrough with a
 * warning; RelayPlane cloud telemetry is intentionally not migrated (D-001).
 */
export function mapV4ToV1(v4: Record<string, unknown>): {
  config: Config;
  warnings: string[];
} {
  const warnings: string[] = [];
  const routing = asObject(v4.routing);
  const dashboard = asObject(v4.dashboard);
  const cache = asObject(v4.cache);
  const budget = asObject(v4.budget);
  const alerts = asObject(v4.alerts);
  const anomaly = asObject(v4.anomaly);
  const mesh = asObject(v4.mesh);
  const crossCascade = asObject(v4.crossProviderCascade);

  let mode = (routing.mode ?? v4.mode) as string | undefined;
  if (
    mode !== undefined &&
    !(ROUTING_MODES as readonly string[]).includes(mode)
  ) {
    warnings.push(
      `Legacy routing mode "${mode}" is not recognised; defaulting to "standard".`,
    );
    mode = undefined;
  }

  // A migrated base URL that is private/http was working before; carry the SSRF
  // opt-in forward so the migrated config still loads (AIPP-12, 12.2).
  const providerEntry = (
    enabled: boolean,
    baseUrl?: string,
  ): Record<string, unknown> => {
    const entry: Record<string, unknown> = { enabled };
    if (typeof baseUrl === 'string') {
      entry.baseUrl = baseUrl;
      if (baseUrlNeedsOptIn(baseUrl)) {
        entry.allowPrivateNetwork = true;
      }
    }
    return entry;
  };

  const providersOut: Record<string, unknown> = {};
  const v4providers = asObject(v4.providers);
  for (const name of Object.keys(v4providers)) {
    const p = asObject(v4providers[name]);
    providersOut[name] = providerEntry(
      asBool(p.enabled) ?? true,
      typeof p.baseUrl === 'string' ? p.baseUrl : undefined,
    );
  }
  const ollama = asObject(v4.ollama);
  if (Object.keys(ollama).length > 0) {
    providersOut.ollama = providerEntry(
      true,
      typeof ollama.baseUrl === 'string' ? ollama.baseUrl : undefined,
    );
  }

  // Content logging default-on unless the legacy dashboard explicitly disabled it.
  const contentLogEnabled = dashboard.showRequestContent !== false;

  const v1: Record<string, unknown> = {
    version: 1,
    providers: providersOut,
    models: { overrides: asObject(v4.modelOverrides) },
    routing: {
      ...(mode ? { mode } : {}),
      crossProviderCascade: {
        enabled: asBool(crossCascade.enabled) ?? false,
        ...(Array.isArray(crossCascade.triggerStatuses)
          ? { triggerStatuses: crossCascade.triggerStatuses }
          : {}),
      },
    },
    // Off unless it was turned on: aipp's own default (Task 147).
    cache: { enabled: asBool(cache.enabled) ?? false },
    budget: {
      enabled: asBool(budget.enabled) ?? false,
      ...(typeof budget.dailyUsd === 'number'
        ? { dailyUsd: budget.dailyUsd }
        : {}),
    },
    alerts: { enabled: asBool(alerts.enabled) ?? false },
    anomaly: { enabled: asBool(anomaly.enabled) ?? false },
    contentLog: { enabled: contentLogEnabled },
    mesh: { enabled: asBool(mesh.enabled) ?? false },
  };

  for (const key of ['rateLimit', 'traces']) {
    if (v4[key] !== undefined) {
      v1[key] = v4[key];
      warnings.push(
        `Legacy "${key}" preserved but not yet modelled in config v1.`,
      );
    }
  }
  if (v4.telemetry_enabled === true || typeof v4.api_key === 'string') {
    warnings.push(
      'RelayPlane cloud telemetry / api_key are not migrated (cloud integration removed, D-001).',
    );
  }

  const parsed = configSchema.safeParse(v1);
  if (!parsed.success) {
    throw new MigrationError(
      `Mapped configuration failed validation:\n${parsed.error.issues
        .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
        .join('\n')}`,
    );
  }
  return { config: parsed.data, warnings };
}

/**
 * Perform the migration. Idempotent: a no-op when the marker already exists
 * (unless `force`). Never modifies the source `.relayplane` tree.
 */
export function migrateFromRelayplane(
  opts: MigrateOptions = {},
): MigrationResult {
  const sourceHome = opts.relayplaneHome ?? relayplaneHomeDefault();
  const targetHome = opts.targetHome ?? configHome();
  const markerPath = join(targetHome, MIGRATION_MARKER);
  const configPath = join(targetHome, 'config.json');
  const warnings: string[] = [];

  if (existsSync(markerPath) && !opts.force && !opts.replaceConfig) {
    return {
      alreadyMigrated: true,
      configPath,
      copiedFiles: [],
      warnings: [
        `Already migrated (marker at ${markerPath}); pass force to re-run.`,
      ],
      sourceHome,
      targetHome,
    };
  }

  let v4: Record<string, unknown> = {};
  const sourceConfig = join(sourceHome, 'config.json');
  if (existsSync(sourceConfig)) {
    try {
      v4 = asObject(JSON.parse(readFileSync(sourceConfig, 'utf8')));
    } catch {
      // Defaults in its place would look like a migration that worked.
      throw new MigrationError(
        `Source config at ${sourceConfig} is not valid JSON. Fix it and run the migration again; nothing was changed.`,
      );
    }
  } else {
    warnings.push(
      `No RelayPlane config at ${sourceConfig}; writing a default config.`,
    );
  }

  const mapped = mapV4ToV1(v4);
  warnings.push(...mapped.warnings);
  mkdirSync(targetHome, { recursive: true });
  // What aipp has already is never written over (Task 147): a history and a
  // budget of its own are worth more than the old ones, and cannot be merged.
  const keptConfig = existsSync(configPath) && !opts.replaceConfig;
  if (keptConfig) {
    warnings.push(
      `Kept your config at ${configPath}; --replace-config replaces it with the RelayPlane settings and keeps a copy.`,
    );
  } else {
    if (existsSync(configPath)) {
      // A copy of its own: the next change of a setting replaces the .bak.
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const copyPath = `${configPath}.before-migration-${stamp}`;
      cpSync(configPath, copyPath);
      secureFile(copyPath);
      warnings.push(`Your config before this is in ${copyPath}.`);
    }
    saveConfig(mapped.config, configPath);
  }

  const copiedFiles: string[] = [];
  const copy = (from: string, to: string, name: string): void => {
    const src = join(sourceHome, from);
    const target = join(targetHome, to);
    if (!existsSync(src)) {
      return;
    }
    // The log of a database that was moved away would be read into another.
    const kept = [target, ...(from.endsWith('.db') ? [`${target}-wal`] : [])]
      .filter((path) => existsSync(path))
      .join(' and ');
    if (kept !== '') {
      warnings.push(
        `Kept your ${kept}; the RelayPlane one stays at ${src}. To use that instead, move yours away and run the migration again with --force.`,
      );
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    cpSync(src, target, { recursive: true });
    // The newest entries of a database can still be in its log.
    if (from.endsWith('.db') && existsSync(`${src}-wal`)) {
      cpSync(`${src}-wal`, `${target}-wal`);
    }
    copiedFiles.push(name);
  };
  for (const [from, to] of DATA_FILES) {
    copy(from, to, from);
  }
  for (const dir of DATA_DIRS) {
    copy(dir, dir, `${dir}/`);
  }

  writeFileSync(
    markerPath,
    `${JSON.stringify(
      { migratedAt: new Date().toISOString(), source: sourceHome, copiedFiles },
      null,
      2,
    )}\n`,
    'utf8',
  );

  return {
    alreadyMigrated: false,
    keptConfig,
    configPath,
    copiedFiles,
    warnings,
    sourceHome,
    targetHome,
  };
}

/** Render a migration result for CLI output. */
export function formatMigrationResult(result: MigrationResult): string {
  if (result.alreadyMigrated) {
    return `Already migrated. ${result.warnings.join(' ')}`;
  }
  const lines = [
    result.keptConfig
      ? 'Migrated RelayPlane data; the config stayed as it was.'
      : `Migrated RelayPlane config to ${result.configPath}.`,
    result.copiedFiles.length
      ? `Copied: ${result.copiedFiles.join(', ')}.`
      : 'No legacy data files found to copy.',
    `Source left untouched at ${result.sourceHome} (rollback: keep using the old install).`,
  ];
  for (const w of result.warnings) {
    lines.push(`- ${w}`);
  }
  return lines.join('\n');
}
