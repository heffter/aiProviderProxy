/**
 * Socket-level egress guard (Task 30; PRD v2.3 section 14, NFR-SEC-003/004).
 *
 * The config-time base-URL check (`src/config/ssrf.ts`) only sees strings, so
 * a public-looking hostname that resolves to 127.0.0.1 or 169.254.169.254
 * passed it, and a DNS answer can change between validation and connect (DNS
 * rebinding). This module enforces the destination where it matters: when the
 * socket is opened.
 *
 * - Every outbound HTTP call (provider transport, Tokemetry exporter, alert
 *   webhook) goes through one fetch built by {@link createEgressFetch}, on
 *   undici's own fetch and Agent. undici is a pinned dependency because Node
 *   22's built-in fetch bundles undici 6 and rejects Agents from newer majors.
 * - The Agent's connector refuses literal private IPs, and resolves hostnames
 *   through {@link createGuardedLookup}, which rejects an answer containing ANY
 *   private address (fail closed, no filtering). The resolved address is the
 *   one the socket connects to, so there is no second resolution to race.
 *   `net.BlockList` is passed as well, as defence in depth on Node versions
 *   that support it.
 * - A configured local service (Ollama, a loopback Tokemetry) is reachable
 *   only through an exact origin (host and port) allowlist built from
 *   configured URLs whose host is private by name or literal. A public-looking
 *   name is never allowlisted, so it cannot become a rebinding bypass.
 * - Redirects are never followed (`redirect: 'manual'`).
 */

import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, isIPv4 } from 'node:net';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';

/** Raised when a destination is refused by the egress guard. */
export class EgressBlockedError extends Error {
  readonly code = 'AIPP_EGRESS_BLOCKED';
  constructor(message: string) {
    super(`egress blocked: ${message}`);
    this.name = 'EgressBlockedError';
  }
}

/** IPv4 ranges that are never a valid upstream: private, local, reserved. */
const IPV4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this host"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // carrier-grade NAT (RFC 6598)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

/** IPv6 ranges that are never a valid upstream. */
const IPV6_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['100::', 64], // discard
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  // Tunnelling and translation ranges, whose embedded IPv4 the parser does not
  // extract; no API upstream lives there (Task 54.9).
  // ::ffff:0:a.b.c.d; note ::ffff:0:0/96 would be the IPv4-mapped range,
  // which BlockList also applies to every plain IPv4 address.
  ['::ffff:0:0:0', 96], // IPv4-translated (RFC 2765)
  ['64:ff9b:1::', 48], // local-use NAT64 (RFC 8215)
  ['2001::', 32], // Teredo
  ['2002::', 16], // 6to4
  ['fec0::', 10], // deprecated site-local
];

/** A `net.BlockList` holding every blocked range. */
export function egressBlockList(): BlockList {
  const list = new BlockList();
  for (const [net, prefix] of IPV4_BLOCKED) {
    list.addSubnet(net, prefix, 'ipv4');
  }
  for (const [net, prefix] of IPV6_BLOCKED) {
    list.addSubnet(net, prefix, 'ipv6');
  }
  return list;
}

const BLOCK_LIST = egressBlockList();

/** Expand an IPv6 literal into eight 16-bit groups, or undefined if invalid. */
function ipv6Groups(ip: string): number[] | undefined {
  let text = ip;
  const tail: number[] = [];
  // A dotted IPv4 tail (::ffff:1.2.3.4) supplies the last two groups.
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted && isIPv4(dotted[1])) {
    const o = dotted[1].split('.').map(Number);
    tail.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
    text = text.slice(0, -dotted[1].length);
    text = text.endsWith('::') ? text : text.replace(/:$/, '');
  }
  const halves = text.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  const parse = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((g) => parseInt(g, 16));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - rest.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) {
    return undefined;
  }
  const groups = [
    ...head,
    ...new Array<number>(fill).fill(0),
    ...rest,
    ...tail,
  ];
  return groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)
    ? undefined
    : groups;
}

/**
 * The IPv4 address embedded in an IPv4-mapped (::ffff:a.b.c.d), IPv4-
 * compatible (::a.b.c.d) or NAT64 (64:ff9b::a.b.c.d) IPv6 address.
 */
function embeddedIPv4(groups: number[]): string | undefined {
  const zero = (from: number, to: number): boolean =>
    groups.slice(from, to).every((g) => g === 0);
  const mapped = zero(0, 5) && groups[5] === 0xffff;
  const compatible = zero(0, 6) && (groups[6] !== 0 || groups[7] > 1);
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6);
  if (!mapped && !compatible && !nat64) {
    return undefined;
  }
  const [hi, lo] = [groups[6], groups[7]];
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * True when an IP literal is private, loopback, link-local, CGNAT, multicast
 * or reserved, including IPv4 addresses embedded in IPv6. A string that is not
 * an IP literal returns false (resolve it first).
 */
export function isBlockedAddress(raw: string): boolean {
  const ip = raw
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  const family = isIP(ip);
  if (family === 4) {
    return BLOCK_LIST.check(ip, 'ipv4');
  }
  if (family !== 6) {
    return false;
  }
  const groups = ipv6Groups(ip);
  if (!groups) {
    // Unparseable as groups but accepted by isIP: refuse rather than guess.
    return true;
  }
  const v4 = embeddedIPv4(groups);
  if (v4 !== undefined) {
    return BLOCK_LIST.check(v4, 'ipv4');
  }
  return BLOCK_LIST.check(ip, 'ipv6');
}

/** The resolver signature the guard wraps (that of `dns.lookup`). */
export type LookupFn = (
  hostname: string,
  options: { all?: boolean; family?: number | string },
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => void;

const systemLookup: LookupFn = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true } as { all: true }, (err, list) =>
    callback(err, list),
  );
};

/**
 * Wrap a resolver so that every answer is validated. Any private address in
 * the answer rejects the whole lookup; partial answers are never filtered,
 * because a mixed answer is itself a sign of rebinding.
 */
export function createGuardedLookup(
  resolve: LookupFn = systemLookup,
): LookupFn {
  return (hostname, options, callback) => {
    const family =
      typeof options === 'object' && options !== null
        ? options.family
        : undefined;
    resolve(hostname, { all: true, family }, (err, result) => {
      if (err) {
        callback(err, []);
        return;
      }
      const list: LookupAddress[] = Array.isArray(result)
        ? result
        : [{ address: result, family: isIP(result) }];
      if (list.length === 0) {
        callback(
          Object.assign(new Error(`no address for ${hostname}`), {
            code: 'ENOTFOUND',
          }),
          [],
        );
        return;
      }
      const blocked = list.find((a) => isBlockedAddress(a.address));
      if (blocked) {
        callback(
          new EgressBlockedError(
            `${hostname} resolves to private address ${blocked.address}`,
          ),
          [],
        );
        return;
      }
      if (options?.all) {
        callback(null, list);
      } else {
        callback(null, list[0].address, list[0].family);
      }
    });
  };
}

/** Origins (host:port) that may reach private destinations. */
export interface EgressPolicy {
  readonly allowedOrigins: ReadonlySet<string>;
}

/** Lowercased, bracket-free host:port key for an origin. */
function originKey(host: string, port: number): string {
  return `${host.replace(/^\[|\]$/g, '').toLowerCase()}:${port}`;
}

/** Default port of an http(s) URL protocol. */
function defaultPort(protocol: string): number {
  return protocol === 'https:' ? 443 : 80;
}

/** True when a host is private by its own spelling (name or literal). */
export function isPrivateHostName(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(h) !== 0) {
    return isBlockedAddress(h);
  }
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  );
}

/**
 * Build the policy from URLs the operator configured (provider base URLs, a
 * Tokemetry endpoint or a webhook that opted in to private networking). Only
 * URLs whose host is private by name or literal are allowlisted; a public name
 * is left to the guarded path so it cannot be rebound to a private address.
 */
export function buildEgressPolicy(urls: readonly string[]): EgressPolicy {
  const allowed = new Set<string>();
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (!isPrivateHostName(url.hostname)) {
      continue;
    }
    const port = url.port ? Number(url.port) : defaultPort(url.protocol);
    allowed.add(originKey(url.hostname, port));
  }
  return { allowedOrigins: allowed };
}

/** Test seams for the guard. */
export interface EgressDeps {
  /** Resolver to validate (default: the system resolver). */
  lookup?: LookupFn;
}

/**
 * An undici Agent whose connector enforces {@link EgressPolicy} on every new
 * socket.
 */
export function createEgressDispatcher(
  policy: EgressPolicy,
  deps: EgressDeps = {},
  timeouts: EgressTimeouts = {},
): Agent {
  // undici's connector has its own connect timeout (10 s when unset).
  const connectTimeout =
    timeouts.connectMs !== undefined ? { timeout: timeouts.connectMs } : {};
  const guarded = buildConnector({
    lookup: createGuardedLookup(deps.lookup),
    blockList: egressBlockList(),
    ...connectTimeout,
  } as buildConnector.BuildOptions);
  const open = buildConnector({
    ...(deps.lookup ? { lookup: deps.lookup } : {}),
    ...connectTimeout,
  } as buildConnector.BuildOptions);
  const connect: buildConnector.connector = (opts, callback) => {
    const host = opts.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = opts.port ? Number(opts.port) : defaultPort(opts.protocol);
    if (policy.allowedOrigins.has(originKey(host, port))) {
      return open(opts, callback);
    }
    if (isIP(host) !== 0 && isBlockedAddress(host)) {
      callback(
        new EgressBlockedError(`${host}:${port} is a private address`),
        null,
      );
      return;
    }
    return guarded(opts, callback);
  };
  return new Agent({
    connect,
    ...(timeouts.headersMs !== undefined
      ? { headersTimeout: timeouts.headersMs }
      : {}),
    ...(timeouts.bodyMs !== undefined ? { bodyTimeout: timeouts.bodyMs } : {}),
  });
}

/**
 * Timeouts of one outbound request, in ms (Task 104). undici enforces all
 * three on the socket, so nothing is timed in JavaScript per chunk. Unset
 * means undici's default: 10 s to connect, 300 s for headers and body.
 */
export interface EgressTimeouts {
  /** Opening the connection, TLS included. */
  connectMs?: number;
  /** From the request being sent to the response headers. */
  headersMs?: number;
  /** The longest silence between two chunks of the response body. */
  bodyMs?: number;
}

/** Request init accepted by the egress fetch. */
export interface EgressInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeouts?: EgressTimeouts;
}

/** The single outbound HTTP function every subsystem uses. */
export type EgressFetch = (url: string, init: EgressInit) => Promise<Response>;

/**
 * The fetch implementation behind every {@link EgressFetch}. It is a mutable
 * seam on purpose: the egress-allowlist test harness swaps it to record every
 * outbound destination without network access.
 */
export const egressRuntime: {
  fetch: (url: string, init: Record<string, unknown>) => Promise<Response>;
} = {
  fetch: undiciFetch as unknown as (
    url: string,
    init: Record<string, unknown>,
  ) => Promise<Response>,
};

/**
 * Build the guarded fetch for a policy: undici fetch over the guarded
 * dispatcher, with redirects never followed.
 */
export function createEgressFetch(
  policy: EgressPolicy,
  deps: EgressDeps = {},
): EgressFetch {
  // undici sets its timeouts per dispatcher, not per request, so there is
  // one dispatcher (with its own connection pool) per distinct set. The sets
  // come from the provider config, so there are only a handful.
  const dispatchers = new Map<string, Agent>();
  const dispatcherFor = (timeouts: EgressTimeouts | undefined): Agent => {
    const key = timeouts
      ? `${timeouts.connectMs ?? ''}/${timeouts.headersMs ?? ''}/${timeouts.bodyMs ?? ''}`
      : '';
    let dispatcher = dispatchers.get(key);
    if (!dispatcher) {
      dispatcher = createEgressDispatcher(policy, deps, timeouts);
      dispatchers.set(key, dispatcher);
    }
    return dispatcher;
  };
  return (url, { timeouts, ...init }) =>
    egressRuntime.fetch(url, {
      ...init,
      dispatcher: dispatcherFor(timeouts),
      redirect: 'manual',
    });
}

let defaultFetch: EgressFetch | undefined;

/**
 * A guarded fetch that allows no private destination at all. Used where no
 * config-derived policy is available (library defaults); the runtime builds
 * its own from config.
 */
export function defaultEgressFetch(): EgressFetch {
  defaultFetch ??= createEgressFetch(buildEgressPolicy([]));
  return defaultFetch;
}
