/**
 * Single configuration loader (epic AIPP-2, subtask 2.3).
 *
 * Replaces the four legacy config surfaces with one load/save path:
 * - zod validation with actionable startup errors (FR-CONFIG-001)
 * - unknown keys preserved and reported as warnings (FR-CONFIG-003)
 * - env overrides for non-secret settings (FR-CONFIG-005)
 * - atomic writes with backup, ported from the legacy behaviour (FR-CONFIG-008)
 * - corrupt-file fallback to defaults rather than a crash
 * - refuses to start on a non-loopback host without an access token (FR-AUTH-012)
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { configHome, configPath } from './home.js';
import { resolveSecret } from './credentials.js';
import { secureFile } from './security.js';
import { validateBaseUrl } from './ssrf.js';
import {
  configSchema,
  KNOWN_TOP_LEVEL_KEYS,
  ROUTING_MODES,
  type Config,
  type RoutingMode,
} from './schema.js';

/** Hosts treated as loopback (no access token required). */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** Thrown for invalid configuration; message is user-actionable. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Result of loading configuration. */
export interface LoadResult {
  config: Config;
  warnings: string[];
  path: string;
}

// The home directory and the file path live in home.ts (Task 116), so
// they can be had without loading the schema; exported from here as before.
export { configHome, configPath };

/** True if `host` is a loopback address that needs no access token. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/**
 * Where a JSON parse failed, as " (line L, column C)", or "" when the engine
 * gave no position. The parser's own message is never passed on: newer
 * engines quote the text around the error, and a config may hold a token.
 */
function jsonErrorPlace(text: string, err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  const lineColumn = /line (\d+) column (\d+)/.exec(message);
  if (lineColumn) {
    return ` (line ${lineColumn[1]}, column ${lineColumn[2]})`;
  }
  const position = /position (\d+)/.exec(message);
  if (!position) {
    return '';
  }
  const before = text.slice(0, Number(position[1]));
  const line = before.split('\n').length;
  const column = before.length - before.lastIndexOf('\n');
  return ` (line ${line}, column ${column})`;
}

function formatIssues(error: import('zod').ZodError): string {
  return error.issues
    .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
}

/**
 * Flag `routing.complexity.enabled` / `routing.cascade.enabled` (Task 83).
 * Nothing ever read them: `routing.mode` alone selects complexity or cascade
 * routing, so a file saying `"mode": "complexity"` next to
 * `"complexity": {"enabled": false}` routes by complexity while reading as
 * off. They still load (old files and migrated RelayPlane configs carry
 * them), but every load says they do nothing and which mode is in effect.
 */
function warnIgnoredRoutingFlags(config: Config, warnings: string[]): void {
  for (const key of ['complexity', 'cascade'] as const) {
    const section = config.routing[key] as Record<string, unknown>;
    if ('enabled' in section) {
      warnings.push(
        `routing.${key}.enabled has no effect and can be removed; ` +
          `routing.mode selects the routing mode (now "${config.routing.mode}").`,
      );
    }
  }
}

function applyEnvOverrides(config: Config, warnings: string[]): void {
  const envPort = process.env.AIPP_PORT;
  if (envPort !== undefined) {
    const n = Number(envPort);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      config.server.port = n;
    } else {
      warnings.push(`AIPP_PORT="${envPort}" is not a valid port; ignored.`);
    }
  }

  const envHost = process.env.AIPP_HOST;
  if (envHost) {
    config.server.host = envHost;
  }

  const envMode = process.env.AIPP_ROUTING_MODE;
  if (envMode) {
    if ((ROUTING_MODES as readonly string[]).includes(envMode)) {
      config.routing.mode = envMode as RoutingMode;
    } else {
      warnings.push(
        `AIPP_ROUTING_MODE="${envMode}" is not a valid mode; ignored.`,
      );
    }
  }
}

/**
 * Load and validate configuration.
 *
 * @throws {ConfigError} on a file that is not valid JSON, on schema-invalid
 *   config, or on an unsafe host/token combination. An unparseable file used
 *   to fall back to defaults with a warning (Task 95): the gateway then ran
 *   with budgets off and no providers, and the next command that saved the
 *   config wrote those defaults over the owner's file.
 */
export function loadConfig(path: string = configPath()): LoadResult {
  const warnings: string[] = [];
  let raw: unknown = {};

  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8');
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new ConfigError(
        `Config at ${path} is not valid JSON${jsonErrorPlace(text, err)}. ` +
          'Fix the file (a trailing comma and a missing quote are the usual ' +
          `causes), or restore ${path}.bak. Nothing was changed.`,
      );
    }
  }

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) {
      if (!KNOWN_TOP_LEVEL_KEYS.includes(key)) {
        warnings.push(`Unknown config key "${key}" preserved but not used.`);
      }
    }
  }

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid configuration at ${path}:\n${formatIssues(parsed.error)}`,
    );
  }
  const config = parsed.data;

  applyEnvOverrides(config, warnings);
  warnIgnoredRoutingFlags(config, warnings);

  if (typeof config.server.accessToken === 'string') {
    warnings.push(
      'server.accessToken is set inline; this is deprecated. Use a credential ' +
        'reference such as {"type":"env","name":"AIPP_ACCESS_TOKEN"} instead.',
    );
  }
  // Resolve a referenced token now so a missing env var/file fails at startup
  // rather than silently leaving a LAN deployment unauthenticated.
  let accessToken: string | undefined;
  try {
    accessToken = resolveSecret(config.server.accessToken);
  } catch (err) {
    throw new ConfigError(
      `server.accessToken could not be resolved: ${(err as Error).message}`,
    );
  }
  if (!isLoopbackHost(config.server.host) && !accessToken) {
    throw new ConfigError(
      `server.host "${config.server.host}" is not loopback but server.accessToken ` +
        `is not set or resolves to an empty value. Set an access token or bind ` +
        `127.0.0.1 (FR-AUTH-012).`,
    );
  }
  // D-015 (OD-5): the content log stays on for local use, but beyond loopback
  // it records prompts and responses from every device on the network.
  if (!isLoopbackHost(config.server.host) && config.contentLog.enabled) {
    warnings.push(
      `content logging is on and server.host "${config.server.host}" is not ` +
        'loopback: prompts and responses from every client are stored locally ' +
        `for ${config.contentLog.retentionDays} days. Disable it with ` +
        '`aipp content-log off` if that is not intended.',
    );
  }

  // Z.ai Coding Plan is not implemented and must not be enabled (AIPP-9, 9.5;
  // FR-PA-ZAI-008/009). The flag exists only so the intent is explicit in config.
  const zai = config.providers.zai as { codingPlan?: { enabled?: boolean } };
  if (zai?.codingPlan?.enabled === true) {
    throw new ConfigError(
      'providers.zai.codingPlan.enabled is set, but Z.ai Coding Plan support is ' +
        'not implemented and must not be enabled. Use a standard Z.ai API key ' +
        '(ZAI_API_KEY); see docs/integrations/zai.md. Set it to false to start.',
    );
  }

  // SSRF: every configured provider base URL must be a safe destination
  // (AIPP-12, 12.2; NFR-SEC-003/004).
  validateProviderBaseUrls(config);
  validateOutboundUrls(config);

  return { config, warnings, path };
}

/**
 * Validate each provider's custom base URL against the SSRF policy. Throws
 * {@link ConfigError} (with the provider id) on the first violation.
 */
function validateProviderBaseUrls(config: Config): void {
  const providers = config.providers as Record<
    string,
    { baseUrl?: string; allowPrivateNetwork?: boolean } | undefined
  >;
  for (const [id, provider] of Object.entries(providers)) {
    if (!provider?.baseUrl) {
      continue;
    }
    try {
      validateBaseUrl(provider.baseUrl, {
        allowPrivateNetwork: provider.allowPrivateNetwork === true,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ConfigError(`providers.${id}.baseUrl: ${message}`);
    }
  }
}

/**
 * Validate the non-provider outbound URLs (Task 30): the alert webhook and the
 * Tokemetry ingest endpoint get the same SSRF policy as provider base URLs,
 * each with its own private-network opt-in.
 */
function validateOutboundUrls(config: Config): void {
  const targets: Array<[string, string | undefined, boolean, string]> = [
    [
      'alerts.webhookUrl',
      config.alerts.webhookUrl,
      config.alerts.webhookAllowPrivateNetwork,
      'alerts.webhookAllowPrivateNetwork',
    ],
    [
      'integrations.tokemetry.baseUrl',
      config.integrations.tokemetry.baseUrl,
      config.integrations.tokemetry.allowPrivateNetwork,
      'integrations.tokemetry.allowPrivateNetwork',
    ],
  ];
  for (const [key, url, allowPrivateNetwork, optInKey] of targets) {
    if (!url) {
      continue;
    }
    try {
      validateBaseUrl(url, { allowPrivateNetwork, optInKey });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ConfigError(`${key}: ${message}`);
    }
  }
}

/**
 * Validate and persist configuration with an atomic write and a backup of the
 * previous file (ported from the legacy loader). The prior file is copied to
 * `<path>.bak`, the new content is written to `<path>.tmp`, then renamed into
 * place so a crash never leaves a partially written config.
 *
 * @throws {ConfigError} if `config` fails schema validation.
 */
export function saveConfig(config: Config, path: string = configPath()): void {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) {
    throw new ConfigError(
      `Refusing to save invalid configuration:\n${formatIssues(parsed.error)}`,
    );
  }

  writeConfig(parsed.data, path);
}

/**
 * Change one setting in the file, and nothing else in it (Task 147). A loaded
 * {@link Config} is not for writing back: it holds every default, and the
 * values that `AIPP_*` variables put in for this run only.
 *
 * @param keys The path of the setting, such as `['routing', 'preset']`.
 * @param value The new value; undefined removes the setting.
 * @throws {ConfigError} if the file would no longer be valid; it is then left
 *   as it is.
 */
export function setConfigValue(
  keys: readonly [string, ...string[]],
  value: unknown,
  path: string = configPath(),
): void {
  // Reads, checks and reports the file as every command does.
  loadConfig(path);
  const raw = (
    existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  ) as Record<string, unknown>;
  let section = raw;
  for (const key of keys.slice(0, -1)) {
    section = (section[key] ??= {}) as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (value === undefined) {
    delete section[last];
  } else {
    section[last] = value;
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(
      `Refusing to save invalid configuration:\n${formatIssues(parsed.error)}`,
    );
  }
  writeConfig(raw, path);
}

function writeConfig(content: unknown, path: string): void {
  mkdirSync(dirname(path), { recursive: true });

  if (existsSync(path)) {
    try {
      copyFileSync(path, `${path}.bak`);
    } catch {
      // best-effort backup, matching legacy behaviour
    }
  }

  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(content, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  // The config may reference credentials; restrict it to the owner (NFR-SEC-002).
  secureFile(path);
}
