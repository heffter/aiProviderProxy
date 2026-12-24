/**
 * Security helpers (epic AIPP-12, subtask 12.3; NFR-SEC-002, FR-AUTH-012).
 *
 * Constant-time credential comparison and owner-only permissions for local
 * state files. The token is never logged and never compared with a short-circuit
 * equality that could leak its length or a prefix via timing.
 */

import { spawnSync } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, parse, resolve } from 'node:path';

/**
 * Constant-time string comparison. Returns false for a length mismatch, but
 * still performs a comparison so the code path does not branch on length in a
 * timing-observable way.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    // Compare bb to itself to spend comparable time, then report the mismatch.
    timingSafeEqual(bb, bb);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** The account name Windows resolves for the current user. */
function windowsUser(): string {
  return process.env.USERDOMAIN
    ? `${process.env.USERDOMAIN}\\${userInfo().username}`
    : userInfo().username;
}

/**
 * Restrict a file or directory to the current user.
 *
 * POSIX: mode 0600 (0700 for a directory). Windows: POSIX modes do nothing
 * there, so the access-control list is replaced through `icacls`: it is
 * reset first, because dropping inheritance leaves entries that name another
 * account explicitly (a sandbox tool adds such entries, and files made by an
 * administrator start with them). Then the inherited entries are dropped and
 * one grant, full control for this user, is left. For
 * a directory the grant is inheritable, so files created in it later (SQLite
 * sidecars, logs, backups) are restricted without a call per file.
 *
 * @param path The file or directory.
 * @param platform The platform to act for; the current one by default.
 * @param directory True when `path` is a directory.
 * @returns false when the restriction could not be confirmed.
 */
export function restrictToUser(
  path: string,
  platform: NodeJS.Platform = process.platform,
  directory = false,
): boolean {
  if (platform !== 'win32') {
    try {
      chmodSync(path, directory ? 0o700 : 0o600);
      return true;
    } catch {
      return false;
    }
  }
  // icacls with an argument list, no shell.
  const grant = directory ? '(OI)(CI)F' : 'F';
  const icacls = (...args: string[]): boolean =>
    spawnSync('icacls', [path, ...args], {
      encoding: 'utf8',
      windowsHide: true,
    }).status === 0;
  // The grant is made even when the reset failed: less access is left then
  // than before, but the caller is told that it is not confirmed.
  const reset = icacls('/reset');
  return (
    icacls('/inheritance:r', '/grant:r', `${windowsUser()}:${grant}`) && reset
  );
}

/**
 * Whether a file or directory is readable by the current user only.
 *
 * @returns true or false when it could be determined; undefined when it could
 *   not (the file is missing, or `icacls` gave no usable answer).
 */
export function isRestrictedToUser(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  if (platform !== 'win32') {
    try {
      return (statSync(path).mode & 0o077) === 0;
    } catch {
      return undefined;
    }
  }
  const r = spawnSync('icacls', [path], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (r.status !== 0 || typeof r.stdout !== 'string') {
    return undefined;
  }
  // Each entry reads "<principal>:(<rights>)"; the first line also carries
  // the path in front. Principal names are localized, so they are compared
  // with this user's own name only.
  const principals = r.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(path, '').trim())
    .map((line) => /^(.+?):\(/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
  if (principals.length === 0) {
    return undefined;
  }
  const me = windowsUser().toLowerCase();
  return principals.every((name) => name.toLowerCase() === me);
}

/**
 * Restrict a file to the current user (see {@link restrictToUser}).
 *
 * @returns true if the restriction was applied.
 */
export function secureFile(path: string): boolean {
  return restrictToUser(path);
}

/**
 * Local state files that may hold secrets or private content. The state
 * directory itself is restricted too (see {@link secureStateFiles}); this
 * list is what gets a per-file restriction as well, and what `aipp doctor`
 * checks.
 */
export const STATE_FILES: readonly string[] = [
  'config.json',
  'config.json.bak',
  'credentials.json',
  'secrets.env',
  'history.jsonl',
  'routing-log.jsonl',
  'dynamic-shadow.jsonl',
  'window-burn.jsonl',
  'subscription-windows.json',
  'connect-state.json',
  'local-keys.json',
  'local-key-spend.json',
  'conformance.json',
  'codex-logins.json',
  'budget.db',
  'alerts.db',
  'sessions.db',
  'tokemetry-outbox.db',
  'cache/index.db',
  'mesh/mesh.db',
  'traces/index.db',
];

/** Suffixes of the SQLite sidecar files that hold the same data as the DB. */
const SQLITE_SIDECARS: readonly string[] = ['-wal', '-shm'];

/** Name patterns of other private files directly in the state directory. */
const PRIVATE_NAME =
  /\.token$|^replay-eval-.*\.json$|^council-eval-.*\.json$|^config\.json\.bak/;

/** Every existing private state file under `home`. */
export function existingStateFiles(home: string): string[] {
  const found = new Set<string>();
  for (const name of STATE_FILES) {
    for (const suffix of name.endsWith('.db')
      ? ['', ...SQLITE_SIDECARS]
      : ['']) {
      const path = join(home, name + suffix);
      if (existsSync(path)) {
        found.add(path);
      }
    }
  }
  try {
    for (const name of readdirSync(home)) {
      if (PRIVATE_NAME.test(name)) {
        found.add(join(home, name));
      }
    }
  } catch {
    // An unreadable or missing directory has nothing to list.
  }
  return [...found];
}

/** True for a directory too broad to restrict: a drive root or a home folder. */
function tooBroad(dir: string): boolean {
  const full = resolve(dir);
  return full === parse(full).root || full === resolve(homedir());
}

/**
 * Restrict the state directory and every existing state file in it to the
 * current user. The directory comes first: on Windows its inheritable grant
 * covers files created later; on POSIX mode 0700 keeps other users out of
 * everything inside. Best-effort and non-fatal.
 *
 * @returns The paths that were restricted.
 */
export function secureStateFiles(home: string): string[] {
  const secured: string[] = [];
  if (
    existsSync(home) &&
    !tooBroad(home) &&
    restrictToUser(home, process.platform, true)
  ) {
    secured.push(home);
  }
  for (const path of existingStateFiles(home)) {
    if (secureFile(path)) {
      secured.push(path);
    }
  }
  return secured;
}

/**
 * State files that other users can read, for `aipp doctor`.
 *
 * @returns The offending paths, and how many files could not be checked.
 */
export function unrestrictedStateFiles(home: string): {
  open: string[];
  unknown: number;
} {
  const open: string[] = [];
  let unknown = 0;
  for (const path of existingStateFiles(home)) {
    const restricted = isRestrictedToUser(path);
    if (restricted === undefined) {
      unknown += 1;
    } else if (!restricted) {
      open.push(path);
    }
  }
  return { open, unknown };
}
