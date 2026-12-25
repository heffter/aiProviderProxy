/**
 * Local keys (Task 122): an identity for each client of the gateway.
 *
 * One key per client (Claude Code, Codex, a script, a project). A request
 * that presents a key in the `x-aipp-key` header is recorded under the
 * key's label, may only ask for the models the key allows, and is refused
 * once the key has spent its budget.
 *
 * What a key is and is not. The gateway has a single owner, and every
 * key is the owner's own. A key says which tool a request came from and
 * holds that tool to limits the owner chose: a guard against a runaway
 * script, not a wall between people. The file is in the owner's state
 * directory; a program running as the owner can read and change it, as it
 * can the rest of the configuration.
 *
 * Storage: `local-keys.json`, owner-only. The key itself is shown once,
 * when it is made; the file holds its SHA-256. A fast hash is the right
 * one here: the key is 256 random bits, so there is nothing to guess, and
 * the hash is computed on every request.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { restrictToUser } from '../config/security.js';

/** The key store, in the state directory. */
export const LOCAL_KEYS_FILE = 'local-keys.json';

/** The request header a client presents its key in. */
export const LOCAL_KEY_HEADER = 'x-aipp-key';

/** What every key starts with, so one is recognised when seen. */
export const LOCAL_KEY_PREFIX = 'aippk_';

/** A label: what the key's requests are recorded under. */
export const LOCAL_KEY_LABEL = /^[a-z0-9][a-z0-9._-]{0,47}$/;

/**
 * How long the gateway uses the key file it has read before it looks
 * whether the file changed, ms. A key made or revoked while the gateway
 * runs takes effect within this time.
 */
export const KEY_RECHECK_MS = 1000;

/** `server.localKeys.mode`. */
export type LocalKeyMode = 'off' | 'optional' | 'required';

/** One key, as stored. */
export interface LocalKeyRecord {
  /** Short public id (hex), shown in lists. */
  id: string;
  /** What the key's requests are recorded under. */
  label: string;
  /** SHA-256 of the key, hex. */
  hash: string;
  /** ISO time it was made. */
  createdAt: string;
  /** ISO time it was revoked; a revoked key is refused. */
  revokedAt?: string;
  /**
   * The models the key may ask for; `*` stands for any run of characters.
   * Absent: every model.
   */
  models?: string[];
  /** Most API spend per UTC day, USD. Absent: no limit. */
  dailyUsd?: number;
  /** Most API spend per UTC calendar month, USD. Absent: no limit. */
  monthlyUsd?: number;
  /** The routing preset its requests are routed with (Task 136). */
  preset?: string;
}

/** The limits a key is made with. */
export interface LocalKeyLimits {
  models?: string[];
  dailyUsd?: number;
  monthlyUsd?: number;
  preset?: string;
}

/** A problem the caller can fix (a taken label, an unknown key). */
export class LocalKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalKeyError';
  }
}

/** The key file's path under a state directory. */
export function localKeysPath(home: string): string {
  return join(home, LOCAL_KEYS_FILE);
}

/** SHA-256 of a key, hex. */
export function hashLocalKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Every stored key, revoked ones included; none when there is no file. */
export function readLocalKeys(home: string): LocalKeyRecord[] {
  const path = localKeysPath(home);
  if (!existsSync(path)) {
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new LocalKeyError(
      `${path} is not readable as JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const keys = (raw as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) {
    throw new LocalKeyError(`${path} holds no "keys" list`);
  }
  return keys.filter(isRecord).map(cleanRecord);
}

function isRecord(value: unknown): value is LocalKeyRecord {
  const r = value as Partial<LocalKeyRecord> | null;
  return (
    typeof r === 'object' &&
    r !== null &&
    typeof r.id === 'string' &&
    typeof r.label === 'string' &&
    typeof r.hash === 'string' &&
    /^[0-9a-f]{64}$/.test(r.hash)
  );
}

/** A record with only the fields this module knows, each of its type. */
function cleanRecord(r: LocalKeyRecord): LocalKeyRecord {
  const usd = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const models = Array.isArray(r.models)
    ? r.models.filter((m): m is string => typeof m === 'string' && m !== '')
    : undefined;
  const dailyUsd = usd(r.dailyUsd);
  const monthlyUsd = usd(r.monthlyUsd);
  return {
    id: r.id,
    label: r.label,
    hash: r.hash,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
    ...(typeof r.revokedAt === 'string' ? { revokedAt: r.revokedAt } : {}),
    // An empty list would allow nothing; it is read as "no list".
    ...(models && models.length > 0 ? { models } : {}),
    ...(dailyUsd !== undefined ? { dailyUsd } : {}),
    ...(monthlyUsd !== undefined ? { monthlyUsd } : {}),
    ...(typeof r.preset === 'string' ? { preset: r.preset } : {}),
  };
}

/** Write the key file: whole, and never readable by others. */
function writeLocalKeys(home: string, keys: LocalKeyRecord[]): void {
  mkdirSync(home, { recursive: true });
  const path = localKeysPath(home);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, keys }, null, 2)}\n`, {
    mode: 0o600,
  });
  restrictToUser(temp);
  renameSync(temp, path);
}

/**
 * Make a key.
 *
 * @returns The key, which is not stored and cannot be shown again, and
 *   its record.
 * @throws LocalKeyError when the label is not a label or is in use.
 */
export function createLocalKey(
  home: string,
  label: string,
  limits: LocalKeyLimits = {},
  now: number = Date.now(),
): { key: string; record: LocalKeyRecord } {
  if (!LOCAL_KEY_LABEL.test(label)) {
    throw new LocalKeyError(
      `"${label}" is not a label: lower-case letters, digits, ".", "_" and "-", ` +
        'starting with a letter or digit, at most 48 characters',
    );
  }
  const keys = readLocalKeys(home);
  if (keys.some((k) => k.label === label && !k.revokedAt)) {
    throw new LocalKeyError(
      `a key with the label "${label}" exists; revoke it first or choose another label`,
    );
  }
  const key = LOCAL_KEY_PREFIX + randomBytes(32).toString('base64url');
  let id = randomBytes(4).toString('hex');
  while (keys.some((k) => k.id === id)) {
    id = randomBytes(4).toString('hex');
  }
  const record = cleanRecord({
    id,
    label,
    hash: hashLocalKey(key),
    createdAt: new Date(now).toISOString(),
    ...limits,
  });
  writeLocalKeys(home, [...keys, record]);
  return { key, record };
}

/**
 * Revoke a key by its label or id. The record stays, so that old usage
 * keeps its label and the label's history is not taken over silently.
 *
 * @throws LocalKeyError when no key that is still valid matches.
 */
export function revokeLocalKey(
  home: string,
  labelOrId: string,
  now: number = Date.now(),
): LocalKeyRecord {
  const keys = readLocalKeys(home);
  const target = keys.find(
    (k) => !k.revokedAt && (k.label === labelOrId || k.id === labelOrId),
  );
  if (!target) {
    throw new LocalKeyError(`no valid key with the label or id "${labelOrId}"`);
  }
  target.revokedAt = new Date(now).toISOString();
  writeLocalKeys(home, keys);
  return target;
}

/** Whether a model name matches a pattern in which `*` is any run. */
export function modelMatches(pattern: string, model: string): boolean {
  const parts = pattern.split('*');
  const first = parts[0];
  if (parts.length === 1) {
    return model === pattern;
  }
  const last = parts[parts.length - 1];
  if (
    model.length < first.length + last.length ||
    !model.startsWith(first) ||
    !model.endsWith(last)
  ) {
    return false;
  }
  // Each middle part at its first place after the one before. Not a regular
  // expression (Task 142): several stars made one backtrack over a long name
  // a client sends, and that stopped the whole gateway.
  let from = first.length;
  const end = model.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const at = model.indexOf(part, from);
    if (at === -1 || at + part.length > end) {
      return false;
    }
    from = at + part.length;
  }
  return true;
}

/** The most of a client's model name a refusal repeats. */
const MODEL_NAME_SHOWN = 200;

/** Whether a key may ask for a model. */
export function keyAllowsModel(record: LocalKeyRecord, model: string): boolean {
  return (
    record.models === undefined ||
    record.models.some((pattern) => modelMatches(pattern, model))
  );
}

/**
 * Headers without the local key. The key is for the gateway alone: no
 * provider ever needs it, so it is taken off before a request goes on.
 */
export function stripLocalKey(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== LOCAL_KEY_HEADER) {
      out[name] = value;
    }
  }
  return out;
}

/** Whether a valid key of this directory has a budget. */
export function hasBudgetedKey(home: string): boolean {
  try {
    return readLocalKeys(home).some((k) => !k.revokedAt && isBudgeted(k));
  } catch {
    // A damaged file is reported by the gate.
    return false;
  }
}

/** What presenting (or not presenting) a key amounts to. */
export type KeyReading =
  | { kind: 'none' }
  | { kind: 'ok'; record: LocalKeyRecord }
  | { kind: 'unknown' }
  | { kind: 'revoked'; label: string };

/** What a key has spent, as the gateway needs it for the limits. */
export interface KeySpendView {
  /** API spend of a label in the UTC day and month of `now`, USD. */
  spent(
    label: string,
    now: number,
  ): {
    dailyUsd: number;
    monthlyUsd: number;
    /** What running requests are expected to cost, not in the others. */
    reservedUsd?: number;
  };
  /** Hold the estimated cost of a hop about to be sent (Task 143). */
  reserve?(attemptId: string, label: string, usd: number | undefined): void;
  /** Drop it again: the hop was not sent, or has ended. */
  release?(attemptId: string | undefined): number | undefined;
}

/** Whether a key's spend is limited. */
export function isBudgeted(record: LocalKeyRecord): boolean {
  return record.dailyUsd !== undefined || record.monthlyUsd !== undefined;
}

/** Why a request is refused for its key, and with which status. */
export interface KeyRefusal {
  status: 401 | 403 | 429;
  kind: 'authentication' | 'permission' | 'budget';
  message: string;
}

/**
 * The gateway's view of the keys: reads the file, notices when it
 * changes, and answers the two questions a request raises (whose is it,
 * and may it go on).
 */
export class LocalKeyGate {
  private byHash = new Map<string, LocalKeyRecord>();
  private checkedAt = Number.NEGATIVE_INFINITY;
  private stamp = '';
  private readonly now: () => number;
  private readonly recheckMs: number;
  private readonly warn: (message: string) => void;

  constructor(
    private readonly home: string,
    private readonly spend?: KeySpendView,
    private readonly options: {
      now?: () => number;
      recheckMs?: number;
      warn?: (message: string) => void;
      /** Whether requests can be priced now; assumed when omitted. */
      canPrice?: () => boolean;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.recheckMs = options.recheckMs ?? KEY_RECHECK_MS;
    this.warn = options.warn ?? (() => undefined);
  }

  /** Read the file again if it changed since it was last read. */
  private refresh(): void {
    const now = this.now();
    if (now - this.checkedAt < this.recheckMs) {
      return;
    }
    this.checkedAt = now;
    let stamp = '';
    try {
      const s = statSync(localKeysPath(this.home));
      stamp = `${s.mtimeMs}:${s.size}`;
    } catch {
      // No file: no keys.
    }
    if (stamp === this.stamp) {
      return;
    }
    try {
      // No file reads as no keys.
      const keys = readLocalKeys(this.home);
      this.byHash = new Map(keys.map((k) => [k.hash, k]));
      this.stamp = stamp;
    } catch (err) {
      // A file that cannot be read keeps the keys read before it: a
      // half-written or damaged file must not lock every client out, nor
      // let a revoked key back in.
      this.stamp = stamp;
      this.warn(
        `local keys: ${err instanceof Error ? err.message : String(err)}; ` +
          'the keys read before are still in use',
      );
    }
  }

  /** How many keys are valid right now. */
  validCount(): number {
    this.refresh();
    let n = 0;
    for (const k of this.byHash.values()) {
      if (!k.revokedAt) {
        n += 1;
      }
    }
    return n;
  }

  /** Whose request this is, from the value of its key header. */
  identify(presented: string | undefined): KeyReading {
    const key = presented?.trim();
    if (key === undefined || key === '') {
      return { kind: 'none' };
    }
    this.refresh();
    // Looked up by hash: what the lookup's timing could tell is about the
    // hash of a 256-bit random value, which leads nowhere.
    const record = this.byHash.get(hashLocalKey(key));
    if (!record) {
      return { kind: 'unknown' };
    }
    return record.revokedAt
      ? { kind: 'revoked', label: record.label }
      : { kind: 'ok', record };
  }

  /** Hold a hop's estimated cost against its key's budget (Task 143). */
  reserve(
    record: LocalKeyRecord,
    attemptId: string,
    usd: number | undefined,
  ): void {
    if (isBudgeted(record)) {
      this.spend?.reserve?.(attemptId, record.label, usd);
    }
  }

  /** Drop the reservation of a hop that was not sent after all. */
  release(attemptId: string): void {
    this.spend?.release?.(attemptId);
  }

  /**
   * Whether a request may go on without a valid key.
   *
   * @returns The refusal, or undefined when it may.
   */
  static admission(
    reading: KeyReading,
    mode: LocalKeyMode,
  ): KeyRefusal | undefined {
    if (reading.kind === 'ok') {
      return undefined;
    }
    if (reading.kind === 'unknown') {
      return {
        status: 401,
        kind: 'authentication',
        message: `the key in the ${LOCAL_KEY_HEADER} header is not a key of this gateway (aipp key list)`,
      };
    }
    if (reading.kind === 'revoked') {
      return {
        status: 401,
        kind: 'authentication',
        message: `the key "${reading.label}" in the ${LOCAL_KEY_HEADER} header was revoked`,
      };
    }
    return mode === 'required'
      ? {
          status: 401,
          kind: 'authentication',
          message:
            `this gateway requires a local key (server.localKeys.mode is ` +
            `"required"): send one in the ${LOCAL_KEY_HEADER} header (aipp key create)`,
        }
      : undefined;
  }

  /**
   * Whether a key's request for these models may go on: every model must
   * be on the key's list, and the key must have budget left.
   */
  refusal(record: LocalKeyRecord, models: string[]): KeyRefusal | undefined {
    return this.modelRefusal(record, models) ?? this.budgetRefusal(record);
  }

  /** The refusal of a key that may not use one of these models. */
  modelRefusal(
    record: LocalKeyRecord,
    models: string[],
  ): KeyRefusal | undefined {
    for (const model of models) {
      if (!keyAllowsModel(record, model)) {
        return {
          status: 403,
          kind: 'permission',
          message:
            `the key "${record.label}" may not use the model "${model.slice(0, MODEL_NAME_SHOWN)}"; ` +
            `it allows: ${(record.models ?? []).join(', ')}`,
        };
      }
    }
    return undefined;
  }

  /**
   * The refusal of a key without budget left for a paid request. Counted are
   * what its finished requests cost and the estimated cost of those that are
   * running (Task 143). A soft limit: the request that crosses it is sent.
   */
  budgetRefusal(record: LocalKeyRecord): KeyRefusal | undefined {
    if (!this.spend || !isBudgeted(record)) {
      return undefined;
    }
    // Task 143: without prices every request seems to cost nothing, and the
    // budget would hold nobody back.
    if (this.options.canPrice && !this.options.canPrice()) {
      return {
        status: 429,
        kind: 'budget',
        message:
          `the key "${record.label}" has a budget, and aipp has no prices to ` +
          'hold it to: restart the gateway so that it loads them from ' +
          'Tokemetry, or set budget.unpriced.inputUsdPerMTok and ' +
          'outputUsdPerMTok',
      };
    }
    const spent = this.spend.spent(record.label, this.now());
    const reserved = spent.reservedUsd ?? 0;
    const over = (
      used: number,
      limit: number | undefined,
      period: string,
    ): KeyRefusal | undefined =>
      limit !== undefined && used + reserved >= limit
        ? {
            status: 429,
            kind: 'budget',
            message:
              used >= limit
                ? `the key "${record.label}" has reached its ${period} budget: ` +
                  `$${used.toFixed(2)} of $${limit.toFixed(2)}`
                : `the key "${record.label}" has no room in its ${period} budget ` +
                  `right now: $${used.toFixed(2)} spent and $${reserved.toFixed(2)} ` +
                  `reserved for running requests, of $${limit.toFixed(2)}`,
          }
        : undefined;
    return (
      over(spent.dailyUsd, record.dailyUsd, 'daily') ??
      over(spent.monthlyUsd, record.monthlyUsd, 'monthly')
    );
  }
}
