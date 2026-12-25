/**
 * Browser-attack guard for the HTTP listener (Task 93; review finding S1).
 *
 * On a loopback bind the gateway trusts every local caller, and a web page in
 * the owner's browser is a local caller. Two attacks follow:
 *
 * - A cross-site "simple" POST (no CORS preflight) that spends the configured
 *   provider keys. Browsers always attach an `Origin` header to such a request,
 *   and can only send a safelisted content type (or none).
 * - DNS rebinding: a public hostname that resolves to 127.0.0.1, which makes
 *   the page same-origin with the gateway and lets it read the dashboard API.
 *   The `Host` header then carries the attacker's hostname.
 *
 * - A page that only makes the gateway work (Task 142): an image or script
 *   tag pointing at a costly route sends no `Origin`, and the page cannot read
 *   the answer, but the gateway builds it. `Sec-Fetch-Site` tells.
 *
 * The guard therefore checks `Host` (loopback binds only: off loopback every
 * route needs the access token, which a page does not have), refuses any
 * `Origin` that is neither the gateway's own nor allowlisted, and requires a
 * JSON content type on POST. It runs at the socket boundary, before any body
 * is read.
 */

import { isLoopbackHost } from '../config/loader.js';
import type { Config } from '../config/schema.js';

/** Why a request was refused; `undefined` means it may proceed. */
export interface GuardRefusal {
  status: 403 | 415;
  message: string;
}

/** The parts of a request the guard looks at. */
export interface GuardRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  host: string | undefined;
  origin: string | undefined;
  contentType: string | undefined;
  /** `Sec-Fetch-Site` and `Sec-Fetch-Mode`; only browsers send them. */
  fetchSite?: string;
  fetchMode?: string;
  /**
   * True for a route that forwards the client's own credential as raw bytes
   * (the Codex pass-through). No ambient key can be spent there, so the
   * content-type rule does not apply; Host and Origin still do.
   */
  rawRelay?: boolean;
}

/** Hostname of a `Host` header value, without port or IPv6 brackets. */
export function hostnameOf(hostHeader: string): string {
  const value = hostHeader.trim().toLowerCase();
  if (value.startsWith('[')) {
    // Anything but a port after the bracket is no address (Task 142).
    return /^\[([^\]]*)\](?::\d{1,5})?$/.exec(value)?.[1] ?? value;
  }
  const colon = value.lastIndexOf(':');
  // More than one colon without brackets is a bare IPv6 literal, not host:port.
  if (
    colon > 0 &&
    value.indexOf(':') === colon &&
    /^\d{1,5}$/.test(value.slice(colon + 1))
  ) {
    return value.slice(0, colon);
  }
  return value;
}

function hostAllowed(hostHeader: string, server: Config['server']): boolean {
  const name = hostnameOf(hostHeader);
  if (isLoopbackHost(name) || name === server.host.toLowerCase()) {
    return true;
  }
  return server.allowedHosts.some((h) => h.toLowerCase() === name);
}

function originAllowed(
  origin: string,
  hostHeader: string | undefined,
  server: Config['server'],
): boolean {
  const value = origin.trim().toLowerCase();
  if (server.allowedOrigins.some((o) => o.toLowerCase() === value)) {
    return true;
  }
  // The gateway's own pages (the dashboard) are same-origin with it.
  return (
    hostHeader !== undefined &&
    (value === `http://${hostHeader.trim().toLowerCase()}` ||
      value === `https://${hostHeader.trim().toLowerCase()}`)
  );
}

/** True for `application/json` and `application/<x>+json`, any parameters. */
export function isJsonContentType(contentType: string | undefined): boolean {
  if (contentType === undefined) {
    return false;
  }
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  return (
    mediaType === 'application/json' ||
    (mediaType.startsWith('application/') && mediaType.endsWith('+json'))
  );
}

/**
 * Decide whether a request may reach the gateway's handlers.
 *
 * Health probes are exempt: they return nothing private and monitoring tools
 * address the gateway by whatever name they like.
 *
 * @param request The request's method, path and guard-relevant headers.
 * @param config The effective config (`server.allowedHosts`,
 *   `server.allowedOrigins`, `server.requireJsonContentType`).
 * @returns A refusal, or `undefined` when the request may proceed.
 */
export function guardRequest(
  request: GuardRequest,
  config: Config,
): GuardRefusal | undefined {
  const { server } = config;
  if (
    request.method === 'GET' &&
    (request.path === '/health' || request.path === '/healthz')
  ) {
    return undefined;
  }
  if (isLoopbackHost(server.host)) {
    if (request.host === undefined || !hostAllowed(request.host, server)) {
      return {
        status: 403,
        message:
          `Host "${request.host ?? ''}" is not allowed. Address the gateway ` +
          'as 127.0.0.1 or localhost, or add the name to server.allowedHosts.',
      };
    }
  }
  if (
    request.origin !== undefined &&
    !originAllowed(request.origin, request.host, server)
  ) {
    return {
      status: 403,
      message:
        `Origin "${request.origin}" is not allowed. Browser pages may not ` +
        'call the gateway unless listed in server.allowedOrigins.',
    };
  }
  // Following a link to the dashboard is fine. A frame counts as following one
  // too; the page's own headers (`frame-ancestors`) keep it out of frames.
  if (
    request.origin === undefined &&
    (request.fetchSite === 'cross-site' || request.fetchSite === 'same-site') &&
    request.fetchMode !== 'navigate'
  ) {
    return {
      status: 403,
      message: 'Another site may not load from the gateway.',
    };
  }
  if (
    request.method === 'POST' &&
    !request.rawRelay &&
    server.requireJsonContentType &&
    !isJsonContentType(request.contentType)
  ) {
    return {
      status: 415,
      message:
        'POST requests need "content-type: application/json" ' +
        '(server.requireJsonContentType).',
    };
  }
  return undefined;
}
