/**
 * The Claude Code proxy's secrets on disk (Task 82, D-022).
 *
 * `<aipp home>/proxy/` holds:
 * - `ca.pem`: the authority's certificate; Claude Code trusts it through
 *   `NODE_EXTRA_CA_CERTS`. Not secret.
 * - `ca.key`: the authority's private key. Secret: with it, a certificate
 *   for the authority's hosts can be made.
 * - `token`: the proxy password, sent by Claude Code as Basic proxy
 *   authentication. Secret.
 *
 * The two secrets are written owner-only: mode 0600 on POSIX, and on Windows
 * an ACL with inheritance removed and full control for the current user only.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { createAuthority, type IssuedCert } from './certs.js';

/** The only host the proxy opens; every other host is tunnelled unread. */
export const INTERCEPT_HOSTS: readonly string[] = ['api.anthropic.com'];

/** Files of the proxy state. */
export interface ProxyFiles {
  dir: string;
  caCert: string;
  caKey: string;
  token: string;
}

/** The proxy state directory and file paths under the aipp home. */
export function proxyFiles(aippHome: string): ProxyFiles {
  const dir = join(aippHome, 'proxy');
  return {
    dir,
    caCert: join(dir, 'ca.pem'),
    caKey: join(dir, 'ca.key'),
    token: join(dir, 'token'),
  };
}

/** The loaded proxy state. */
export interface ProxyState {
  authority: IssuedCert;
  token: string;
  files: ProxyFiles;
}

/**
 * Restrict a file to the current user.
 *
 * @returns false when the restriction could not be confirmed.
 */
export function restrictToUser(
  file: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
      return true;
    } catch {
      return false;
    }
  }
  // icacls with an argument list, no shell: drop inherited entries, then
  // grant only this user. USERDOMAIN qualifies the account the way Windows
  // resolves it.
  const user = process.env.USERDOMAIN
    ? `${process.env.USERDOMAIN}\\${userInfo().username}`
    : userInfo().username;
  const r = spawnSync(
    'icacls',
    [file, '/inheritance:r', '/grant:r', `${user}:F`],
    { encoding: 'utf8', windowsHide: true },
  );
  return r.status === 0;
}

/** Load the proxy state, or undefined when `aipp proxy init` has not run. */
export function loadProxyState(aippHome: string): ProxyState | undefined {
  const files = proxyFiles(aippHome);
  if (![files.caCert, files.caKey, files.token].every((f) => existsSync(f))) {
    return undefined;
  }
  const token = readFileSync(files.token, 'utf8').trim();
  if (token === '') {
    return undefined;
  }
  return {
    authority: {
      certPem: readFileSync(files.caCert, 'utf8'),
      keyPem: readFileSync(files.caKey, 'utf8'),
    },
    token,
    files,
  };
}

/** What {@link initProxyState} did. */
export interface InitResult {
  state: ProxyState;
  created: boolean;
  /** Files whose owner-only restriction could not be confirmed. */
  unsecured: string[];
}

/**
 * Create the authority and token if missing (or always, with `rotate`).
 * Rotating makes every Claude Code connected through the proxy reconnect
 * with the new token and authority (`aipp connect claude` rewrites both).
 */
export function initProxyState(
  aippHome: string,
  options: { rotate?: boolean; platform?: NodeJS.Platform } = {},
): InitResult {
  const existing = options.rotate ? undefined : loadProxyState(aippHome);
  if (existing) {
    return { state: existing, created: false, unsecured: [] };
  }
  const files = proxyFiles(aippHome);
  mkdirSync(files.dir, { recursive: true });
  const authority = createAuthority(INTERCEPT_HOSTS);
  // 192 random bits, URL-safe so it fits in a proxy URL unescaped.
  const token = randomBytes(24).toString('base64url');
  // Secrets are created empty and restricted before they hold anything.
  const unsecured: string[] = [];
  for (const [file, content] of [
    [files.caKey, authority.keyPem],
    [files.token, `${token}\n`],
  ] as const) {
    writeFileSync(file, '');
    if (!restrictToUser(file, options.platform)) {
      unsecured.push(file);
    }
    writeFileSync(file, content);
  }
  writeFileSync(files.caCert, authority.certPem);
  return { state: { authority, token, files }, created: true, unsecured };
}
