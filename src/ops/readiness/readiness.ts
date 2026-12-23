/**
 * Readiness (Task 115): can this gateway do its work right now?
 *
 * `/health` says the process answers. `/readyz` says whether the things a
 * request depends on are usable: the local stores answer a query, the
 * price snapshot is current, the Claude Code proxy listens with a valid
 * certificate, and the Tokemetry outbox is not dropping events.
 *
 * Each check is a {@link ReadinessProbe}, a function with no arguments, so
 * the runtime decides what is checked and the report itself has no
 * dependencies. A probe never performs network I/O.
 *
 * Three results, after the IETF health-check draft's pass/warn/fail:
 * `fail` means requests will go wrong, and makes the gateway not ready
 * (HTTP 503). `warn` means it works with a known defect (costs unpriced,
 * a certificate about to expire), and the gateway stays ready.
 */

import { X509Certificate } from 'node:crypto';

/** The result of one check. */
export type CheckStatus = 'pass' | 'warn' | 'fail';

/** One named check and what it found. */
export interface ReadinessCheck {
  name: string;
  status: CheckStatus;
  /** What was found, for a person. Never contains a secret. */
  detail: string;
}

/** A check to run. It may throw: that is reported as a failure. */
export type ReadinessProbe = () => ReadinessCheck;

/** The overall answer. */
export interface ReadinessReport {
  /** `ready` (all pass), `degraded` (a warning) or `not_ready` (a failure). */
  status: 'ready' | 'degraded' | 'not_ready';
  checks: ReadinessCheck[];
}

/** The longest error text a check reports. */
const MAX_DETAIL = 200;

/**
 * Run every probe and combine the results. A probe that throws becomes a
 * failed check named `check-<position>`, with the error's message cut
 * short; one broken probe never hides the others.
 */
export function runReadiness(
  probes: readonly ReadinessProbe[],
): ReadinessReport {
  const checks = probes.map((probe, index): ReadinessCheck => {
    try {
      return probe();
    } catch (err) {
      return {
        name: `check-${index + 1}`,
        status: 'fail',
        detail: errorText(err),
      };
    }
  });
  const status = checks.some((c) => c.status === 'fail')
    ? 'not_ready'
    : checks.some((c) => c.status === 'warn')
      ? 'degraded'
      : 'ready';
  return { status, checks };
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}...` : text;
}

/**
 * A local store answers a query. `ping` throws when the database is
 * closed, locked beyond its timeout or unreadable.
 */
export function storeProbe(name: string, ping: () => void): ReadinessProbe {
  return () => {
    try {
      ping();
      return { name: `store:${name}`, status: 'pass', detail: 'answers' };
    } catch (err) {
      return { name: `store:${name}`, status: 'fail', detail: errorText(err) };
    }
  };
}

/** What the price probe needs to know about the snapshot. */
export interface PriceSnapshotState {
  /** ISO time of the last successful fetch; undefined when there is none. */
  fetchedAt?: string;
  /** Whether the snapshot is missing or past its expiry. */
  stale: boolean;
}

/**
 * The price snapshot is present and not expired. A stale or missing
 * snapshot is a warning, not a failure: requests are still served, with
 * costs recorded as unknown or at old prices.
 */
export function priceSnapshotProbe(
  state: () => PriceSnapshotState,
  now: () => number = Date.now,
): ReadinessProbe {
  return () => {
    const { fetchedAt, stale } = state();
    const name = 'price-snapshot';
    if (fetchedAt === undefined) {
      return {
        name,
        status: 'warn',
        detail: 'no price snapshot; costs are recorded as unknown',
      };
    }
    const hours = Math.max(0, (now() - Date.parse(fetchedAt)) / 3_600_000);
    const age = `fetched ${hours.toFixed(1)} h ago`;
    return stale
      ? { name, status: 'warn', detail: `${age}, past its expiry` }
      : { name, status: 'pass', detail: age };
  };
}

/** What the proxy probe needs to know. */
export interface ProxyState {
  /** Whether the proxy is accepting connections. */
  listening: boolean;
  /** The authority certificate (PEM) the proxy signs with, when known. */
  certPem?: string;
}

/**
 * The Claude Code proxy listens and its authority certificate is valid.
 * Not listening or expired is a failure: clients that go through the proxy
 * cannot work. A certificate within `warnDays` of its end is a warning.
 */
export function proxyProbe(
  state: () => ProxyState,
  warnDays: number,
  now: () => number = Date.now,
): ReadinessProbe {
  return () => {
    const name = 'proxy';
    const { listening, certPem } = state();
    if (!listening) {
      return { name, status: 'fail', detail: 'enabled but not listening' };
    }
    if (certPem === undefined) {
      return { name, status: 'fail', detail: 'no authority certificate' };
    }
    return { name, ...certificateCheck(certPem, warnDays, now()) };
  };
}

/**
 * Whether a certificate is valid now, and for how long. Not yet valid or
 * expired is a failure; within `warnDays` of its end is a warning. Used by
 * the readiness check and by `aipp doctor`, so both say the same.
 * @throws when `certPem` is not a certificate.
 */
export function certificateCheck(
  certPem: string,
  warnDays: number,
  nowMs: number,
): { status: CheckStatus; detail: string } {
  const cert = new X509Certificate(certPem);
  const end = Date.parse(cert.validTo);
  const start = Date.parse(cert.validFrom);
  const days = (end - nowMs) / 86_400_000;
  if (nowMs < start) {
    return {
      status: 'fail',
      detail: `certificate not valid before ${cert.validFrom}`,
    };
  }
  if (days <= 0) {
    return {
      status: 'fail',
      detail: `certificate expired on ${cert.validTo}; run aipp proxy init --rotate`,
    };
  }
  const left = `certificate valid for ${Math.floor(days)} more days`;
  return days <= warnDays
    ? { status: 'warn', detail: `${left}; run aipp proxy init --rotate` }
    : { status: 'pass', detail: left };
}

/** What the outbox probe needs to know. */
export interface OutboxState {
  pending: number;
  dead: number;
  /** False when there are dead letters or the backlog is over its limit. */
  healthy: boolean;
}

/**
 * The Tokemetry outbox delivers. Dead letters or a large backlog are a
 * warning: the gateway serves requests either way, and the events stay on
 * disk.
 */
export function outboxProbe(state: () => OutboxState): ReadinessProbe {
  return () => {
    const { pending, dead, healthy } = state();
    return {
      name: 'tokemetry-outbox',
      status: healthy ? 'pass' : 'warn',
      detail: `${pending} pending, ${dead} dead`,
    };
  };
}
