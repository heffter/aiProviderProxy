/**
 * SSRF base-URL validation (epic AIPP-12, subtask 12.2; NFR-SEC-003/004).
 *
 * A configured provider base URL is a request destination the gateway will send
 * credentials to, so it is validated at config load: https is required, embedded
 * credentials are rejected, non-http(s) schemes are rejected, and private or
 * loopback destinations require an explicit per-provider opt-in
 * (`allowPrivateNetwork`) -- the guard against pointing a provider at an
 * internal service (169.254.x metadata, 10.x, localhost, ...).
 */

import { isPrivateHostName } from '../net/egress.js';

/** Thrown for a base URL that fails validation. */
export class BaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BaseUrlError';
  }
}

/** Validation policy for a base URL. */
export interface BaseUrlPolicy {
  /** Permit http and private/loopback destinations (default false). */
  allowPrivateNetwork?: boolean;
  /** The config key that opts in, named in the error message. */
  optInKey?: string;
}

/**
 * True when a hostname is private by its own spelling: a private, loopback,
 * link-local, CGNAT or reserved IP literal (including IPv4 embedded in IPv6),
 * or a local name (localhost, *.localhost, *.local, *.internal). Hostnames are
 * expected as `URL.hostname` gives them, which already normalizes decimal,
 * octal and hex IPv4 spellings. This is the config-time check; the
 * socket-level guard in `src/net/egress.ts` also validates resolved addresses.
 */
export function isPrivateHost(hostname: string): boolean {
  return isPrivateHostName(hostname);
}

/**
 * Validate a provider base URL against {@link BaseUrlPolicy}. Throws
 * {@link BaseUrlError} on any violation; returns normally when the URL is safe.
 */
export function validateBaseUrl(raw: string, policy: BaseUrlPolicy = {}): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BaseUrlError(`base URL is not a valid URL: "${raw}"`);
  }
  if (url.username || url.password) {
    throw new BaseUrlError('base URL must not embed credentials (user:pass@)');
  }
  const scheme = url.protocol.replace(':', '');
  if (scheme !== 'https' && scheme !== 'http') {
    throw new BaseUrlError(
      `base URL scheme "${scheme}" is not allowed (use https)`,
    );
  }
  const priv = isPrivateHost(url.hostname);
  if (!policy.allowPrivateNetwork) {
    if (scheme !== 'https') {
      throw new BaseUrlError('base URL must use https');
    }
    if (priv) {
      throw new BaseUrlError(
        `base URL host "${url.hostname}" is private/loopback; ` +
          `set ${policy.optInKey ?? 'providers.<id>.allowPrivateNetwork'} to opt in`,
      );
    }
  } else if (scheme === 'http' && !priv) {
    // http is only tolerated (under opt-in) for a private/loopback destination.
    throw new BaseUrlError('http base URLs are only allowed for private hosts');
  }
}
