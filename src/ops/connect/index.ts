/**
 * Point AI coding tools at the gateway, reversibly (Task 66).
 *
 * `aipp connect claude` sets `env.ANTHROPIC_BASE_URL` in Claude Code's
 * settings.json; `aipp connect codex` selects an `aipp` model provider in
 * Codex's config.toml. What was there before is recorded in
 * `connect-state.json` in the aipp home, and `aipp disconnect` puts it back.
 * Only the keys aipp writes are touched; a value the user changed afterwards
 * is left alone and reported.
 *
 * The functions here only read and write files. The CLI checks the gateway is
 * up before connecting and decides the base URL; nothing in this module
 * makes a network call or stores a credential.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import {
  PROJECT_HEADER,
  projectFromHeader,
} from '../../routing/data-region.js';
import { LOCAL_KEY_HEADER } from '../../clients/local-keys.js';

/** The name of an environment variable, as `--key-env` takes it. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A tool aipp can connect. */
export type ConnectTool = 'claude' | 'codex';

/** Where the tool configs and aipp's own state live. */
export interface ConnectPaths {
  /** The user's home directory. */
  home: string;
  /** The aipp home (connect-state.json is kept here). */
  aippHome: string;
  /** The working directory, for project-scoped Claude Code settings. */
  cwd: string;
  /** The Codex home, when it is not `~/.codex` (Task 140). */
  codexHome?: string;
}

/** What aipp changed in one config file, to undo it. */
export interface ConnectRecord {
  tool: ConnectTool;
  file: string;
  /** The URL aipp wrote. */
  url: string;
  /** The value that was there before, or null when there was none. */
  previous: string | null;
  /** Claude Code: aipp created the `env` object. */
  createdEnv?: boolean;
  /** Claude Code: aipp wrote an `x-aipp-project` custom header (Task 69). */
  projectHeader?: boolean;
  /** The `x-aipp-project` line the user had before (Task 147). */
  projectBefore?: string;
  /** Codex: aipp added the `[model_providers.aipp]` table. */
  addedProvider?: boolean;
  /**
   * Codex signed in with ChatGPT (Task 47): aipp set `openai_base_url` to
   * its pass-through instead of selecting the aipp provider.
   */
  mode?: 'chatgpt';
  /**
   * Claude Code proxy mode (Task 82): the env keys aipp wrote, each with the
   * value that was there before (null: none) and a SHA-256 of what aipp
   * wrote, so the token itself is never kept here.
   */
  proxyEnv?: Record<string, { previous: string | null; written: string }>;
}

/** The outcome of a connect or disconnect. */
export interface ConnectResult {
  tool: ConnectTool;
  file: string;
  /** `connected`, `already`, `disconnected`, `not-connected` or `changed`. */
  outcome:
    'connected' | 'already' | 'disconnected' | 'not-connected' | 'changed';
  /** A note for the user, when there is something to say. */
  note?: string;
}

/** A refusal the user can act on (bad config file, unsupported login). */
export class ConnectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectError';
  }
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

const STATE_FILE = 'connect-state.json';
/** The Codex model provider id aipp adds. */
export const CODEX_PROVIDER_ID = 'aipp';

/**
 * The settings file proxy mode writes (Task 82). It holds the proxy token,
 * so project scope uses `settings.local.json`, which Claude Code keeps out
 * of git, never the shared `settings.json`.
 */
export function claudeProxySettingsFile(
  paths: ConnectPaths,
  project = false,
): string {
  return project
    ? join(paths.cwd, '.claude', 'settings.local.json')
    : join(paths.home, '.claude', 'settings.json');
}

/** The Claude Code settings file, user scope or project scope. */
export function claudeSettingsFile(
  paths: ConnectPaths,
  project = false,
): string {
  return project
    ? join(paths.cwd, '.claude', 'settings.json')
    : join(paths.home, '.claude', 'settings.json');
}

/** The Codex config file. */
export function codexConfigFile(paths: ConnectPaths): string {
  return join(paths.codexHome ?? join(paths.home, '.codex'), 'config.toml');
}

type State = Record<string, ConnectRecord>;

function readState(paths: ConnectPaths): State {
  const file = join(paths.aippHome, STATE_FILE);
  if (!existsSync(file)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as State;
  } catch {
    throw new ConnectError(`${file} is not valid JSON; fix or remove it`);
  }
}

function writeState(paths: ConnectPaths, state: State): void {
  mkdirSync(paths.aippHome, { recursive: true });
  writeFileSync(
    join(paths.aippHome, STATE_FILE),
    `${JSON.stringify(state, null, 2)}\n`,
  );
}

const stateKey = (tool: ConnectTool, file: string) => `${tool}:${file}`;

/**
 * Keep one copy of the file as it was before aipp first touched it. That of a
 * project's settings goes to the aipp home (Task 147): beside the file, git
 * would see it, with whatever keys are in it.
 *
 * @returns What to say about a copy an earlier aipp left in the project.
 */
function backupOnce(
  paths: ConnectPaths,
  file: string,
  inProject = false,
): string[] {
  const beside = `${file}.aipp-backup`;
  const backup = inProject
    ? join(
        paths.aippHome,
        'connect-backups',
        `${sha256(file).slice(0, 12)}-${basename(file)}`,
      )
    : beside;
  if (existsSync(file) && !existsSync(backup)) {
    mkdirSync(dirname(backup), { recursive: true });
    copyFileSync(file, backup);
    chmodSync(backup, 0o600);
  }
  return inProject ? oldBackupNote(file) : [];
}

/** What to say about a copy an earlier aipp left in the project, if any. */
function oldBackupNote(file: string): string[] {
  const beside = `${file}.aipp-backup`;
  return existsSync(beside)
    ? [
        `${beside} is a copy an earlier aipp made; git can see it, and it may hold keys. Delete it when you do not need it.`,
      ]
    : [];
}

/** The answer when a tool already uses aipp. */
function alreadyConnected(
  tool: ConnectTool,
  file: string,
  notes: string[] = [],
): ConnectResult {
  return {
    tool,
    file,
    outcome: 'already',
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
}

/** The user moved the connection to this address by hand: remember it. */
function followUrl(paths: ConnectPaths, key: string, url: string): void {
  const state = readState(paths);
  if (state[key] && state[key].url !== url) {
    state[key].url = url;
    writeState(paths, state);
  }
}

/**
 * The value to put back at a disconnect. A reconnect keeps the recorded one
 * only while the file still holds what aipp wrote; anything else in it is the
 * user's by now (Task 147).
 */
function valueToRestore(
  current: string | null,
  prior: { previous: string | null; ours: boolean } | undefined,
): string | null {
  return prior?.ours ? prior.previous : current;
}

// ---------------------------------------------------------------- Claude Code

type JsonObject = Record<string, unknown>;

function readSettings(file: string): JsonObject {
  if (!existsSync(file)) {
    return {};
  }
  const text = readFileSync(file, 'utf8');
  if (text.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConnectError(
      `${file} is not valid JSON; aipp will not rewrite it. Fix it first.`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConnectError(`${file} does not hold a JSON object`);
  }
  return parsed as JsonObject;
}

/**
 * Replace a file in one step: write a sibling temp file, then rename it over
 * the target. These are another tool's settings (Claude Code, Codex); a crash
 * halfway through a plain write would leave that tool with a truncated file.
 * A settings file that is a symbolic link (a dotfiles setup) is written
 * through to its target, so the link itself survives.
 */
function writeFileAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const target = existsSync(file) ? realpathSync(file) : file;
  const tmp = `${target}.aipp-tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function writeSettings(file: string, settings: JsonObject): void {
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
}

function envOf(settings: JsonObject): JsonObject | undefined {
  const env = settings.env;
  return typeof env === 'object' && env !== null && !Array.isArray(env)
    ? (env as JsonObject)
    : undefined;
}

/** The base URL Claude Code is pointed at in a settings file, if any. */
export function claudeBaseUrl(file: string): string | undefined {
  const value = envOf(readSettings(file))?.ANTHROPIC_BASE_URL;
  return typeof value === 'string' ? value : undefined;
}

/**
 * Point Claude Code at `url` by setting `env.ANTHROPIC_BASE_URL`. A
 * subscription login keeps working: Claude Code sends its OAuth token to the
 * gateway, which passes it through to Anthropic (D-012).
 */
export function connectClaude(
  paths: ConnectPaths,
  url: string,
  projectScope = false,
): ConnectResult {
  // One routing mode per scope: undo a proxy connection first (Task 82).
  // At user scope both modes share a file, so the record must be proxy's.
  const proxyRecord =
    readState(paths)[
      stateKey('claude', claudeProxySettingsFile(paths, projectScope))
    ];
  if (proxyRecord?.proxyEnv) {
    disconnectClaudeProxy(paths, projectScope);
  }
  const file = claudeSettingsFile(paths, projectScope);
  const settings = readSettings(file);
  const env = envOf(settings);
  if (settings.env !== undefined && env === undefined) {
    throw new ConnectError(`${file}: "env" is not an object`);
  }
  const current = env?.ANTHROPIC_BASE_URL;
  const currentHeaders =
    typeof env?.ANTHROPIC_CUSTOM_HEADERS === 'string'
      ? env.ANTHROPIC_CUSTOM_HEADERS
      : undefined;
  // Task 69: project scope names the project, so the gateway can apply the
  // per-project data-region rule. User scope has no project.
  const project = projectScope
    ? projectFromHeader(basename(paths.cwd))
    : undefined;
  const headers =
    project !== undefined
      ? withProjectHeader(currentHeaders, project)
      : currentHeaders;
  if (current === url && headers === currentHeaders) {
    followUrl(paths, stateKey('claude', file), url);
    return alreadyConnected(
      'claude',
      file,
      projectScope ? oldBackupNote(file) : [],
    );
  }
  const state = readState(paths);
  const key = stateKey('claude', file);
  const prior = state[key];
  const projectBefore = ownProjectLine(currentHeaders, project, prior);
  state[key] = {
    tool: 'claude',
    file,
    url,
    previous: valueToRestore(
      typeof current === 'string' ? current : null,
      prior && { previous: prior.previous, ours: current === prior.url },
    ),
    createdEnv: prior?.createdEnv ?? env === undefined,
    projectHeader: project !== undefined || prior?.projectHeader === true,
    ...(projectBefore !== undefined ? { projectBefore } : {}),
  };
  const notes = backupOnce(paths, file, projectScope);
  settings.env = {
    ...(env ?? {}),
    ANTHROPIC_BASE_URL: url,
    ...(headers !== undefined ? { ANTHROPIC_CUSTOM_HEADERS: headers } : {}),
  };
  writeSettings(file, settings);
  writeState(paths, state);
  return {
    tool: 'claude',
    file,
    outcome: 'connected',
    note:
      'New Claude Code sessions use the gateway; running ones keep their connection.' +
      (projectScope && project === undefined
        ? ` The folder name "${basename(paths.cwd)}" is not a plain project ` +
          'name, so no x-aipp-project header was written and the default ' +
          'data regions apply (docs/eligibility.md).'
        : '') +
      notes.map((n) => ` ${n}`).join(''),
  };
}

/** The `x-aipp-project` line of `ANTHROPIC_CUSTOM_HEADERS`, if any. */
function projectHeaderLine(headers: string | undefined): string | undefined {
  return headers
    ?.split(/\r?\n/)
    .find((line) => line.split(':')[0].trim().toLowerCase() === PROJECT_HEADER);
}

const headerValue = (line: string): string =>
  line.slice(line.indexOf(':') + 1).trim();

/**
 * The project line to put back at a disconnect: one that is not aipp's, now or
 * at an earlier connect.
 */
function ownProjectLine(
  headers: string | undefined,
  project: string | undefined,
  prior: Pick<ConnectRecord, 'projectHeader' | 'projectBefore'> | undefined,
): string | undefined {
  const line = projectHeaderLine(headers);
  return project !== undefined &&
    line !== undefined &&
    (!prior?.projectHeader || headerValue(line) !== project)
    ? line
    : prior?.projectBefore;
}

/**
 * The headers without the project line aipp wrote, and with the user's own
 * again; as they are when the user changed or removed that line. Null for none.
 */
function headersWithoutAipp(
  headers: string,
  project: string | undefined,
  before: string | undefined,
): string | null {
  const line = projectHeaderLine(headers);
  if (line === undefined || headerValue(line) !== project) {
    return headers;
  }
  const rest = [withoutProjectHeader(headers), before ?? ''];
  return rest.filter((part) => part !== '').join('\n') || null;
}

/** Header lines of `ANTHROPIC_CUSTOM_HEADERS` other than `x-aipp-project`. */
function withoutProjectHeader(headers: string): string {
  return headers
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.trim() !== '' &&
        line.split(':')[0].trim().toLowerCase() !== PROJECT_HEADER,
    )
    .join('\n');
}

/**
 * `ANTHROPIC_CUSTOM_HEADERS` (newline-separated `Name: value` lines) with the
 * `x-aipp-project` line set to `project`; other lines are kept in order.
 */
function withProjectHeader(
  headers: string | undefined,
  project: string,
): string {
  const rest = headers === undefined ? '' : withoutProjectHeader(headers);
  const line = `${PROJECT_HEADER}: ${project}`;
  return rest === '' ? line : `${rest}\n${line}`;
}

/** Undo {@link connectClaude}. */
export function disconnectClaude(
  paths: ConnectPaths,
  project = false,
): ConnectResult {
  const file = claudeSettingsFile(paths, project);
  const state = readState(paths);
  const key = stateKey('claude', file);
  const record = state[key];
  if (!record) {
    return { tool: 'claude', file, outcome: 'not-connected' };
  }
  // User scope: both modes share the file, and this one is proxy mode.
  if (record.proxyEnv) {
    return disconnectClaudeProxy(paths, project);
  }
  const settings = readSettings(file);
  const env = envOf(settings) ?? {};
  if (env.ANTHROPIC_BASE_URL !== record.url) {
    delete state[key];
    writeState(paths, state);
    return {
      tool: 'claude',
      file,
      outcome: 'changed',
      note: `ANTHROPIC_BASE_URL no longer points at ${record.url}; left as it is.`,
    };
  }
  if (record.previous === null) {
    delete env.ANTHROPIC_BASE_URL;
  } else {
    env.ANTHROPIC_BASE_URL = record.previous;
  }
  if (
    record.projectHeader &&
    typeof env.ANTHROPIC_CUSTOM_HEADERS === 'string'
  ) {
    const rest = headersWithoutAipp(
      env.ANTHROPIC_CUSTOM_HEADERS,
      projectFromHeader(basename(paths.cwd)),
      record.projectBefore,
    );
    if (rest === null) {
      delete env.ANTHROPIC_CUSTOM_HEADERS;
    } else {
      env.ANTHROPIC_CUSTOM_HEADERS = rest;
    }
  }
  if (record.createdEnv && Object.keys(env).length === 0) {
    delete settings.env;
  } else {
    settings.env = env;
  }
  writeSettings(file, settings);
  delete state[key];
  writeState(paths, state);
  return { tool: 'claude', file, outcome: 'disconnected' };
}

// ------------------------------------------------------ Claude Code, proxy

/** What proxy mode writes into Claude Code's `env`. */
export interface ClaudeProxyTarget {
  /** `http://aipp:<token>@127.0.0.1:<port>`. */
  proxyUrl: string;
  /** The authority's certificate, for `NODE_EXTRA_CA_CERTS`. */
  caFile: string;
}

/** Hosts Claude Code reaches without the proxy (local MCP servers). */
export const CLAUDE_NO_PROXY = 'localhost,127.0.0.1,::1';

/** The proxy URL with the password hidden, for messages and state. */
export function redactProxyUrl(url: string): string {
  return url.replace(/\/\/([^:@/]+):[^@/]*@/, '//$1:***@');
}

/** Whether a settings file points Claude Code at the aipp proxy. */
export function claudeProxyUrl(file: string): string | undefined {
  const value = envOf(readSettings(file))?.HTTPS_PROXY;
  return typeof value === 'string' ? redactProxyUrl(value) : undefined;
}

/**
 * Point Claude Code at the aipp proxy (Task 82): `HTTPS_PROXY`,
 * `NODE_EXTRA_CA_CERTS` and `NO_PROXY` in its settings. Claude Code keeps
 * `api.anthropic.com` as its endpoint, so Remote Control stays available,
 * and the proxy hands its model requests to the gateway. A base-URL
 * connection to the same scope is undone first.
 */
export function connectClaudeProxy(
  paths: ConnectPaths,
  target: ClaudeProxyTarget,
  projectScope = false,
): ConnectResult {
  const notes: string[] = [];
  // One routing mode per scope: undo a base-URL connection first.
  const baseFile = claudeSettingsFile(paths, projectScope);
  const baseRecord = readState(paths)[stateKey('claude', baseFile)];
  if (baseRecord && !baseRecord.proxyEnv) {
    const undone = disconnectClaude(paths, projectScope);
    if (undone.outcome === 'disconnected') {
      notes.push(`Removed the ANTHROPIC_BASE_URL connection from ${baseFile}.`);
    }
  }
  const file = claudeProxySettingsFile(paths, projectScope);
  const settings = readSettings(file);
  const env = envOf(settings);
  if (settings.env !== undefined && env === undefined) {
    throw new ConnectError(`${file}: "env" is not an object`);
  }
  const wanted: Record<string, string> = {
    HTTPS_PROXY: target.proxyUrl,
    NODE_EXTRA_CA_CERTS: target.caFile,
    NO_PROXY: CLAUDE_NO_PROXY,
  };
  // Task 69 in proxy mode: the project header reaches the gateway through
  // the proxy, which strips it before anything goes to Anthropic.
  const project = projectScope
    ? projectFromHeader(basename(paths.cwd))
    : undefined;
  if (project !== undefined) {
    const currentHeaders = env?.ANTHROPIC_CUSTOM_HEADERS;
    wanted.ANTHROPIC_CUSTOM_HEADERS = withProjectHeader(
      typeof currentHeaders === 'string' ? currentHeaders : undefined,
      project,
    );
  } else if (projectScope) {
    notes.push(
      `The folder name "${basename(paths.cwd)}" is not a plain project name, ` +
        'so no x-aipp-project header was written and the default data ' +
        'regions apply (docs/eligibility.md).',
    );
  }
  const state = readState(paths);
  const key = stateKey('claude', file);
  const prior = state[key]?.proxyEnv;
  if (Object.entries(wanted).every(([k, v]) => env?.[k] === v)) {
    return alreadyConnected(
      'claude',
      file,
      projectScope ? oldBackupNote(file) : [],
    );
  }
  const proxyEnv: Record<string, { previous: string | null; written: string }> =
    {};
  // Headers the user added to since still name the project aipp wrote.
  const withoutOurs = (k: string, value: string): string | null =>
    k === 'ANTHROPIC_CUSTOM_HEADERS' && prior?.[k]
      ? headersWithoutAipp(value, project, state[key]?.projectBefore)
      : value;
  const projectBefore = ownProjectLine(
    typeof env?.ANTHROPIC_CUSTOM_HEADERS === 'string'
      ? env.ANTHROPIC_CUSTOM_HEADERS
      : undefined,
    project,
    prior?.ANTHROPIC_CUSTOM_HEADERS
      ? { projectHeader: true, projectBefore: state[key]?.projectBefore }
      : undefined,
  );
  for (const [k, v] of Object.entries(wanted)) {
    const current = env?.[k];
    proxyEnv[k] = {
      previous: valueToRestore(
        typeof current === 'string' ? withoutOurs(k, current) : null,
        prior?.[k] && {
          previous: prior[k].previous,
          ours:
            typeof current === 'string' && sha256(current) === prior[k].written,
        },
      ),
      written: sha256(v),
    };
  }
  state[key] = {
    tool: 'claude',
    file,
    url: redactProxyUrl(target.proxyUrl),
    previous: null,
    createdEnv: state[key]?.createdEnv ?? env === undefined,
    proxyEnv,
    ...(projectBefore !== undefined ? { projectBefore } : {}),
  };
  notes.push(...backupOnce(paths, file, projectScope));
  settings.env = { ...(env ?? {}), ...wanted };
  writeSettings(file, settings);
  writeState(paths, state);
  // A base URL set by hand would still switch Remote Control off.
  for (const f of new Set([file, baseFile, claudeSettingsFile(paths)])) {
    const base = envOf(readSettings(f))?.ANTHROPIC_BASE_URL;
    if (typeof base === 'string') {
      notes.push(
        `${f} still sets ANTHROPIC_BASE_URL=${base}; Remote Control stays off ` +
          'until it is removed.',
      );
    }
  }
  return {
    tool: 'claude',
    file,
    outcome: 'connected',
    note: [
      'New Claude Code sessions use the aipp proxy, with Remote Control available; running ones keep their connection.',
      ...notes,
    ].join(' '),
  };
}

/** Undo {@link connectClaudeProxy}. */
export function disconnectClaudeProxy(
  paths: ConnectPaths,
  projectScope = false,
): ConnectResult {
  const file = claudeProxySettingsFile(paths, projectScope);
  const state = readState(paths);
  const key = stateKey('claude', file);
  const record = state[key];
  if (!record?.proxyEnv) {
    return { tool: 'claude', file, outcome: 'not-connected' };
  }
  const settings = readSettings(file);
  const env = envOf(settings) ?? {};
  const changed: string[] = [];
  for (const [k, { previous, written }] of Object.entries(record.proxyEnv)) {
    const current = env[k];
    if (typeof current !== 'string' || sha256(current) !== written) {
      changed.push(k);
      continue;
    }
    if (previous === null) {
      delete env[k];
    } else {
      env[k] = previous;
    }
  }
  if (record.createdEnv && Object.keys(env).length === 0) {
    delete settings.env;
  } else {
    settings.env = env;
  }
  writeSettings(file, settings);
  delete state[key];
  writeState(paths, state);
  return {
    tool: 'claude',
    file,
    outcome: changed.length > 0 ? 'changed' : 'disconnected',
    ...(changed.length > 0
      ? {
          note: `${changed.join(', ')} changed since aipp wrote them; left as they are.`,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------- Codex

/** Codex's login mode from its auth.json, or undefined when unknown. */
export function codexAuthMode(paths: ConnectPaths): string | undefined {
  const file = join(paths.codexHome ?? join(paths.home, '.codex'), 'auth.json');
  if (!existsSync(file)) {
    return undefined;
  }
  try {
    const auth = JSON.parse(readFileSync(file, 'utf8')) as {
      auth_mode?: unknown;
    };
    return typeof auth.auth_mode === 'string' ? auth.auth_mode : undefined;
  } catch {
    return undefined;
  }
}

const TABLE_HEADER = /^\s*\[/;
/**
 * A setting on one line, whose value is a quoted text: a `#` in it is part of
 * it (Task 147). Group 1 is the value with its quotes.
 */
const settingLine = (name: string): RegExp =>
  new RegExp(
    `^\\s*${name}\\s*=\\s*("(?!"")(?:[^"\\\\]|\\\\.)*"|'(?!'')[^']*')\\s*(#.*)?$`,
  );
const PROVIDER_LINE = settingLine('model_provider');
const AIPP_TABLE = `[model_providers.${CODEX_PROVIDER_ID}]`;
/** The same table in any legal form, and a table inside it. */
const AIPP_HEADER = tableHeader(']');
const AIPP_SUBTABLE = tableHeader('\\.');

function tableHeader(next: string): RegExp {
  const part = (name: string): string => `(?:${name}|"${name}"|'${name}')`;
  return new RegExp(
    `^\\s*\\[\\s*${part('model_providers')}\\s*\\.\\s*${part(CODEX_PROVIDER_ID)}\\s*${next}`,
  );
}

/**
 * Refuse a file whose own way of writing a setting aipp would not see: a second
 * one beside it makes the file invalid, and Codex would not start.
 */
function refuseUnusualForms(
  file: string,
  lines: string[],
  mode: 'chatgpt' | 'apikey',
): void {
  const starts = statementStarts(lines);
  const end = firstTable(lines);
  // Only what aipp writes in this mode can be in the way.
  const [name, line] =
    mode === 'chatgpt'
      ? (['openai_base_url', BASE_URL_LINE] as const)
      : (['model_provider', PROVIDER_LINE] as const);
  const any = new RegExp(`^\\s*(["']?)${name}\\1\\s*=`);
  const found = lines.filter((l, n) => n < end && starts[n] && any.test(l));
  if (found.length > 1 || (found.length === 1 && !line.test(found[0]))) {
    throw new ConnectError(
      `${file} sets ${name} in a way aipp does not edit; write it once, as ${name} = "..." on a line of its own.`,
    );
  }
  if (
    mode === 'apikey' &&
    lines.some(
      (l, n) =>
        n < end &&
        starts[n] &&
        /^\s*(?:model_providers|"model_providers"|'model_providers')\s*[=.]/.test(
          l,
        ),
    )
  ) {
    throw new ConnectError(
      `${file} lists model_providers in a way aipp cannot add to; write each as a [model_providers.NAME] table.`,
    );
  }
}

/**
 * For each line of a TOML file, whether a statement can begin there. Not inside
 * a text of several lines or a list, where a line may look like a table or a
 * setting (Task 147).
 */
function statementStarts(lines: string[]): boolean[] {
  let quote: string | undefined;
  let depth = 0;
  return lines.map((line) => {
    const starts = quote === undefined && depth === 0;
    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (quote !== undefined) {
        if (c === '\\' && quote === '"""') {
          i += 2;
        } else if (line.startsWith(quote, i)) {
          // The text may end in up to two quotes of its own.
          while (line[i] === quote[0]) {
            i += 1;
          }
          quote = undefined;
        } else {
          i += 1;
        }
      } else if (c === '#') {
        break;
      } else if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        quote = line.slice(i, i + 3);
        i += 3;
      } else if (c === '"' || c === "'") {
        i += 1;
        while (i < line.length && line[i] !== c) {
          i += c === '"' && line[i] === '\\' ? 2 : 1;
        }
        i += 1;
      } else {
        if (c === '[' || c === '{') {
          depth += 1;
        } else if (c === ']' || c === '}') {
          depth = Math.max(0, depth - 1);
        }
        i += 1;
      }
    }
    return starts;
  });
}

/** Index of the first table header line, or the line count. */
function firstTable(lines: string[]): number {
  const starts = statementStarts(lines);
  const i = lines.findIndex((l, n) => starts[n] && TABLE_HEADER.test(l));
  return i === -1 ? lines.length : i;
}

/** The first line before any table that is this setting, or -1. */
function topLevelLine(lines: string[], setting: RegExp): number {
  const starts = statementStarts(lines);
  const end = firstTable(lines);
  return lines.findIndex((l, n) => n < end && starts[n] && setting.test(l));
}

/** The top-level `model_provider` line index, or -1. */
function providerLine(lines: string[]): number {
  return topLevelLine(lines, PROVIDER_LINE);
}

/** The [start, end) line range of the aipp provider table, or undefined. */
function aippTable(lines: string[]): [number, number] | undefined {
  const starts = statementStarts(lines);
  const start = lines.findIndex((l, n) => starts[n] && AIPP_HEADER.test(l));
  if (start === -1) {
    return undefined;
  }
  return [start, tableEnd(lines, starts, start)];
}

/** Where the table that begins at `start` ends. */
function tableEnd(lines: string[], starts: boolean[], start: number): number {
  let end = start + 1;
  while (
    end < lines.length &&
    !(starts[end] && TABLE_HEADER.test(lines[end]))
  ) {
    end++;
  }
  // Empty lines and comments at its end belong to the table that follows.
  while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1])) {
    end--;
  }
  return end;
}

/**
 * Take aipp's table out, with the empty line before it and with tables inside
 * it: without it they would define a provider that lacks its address.
 *
 * @returns Whether there was anything to take out.
 */
function removeAippTables(lines: string[]): boolean {
  const before = lines.length;
  const range = aippTable(lines);
  if (range) {
    // Also drop the blank line aipp put before the table.
    const start =
      range[0] > 0 && lines[range[0] - 1].trim() === ''
        ? range[0] - 1
        : range[0];
    lines.splice(start, range[1] - start);
  }
  for (;;) {
    const starts = statementStarts(lines);
    const start = lines.findIndex((l, n) => starts[n] && AIPP_SUBTABLE.test(l));
    if (start === -1) {
      return lines.length < before;
    }
    lines.splice(start, tableEnd(lines, starts, start) - start);
  }
}

/**
 * The variable the aipp provider reads the local key from (Task 135). Only
 * its name is ever in the file; the key itself stays in the environment.
 */
function codexKeyEnv(lines: string[]): string | undefined {
  const range = aippTable(lines);
  const line = range
    ? lines
        .slice(range[0], range[1])
        .find((l) => l.trimStart().startsWith('env_http_headers'))
    : undefined;
  return line === undefined
    ? undefined
    : new RegExp(`"${LOCAL_KEY_HEADER}"\\s*=\\s*"([^"]+)"`).exec(line)?.[1];
}

/** At the start of a file only; {@link writeLines} keeps it there. */
const BYTE_ORDER_MARK = /^\ufeff/;

function readLines(file: string): { lines: string[]; eol: string } {
  const text = existsSync(file)
    ? readFileSync(file, 'utf8').replace(BYTE_ORDER_MARK, '')
    : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return { lines, eol };
}

function writeLines(file: string, lines: string[], eol: string): void {
  const mark =
    existsSync(file) && BYTE_ORDER_MARK.test(readFileSync(file, 'utf8'))
      ? '\ufeff'
      : '';
  writeFileAtomic(file, mark + lines.join(eol) + eol);
}

/** The base URL of the aipp provider in Codex's config, if selected. */
export function codexBaseUrl(file: string): string | undefined {
  const { lines } = readLines(file);
  const p = providerLine(lines);
  const selected =
    p !== -1 && PROVIDER_LINE.exec(lines[p])?.[1] === `"${CODEX_PROVIDER_ID}"`;
  const table = aippTable(lines);
  if (!selected || !table) {
    return undefined;
  }
  for (const line of lines.slice(table[0] + 1, table[1])) {
    const m = /^\s*base_url\s*=\s*"([^"]*)"/.exec(line);
    if (m) {
      return m[1];
    }
  }
  return undefined;
}

const BASE_URL_LINE = settingLine('openai_base_url');

/** The top-level `openai_base_url` line index, or -1. */
function baseUrlLine(lines: string[]): number {
  return topLevelLine(lines, BASE_URL_LINE);
}

/** The pass-through base URL `aipp connect codex` writes for a ChatGPT login. */
export function codexPassthroughUrl(url: string): string {
  return `${url}/backend-api/codex`;
}

/**
 * Point a ChatGPT-login Codex at the gateway's pass-through (Task 47, owner
 * Decision 4, D-021): set the top-level `openai_base_url`, which Codex uses
 * for inference, to `<url>/backend-api/codex`. Codex keeps its own login and
 * sends its own credential; aipp forwards the traffic to ChatGPT unchanged.
 * auth.json is never read beyond its login mode, and never written.
 */
/** The gateway address a ChatGPT login of Codex passes through, if any. */
export function codexPassthroughOf(file: string): string | undefined {
  const { lines } = readLines(file);
  const b = baseUrlLine(lines);
  const value =
    b === -1 ? undefined : BASE_URL_LINE.exec(lines[b])?.[1].slice(1, -1);
  const suffix = codexPassthroughUrl('');
  return value?.startsWith('http://127.0.0.1:') && value.endsWith(suffix)
    ? value.slice(0, -suffix.length)
    : undefined;
}

function connectCodexChatgpt(paths: ConnectPaths, url: string): ConnectResult {
  const file = codexConfigFile(paths);
  const value = `"${codexPassthroughUrl(url)}"`;
  // Before anything is undone for it.
  refuseUnusualForms(file, readLines(file).lines, 'chatgpt');
  const before = readState(paths)[stateKey('codex', file)];
  if (before && before.mode !== 'chatgpt') {
    disconnectCodex(paths);
  }
  const { lines, eol } = readLines(file);
  const b = baseUrlLine(lines);
  const current = b === -1 ? null : (BASE_URL_LINE.exec(lines[b])?.[1] ?? null);
  if (current === value) {
    followUrl(paths, stateKey('codex', file), url);
    return alreadyConnected('codex', file);
  }
  const state = readState(paths);
  const key = stateKey('codex', file);
  const prior = state[key];
  backupOnce(paths, file);
  const line = `openai_base_url = ${value}`;
  if (b === -1) {
    lines.splice(firstTable(lines), 0, line);
  } else {
    lines[b] = line;
  }
  writeLines(file, lines, eol);
  state[key] = {
    tool: 'codex',
    file,
    url,
    previous: valueToRestore(
      current,
      prior && {
        previous: prior.previous,
        ours: current === `"${codexPassthroughUrl(prior.url)}"`,
      },
    ),
    mode: 'chatgpt',
  };
  writeState(paths, state);
  return {
    tool: 'codex',
    file,
    outcome: 'connected',
    note:
      'Codex keeps its ChatGPT login; its traffic now passes through aipp ' +
      'to ChatGPT unchanged, and aipp reads the plan windows. Restart Codex.',
  };
}

/**
 * The settings of Codex as they were before aipp connected it, to start a
 * further login with (Task 140). Undefined when there are none, or when
 * Codex uses an aipp model provider: that belongs to its API key.
 */
export function codexConfigWithoutAipp(
  paths: ConnectPaths,
): string | undefined {
  const file = codexConfigFile(paths);
  if (!existsSync(file)) {
    return undefined;
  }
  const { lines, eol } = readLines(file);
  if (aippTable(lines)) {
    return undefined;
  }
  const record = readState(paths)[stateKey('codex', file)];
  const b = baseUrlLine(lines);
  const own =
    b !== -1 &&
    record !== undefined &&
    BASE_URL_LINE.exec(lines[b])?.[1] ===
      `"${codexPassthroughUrl(record.url)}"`;
  if (record?.mode === 'chatgpt' && own) {
    if (record.previous === null) {
      lines.splice(b, 1);
    } else {
      lines[b] = `openai_base_url = ${record.previous}`;
    }
  }
  return lines.join(eol) + eol;
}

/** Undo {@link connectCodexChatgpt}. */
function disconnectCodexChatgpt(
  paths: ConnectPaths,
  record: ConnectRecord,
): ConnectResult {
  const file = record.file;
  const state = readState(paths);
  const key = stateKey('codex', file);
  const { lines, eol } = readLines(file);
  const b = baseUrlLine(lines);
  const current = b === -1 ? null : (BASE_URL_LINE.exec(lines[b])?.[1] ?? null);
  delete state[key];
  if (current !== `"${codexPassthroughUrl(record.url)}"`) {
    writeState(paths, state);
    return {
      tool: 'codex',
      file,
      outcome: 'changed',
      note: 'openai_base_url no longer points at aipp; left as it is.',
    };
  }
  if (record.previous === null) {
    lines.splice(b, 1);
  } else {
    lines[b] = `openai_base_url = ${record.previous}`;
  }
  writeLines(file, lines, eol);
  writeState(paths, state);
  return { tool: 'codex', file, outcome: 'disconnected' };
}

/**
 * Connect Codex. Signed in with an API key, it selects an `aipp` model
 * provider talking the Responses protocol to `<url>/v1`. Signed in with
 * ChatGPT, it points Codex at the pass-through instead (Task 47).
 */
export function connectCodex(
  paths: ConnectPaths,
  url: string,
  keyEnv?: string,
): ConnectResult {
  if (codexAuthMode(paths) === 'chatgpt') {
    if (keyEnv !== undefined) {
      throw new ConnectError(
        'Codex is signed in with ChatGPT: its requests are passed through ' +
          'unread and take no local key, so --key-env has no use here.',
      );
    }
    return connectCodexChatgpt(paths, url);
  }
  const file = codexConfigFile(paths);
  refuseUnusualForms(file, readLines(file).lines, 'apikey');
  // Codex changed its login since: what the other mode wrote goes first.
  const before = readState(paths)[stateKey('codex', file)];
  if (before?.mode === 'chatgpt') {
    disconnectCodexChatgpt(paths, before);
  }
  const baseUrl = `${url}/v1`;
  const { lines, eol } = readLines(file);
  // A reconnect that names no variable keeps the one that is there.
  const currentKeyEnv = codexKeyEnv(lines);
  const wantedKeyEnv = keyEnv ?? currentKeyEnv;
  if (codexBaseUrl(file) === baseUrl && wantedKeyEnv === currentKeyEnv) {
    return alreadyConnected('codex', file);
  }
  const state = readState(paths);
  const key = stateKey('codex', file);
  const prior = state[key];
  const p = providerLine(lines);
  const selected =
    p === -1 ? null : (PROVIDER_LINE.exec(lines[p])?.[1] ?? null);
  const previous = valueToRestore(
    selected,
    prior && {
      previous: prior.previous,
      ours: selected === `"${CODEX_PROVIDER_ID}"`,
    },
  );
  const existing = aippTable(lines);
  if (existing && !prior) {
    throw new ConnectError(
      `${file} already has a ${AIPP_TABLE} table that aipp did not write; ` +
        'edit or remove it first.',
    );
  }
  backupOnce(paths, file);
  const selectLine = `model_provider = "${CODEX_PROVIDER_ID}"`;
  if (p === -1) {
    lines.splice(firstTable(lines), 0, selectLine);
  } else {
    lines[p] = selectLine;
  }
  const table = [
    AIPP_TABLE,
    'name = "aiproviderproxy"',
    `base_url = "${baseUrl}"`,
    'wire_api = "responses"',
    'env_key = "OPENAI_API_KEY"',
    ...(wantedKeyEnv !== undefined
      ? [`env_http_headers = { "${LOCAL_KEY_HEADER}" = "${wantedKeyEnv}" }`]
      : []),
  ];
  const range = aippTable(lines);
  if (range) {
    lines.splice(range[0], range[1] - range[0], ...table);
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
      lines.push('');
    }
    lines.push(...table);
  }
  writeLines(file, lines, eol);
  state[key] = {
    tool: 'codex',
    file,
    url,
    previous,
    addedProvider: prior?.addedProvider ?? true,
  };
  writeState(paths, state);
  return {
    tool: 'codex',
    file,
    outcome: 'connected',
    note:
      'Codex sends OPENAI_API_KEY to the gateway; set it, or let the gateway use its own key.' +
      (wantedKeyEnv !== undefined
        ? ` It reads its local key from ${wantedKeyEnv}, which must be set where Codex runs.`
        : ''),
  };
}

/** Undo {@link connectCodex}. */
export function disconnectCodex(paths: ConnectPaths): ConnectResult {
  const file = codexConfigFile(paths);
  const state = readState(paths);
  const key = stateKey('codex', file);
  const record = state[key];
  if (!record) {
    return { tool: 'codex', file, outcome: 'not-connected' };
  }
  if (record.mode === 'chatgpt') {
    return disconnectCodexChatgpt(paths, record);
  }
  const { lines, eol } = readLines(file);
  const p = providerLine(lines);
  const selected =
    p !== -1 && PROVIDER_LINE.exec(lines[p])?.[1] === `"${CODEX_PROVIDER_ID}"`;
  if (!selected) {
    // The selection is the user's; the table is still aipp's, and would stand
    // in the way of the next connect.
    if (record.addedProvider && removeAippTables(lines)) {
      writeLines(file, lines, eol);
    }
    delete state[key];
    writeState(paths, state);
    return {
      tool: 'codex',
      file,
      outcome: 'changed',
      note: 'model_provider no longer selects aipp; left as it is.',
    };
  }
  if (record.previous === null) {
    lines.splice(p, 1);
  } else {
    lines[p] = `model_provider = ${record.previous}`;
  }
  if (record.addedProvider) {
    removeAippTables(lines);
  }
  writeLines(file, lines, eol);
  delete state[key];
  writeState(paths, state);
  return { tool: 'codex', file, outcome: 'disconnected' };
}
