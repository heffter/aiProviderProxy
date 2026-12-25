/**
 * Named Codex logins (Task 140): several ChatGPT accounts of the same
 * person, each in a Codex home of its own (`CODEX_HOME`).
 *
 * The user names the login a session starts with. aipp shows how full each
 * plan is and nothing more: it never picks an account, never moves a session
 * to another one, and never stores or copies a login token (D-012, D-021).
 * From a login's `auth.json` it reads the account id, to match the plan
 * readings, which are filed under a one-way fingerprint of that id.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

import { restrictToUser } from '../../config/security.js';
import { codexAccount } from '../../gateway/codex-passthrough.js';
import { durationText } from '../subscription/forecast.js';
import {
  planStopped,
  untilReset,
  type WindowSnapshot,
} from '../subscription/windows.js';
import {
  codexConfigWithoutAipp,
  ConnectError,
  type ConnectPaths,
} from './index.js';

/** The list of logins, in the aipp home: names and folders, no secret. */
export const CODEX_LOGINS_FILE = 'codex-logins.json';
/** The login in Codex's own home, when the user gave it no other name. */
export const MAIN_LOGIN = 'main';
/** What a login may be called; the subcommands are not names. */
const LOGIN_LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED = new Set([MAIN_LOGIN, 'add', 'remove']);

export interface CodexLogin {
  label: string;
  /** The Codex home (`CODEX_HOME`) of this login. */
  home: string;
}

const mainHome = (paths: ConnectPaths) => join(paths.home, '.codex');
const listFile = (paths: ConnectPaths) =>
  join(paths.aippHome, CODEX_LOGINS_FILE);

function readList(paths: ConnectPaths): CodexLogin[] {
  const file = listFile(paths);
  if (!existsSync(file)) {
    return [];
  }
  const logins = (
    JSON.parse(readFileSync(file, 'utf8')) as { logins?: unknown }
  ).logins;
  return (Array.isArray(logins) ? logins : []).filter(
    (l): l is CodexLogin =>
      typeof (l as CodexLogin | null)?.label === 'string' &&
      typeof (l as CodexLogin).home === 'string',
  );
}

function writeList(paths: ConnectPaths, logins: CodexLogin[]): void {
  mkdirSync(paths.aippHome, { recursive: true });
  const file = listFile(paths);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, logins }, null, 2)}\n`, {
    mode: 0o600,
  });
  restrictToUser(temp);
  renameSync(temp, file);
}

/** Every login: Codex's own home first, unless the user named it. */
export function codexLogins(paths: ConnectPaths): CodexLogin[] {
  const named = readList(paths);
  const main = mainHome(paths);
  return named.some((l) => resolve(l.home) === resolve(main))
    ? named
    : [{ label: MAIN_LOGIN, home: main }, ...named];
}

/**
 * Add a login. Its home is made when it does not exist and starts with a
 * copy of the main login's settings, without what aipp wrote into them.
 * Signing in is Codex's own business.
 *
 * @param home The Codex home; `~/.codex-<label>` when not given.
 * @throws ConnectError for a name or folder that is taken or not usable.
 */
export function addCodexLogin(
  paths: ConnectPaths,
  label: string,
  home = join(paths.home, `.codex-${label}`),
): { login: CodexLogin; copiedConfig: boolean } {
  if (!LOGIN_LABEL.test(label) || RESERVED.has(label)) {
    throw new ConnectError(
      `"${label}" cannot be the name of a login: use lower-case letters, digits, "-" and "_", and not ${[...RESERVED].join(', ')}`,
    );
  }
  const logins = readList(paths);
  const login = { label, home: resolve(paths.cwd, home) };
  if (logins.some((l) => l.label === label)) {
    throw new ConnectError(`there is a login "${label}" already`);
  }
  const same = logins.find((l) => resolve(l.home) === login.home);
  if (same) {
    throw new ConnectError(
      `${login.home} is the login "${same.label}" already`,
    );
  }
  mkdirSync(login.home, { recursive: true });
  const config = join(login.home, 'config.toml');
  const settings = existsSync(config)
    ? undefined
    : codexConfigWithoutAipp(paths);
  if (settings !== undefined) {
    writeFileSync(config, settings, 'utf8');
  }
  writeList(paths, [...logins, login]);
  return { login, copiedConfig: settings !== undefined };
}

/** Forget a login. Its folder, and the sign-in in it, are left alone. */
export function removeCodexLogin(
  paths: ConnectPaths,
  label: string,
): CodexLogin {
  const logins = readList(paths);
  const login = logins.find((l) => l.label === label);
  if (!login) {
    throw new ConnectError(`there is no login "${label}"`);
  }
  writeList(
    paths,
    logins.filter((l) => l !== login),
  );
  return login;
}

/** Whether a login is signed in, and the fingerprint of its account. */
export function loginAccount(login: CodexLogin): {
  signedIn: boolean;
  account?: string;
} {
  try {
    const auth = JSON.parse(
      readFileSync(join(login.home, 'auth.json'), 'utf8'),
    ) as { tokens?: { account_id?: unknown } | null };
    const id = auth.tokens?.account_id;
    return {
      signedIn: true,
      ...(typeof id === 'string' && id !== ''
        ? { account: codexAccount(id) }
        : {}),
    };
  } catch {
    return { signedIn: false };
  }
}

/** How full each login's plan is, as lines; the user draws the conclusion. */
export function codexLoginLines(
  logins: readonly CodexLogin[],
  snapshots: readonly WindowSnapshot[],
  now: number,
): string[] {
  const width = Math.max(...logins.map((l) => l.label.length));
  const seen = new Map<string, string>();
  return logins.map((login) => {
    const name = `  ${login.label.padEnd(width)}  `;
    const { signedIn, account } = loginAccount(login);
    if (!signedIn) {
      return `${name}not signed in: aipp codex ${login.label} login`;
    }
    if (account === undefined) {
      return `${name}signed in, but not with a ChatGPT plan aipp can recognise`;
    }
    const twin = seen.get(account);
    if (twin !== undefined) {
      return `${name}the same ChatGPT account as "${twin}": they share one plan`;
    }
    seen.set(account, login.label);
    const reading = snapshots.find(
      (s) => s.provider === 'openai' && s.account === account,
    );
    if (!reading) {
      return `${name}no reading yet: it comes with the first request through aipp`;
    }
    const windows = reading.windows.map((w) =>
      w.resetsAt !== undefined && w.resetsAt <= now
        ? `${w.window} reset since the last reading`
        : `${w.window} ${Math.round(w.utilization * 100)}% used${
            w.resetsAt !== undefined ? ` (${untilReset(w.resetsAt, now)})` : ''
          }`,
    );
    const stopped = planStopped(reading, now)
      ? '; the plan refused the last request'
      : '';
    return `${name}${windows.join(', ')}${stopped}; read ${durationText(Math.max(0, now - reading.observedAt))} ago`;
  });
}

/**
 * The program that starts Codex, without a shell in between. On Windows npm
 * installs `codex.cmd`, which only a shell can run; the script it calls is
 * started with this Node instead.
 *
 * @returns undefined when Codex is not found.
 */
export function findCodex(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): { command: string; args: string[] } | undefined {
  const path = Object.entries(env).find(
    ([key]) => key.toUpperCase() === 'PATH',
  )?.[1];
  for (const dir of (path ?? '').split(delimiter).filter(Boolean)) {
    if (platform !== 'win32') {
      const program = join(dir, 'codex');
      if (exists(program)) {
        return { command: program, args: [] };
      }
      continue;
    }
    const exe = join(dir, 'codex.exe');
    if (exists(exe)) {
      return { command: exe, args: [] };
    }
    const script = join(
      dir,
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    );
    if (exists(join(dir, 'codex.cmd')) && exists(script)) {
      return { command: process.execPath, args: [script] };
    }
  }
  return undefined;
}

/** The connect paths of one login, to connect or disconnect its Codex. */
export function loginPaths(
  paths: ConnectPaths,
  login: CodexLogin,
): ConnectPaths {
  return { ...paths, codexHome: login.home };
}
