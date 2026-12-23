/**
 * The gateway access token: who may call the gateway off loopback, and
 * keeping the token from ever travelling upstream (FR-AUTH-012, Task 26;
 * moved out of server.ts unchanged, Task 108).
 */

import type { Config } from '../config/index.js';
import { isLoopbackHost } from '../config/loader.js';
import { timingSafeEqualStr } from '../config/security.js';
import { header } from './request-util.js';

/** The bearer value of an `Authorization: Bearer <v>` header, if any. */
function bearerValue(headers: Record<string, string>): string | undefined {
  const auth = header(headers, 'authorization');
  return auth && /^Bearer\s+/i.test(auth)
    ? auth.replace(/^Bearer\s+/i, '')
    : undefined;
}

/**
 * True when the request presents the gateway access token, in `x-aipp-token`,
 * as an `Authorization: Bearer` value, or as `x-api-key` (clients that can only
 * be configured with an API key, such as Claude Code's ANTHROPIC_API_KEY).
 * Constant-time comparison so a token guess cannot be refined by timing.
 */
function presentsGatewayToken(
  headers: Record<string, string>,
  token: string | undefined,
): boolean {
  if (!token) {
    return false;
  }
  const candidates = [
    header(headers, 'x-aipp-token'),
    bearerValue(headers),
    header(headers, 'x-api-key'),
  ];
  return candidates.some(
    (presented) =>
      presented !== undefined && timingSafeEqualStr(presented, token),
  );
}

/**
 * The gateway authorization rule (FR-AUTH-012, amended by Task 26 / OD-1):
 * allowed when the gateway is bound to loopback (all callers are local), or
 * when a non-loopback deployment presents the configured access token. Applies
 * to inference endpoints as well as dashboard, control and memory endpoints.
 */
export function gatewayAuthorized(
  headers: Record<string, string>,
  config: Config,
  token: string | undefined,
): boolean {
  if (isLoopbackHost(config.server.host)) {
    return true;
  }
  return presentsGatewayToken(headers, token);
}

/**
 * Remove the gateway access token from client headers before anything can be
 * forwarded upstream (Task 26). `x-aipp-token` is always dropped; an
 * `Authorization: Bearer` or `x-api-key` value is dropped only when it equals
 * the gateway token, so a client's own provider credential (for example a
 * Claude subscription token, OD-2) still passes through.
 */
export function stripGatewayToken(
  headers: Record<string, string>,
  token: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (key === 'x-aipp-token') {
      continue;
    }
    if (token && key === 'authorization') {
      const value = /^Bearer\s+/i.test(v) ? v.replace(/^Bearer\s+/i, '') : v;
      if (timingSafeEqualStr(value, token)) {
        continue;
      }
    }
    if (token && key === 'x-api-key' && timingSafeEqualStr(v, token)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}
