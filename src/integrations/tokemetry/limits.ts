/**
 * Push subscription-window readings to Tokemetry as limit snapshots (Task
 * 67.3).
 *
 * The gateway sees each plan's windows on the responses it passes through
 * (Task 67, Task 47). This module turns those readings into Tokemetry v2
 * `LimitSnapshotV2` records and posts them to `POST /api/v2/ingest/limits`,
 * which needs a token with only the `ingest:limits` scope. The source is the
 * gateway (`type: gateway`), so Tokemetry keeps this stream apart from the
 * collector's poll of the usage endpoints (FR-LIMIT-005); the poll stays as a
 * cross-check. Window kinds use the collector's names (`five_hour`,
 * `seven_day`, `primary`, `secondary`) so the two streams line up.
 *
 * Only a window whose utilization or reset changed since the last accepted
 * push is sent; Tokemetry also enforces a minimum interval per source,
 * provider and window. Pushing never blocks or fails a request.
 */

import { EXPORT_TIMEOUT_MS } from './batcher.js';
import type { Transport } from '../../providers/types.js';
import type { WindowSnapshot } from '../../ops/subscription/windows.js';

/** Path (under the Tokemetry base URL) of the v2 limits ingest endpoint. */
export const LIMITS_INGEST_PATH = '/api/v2/ingest/limits';

/** The v2 `LimitSnapshotV2` wire record (snake_case, strict). */
export interface LimitSnapshotWire {
  schema_version: 2;
  provider: string;
  window_kind: string;
  ts: string;
  utilization_pct: number;
  account: string;
  machine?: string;
  source: { type: 'gateway'; name: string; version: string };
  resets_at?: string;
  provenance: 'official';
}

/** Identity fields stamped on every record. */
export interface LimitSourceConfig {
  /** Source name, e.g. `aiproviderproxy`. */
  name: string;
  /** Gateway version. */
  version: string;
  machine?: string;
}

/**
 * The collector's window kind for a reading. Anthropic's `5h` and `7d`
 * (and per-model `7d_opus`, `7d-sonnet`) become `five_hour`, `seven_day`
 * and `seven_day_opus`; Codex windows use their header names (`primary`,
 * `secondary`) when known. Anything else is passed through, lower-cased.
 */
export function windowKind(
  provider: string,
  window: string,
  name?: string,
): string {
  if (provider === 'openai' && name) {
    return name;
  }
  const m = /^(\d+)([hd])(?:[-_](.+))?$/i.exec(window);
  if (m) {
    const words: Record<string, string> = {
      '5h': 'five_hour',
      '7d': 'seven_day',
    };
    const base = words[`${m[1]}${m[2].toLowerCase()}`];
    if (base) {
      return m[3] ? `${base}_${m[3].toLowerCase()}` : base;
    }
  }
  return window.toLowerCase();
}

/** Map one tracker snapshot to wire records, one per window. */
export function limitRecords(
  snapshot: WindowSnapshot,
  source: LimitSourceConfig,
): LimitSnapshotWire[] {
  const provider = snapshot.provider ?? 'anthropic';
  return snapshot.windows.map((w) => ({
    schema_version: 2,
    provider,
    window_kind: windowKind(provider, w.window, w.name),
    ts: new Date(snapshot.observedAt).toISOString(),
    // Percent, as the collector sends it; never negative (schema: ge=0).
    utilization_pct: Math.max(0, Math.round(w.utilization * 10_000) / 100),
    // A one-way fingerprint; the credential and account id never leave aipp.
    account: snapshot.account,
    ...(source.machine ? { machine: source.machine } : {}),
    source: { type: 'gateway', name: source.name, version: source.version },
    ...(w.resetsAt !== undefined
      ? { resets_at: new Date(w.resetsAt).toISOString() }
      : {}),
    provenance: 'official',
  }));
}

/**
 * Why Tokemetry refused a batch, for the warning: the token for 401/403,
 * otherwise the server's first validation message, which names the field.
 */
export function rejectionReason(status: number, body: string): string {
  if (status === 401 || status === 403) {
    return 'check the token and its ingest:limits scope';
  }
  try {
    const detail = (
      JSON.parse(body) as {
        detail?:
          | string
          | { errors?: Array<{ field_path?: string; message?: string }> };
      }
    ).detail;
    const first = typeof detail === 'string' ? detail : detail?.errors?.[0];
    const text =
      typeof first === 'string'
        ? first
        : first
          ? `${first.field_path ?? '?'}: ${first.message ?? ''}`
          : undefined;
    if (text) {
      return `Tokemetry said: ${text.slice(0, 200)}`;
    }
  } catch {
    // not JSON
  }
  return 'see the Tokemetry server log';
}

/** What makes two readings of one window the same, for change detection. */
function readingValue(record: LimitSnapshotWire): string {
  return `${record.utilization_pct}|${record.resets_at ?? ''}`;
}

/** What the pusher needs. */
export interface LimitPusherConfig extends LimitSourceConfig {
  /** Full URL of the limits ingest endpoint. */
  endpoint: string;
  /** Bearer token with the `ingest:limits` scope. */
  token: string;
}

/** The outcome of one flush. */
export interface LimitFlushResult {
  sent: number;
  /** HTTP status, 0 on a network error, undefined when nothing was sent. */
  status?: number;
}

/**
 * Collects changed windows and posts them in one batch per flush. A failed
 * post (network error, 429 or 5xx) keeps the records for the next flush; a
 * rejected one (other 4xx) drops them and reports the status, since sending
 * them again would fail the same way.
 */
export class TokemetryLimitPusher {
  /** Latest unsent record per `provider|account|window_kind`. */
  private readonly pending = new Map<string, LimitSnapshotWire>();
  /** `utilization|resets_at` last accepted per key. */
  private readonly sent = new Map<string, string>();

  constructor(
    private readonly cfg: LimitPusherConfig,
    private readonly deps: {
      transport: Transport;
      warn?: (message: string) => void;
    },
  ) {}

  /** Queue the windows of a snapshot that changed since the last push. */
  observe(snapshot: WindowSnapshot): void {
    for (const record of limitRecords(snapshot, this.cfg)) {
      const key = `${record.provider}|${record.account}|${record.window_kind}`;
      if (this.sent.get(key) === readingValue(record)) {
        this.pending.delete(key);
        continue;
      }
      this.pending.set(key, record);
    }
  }

  /** Records waiting to be sent. */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Post everything pending. Never throws. */
  async flush(): Promise<LimitFlushResult> {
    if (this.pending.size === 0) {
      return { sent: 0 };
    }
    const batch = [...this.pending];
    let status: number;
    let reply = '';
    try {
      const request = {
        url: this.cfg.endpoint,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.cfg.token}`,
        },
        // The batch envelope carries schema_version as well as each record:
        // Tokemetry answers 422 invalid_schema_version without it (seen live
        // 2026-12-17, Task 67.5).
        body: JSON.stringify({
          schema_version: 2,
          snapshots: batch.map(([, r]) => r),
        }),
      };
      const res = await this.deps.transport(request, {
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
      status = res.status;
      reply = res.body ?? '';
    } catch {
      status = 0;
    }
    const retry = status === 0 || status === 429 || status >= 500;
    if (status >= 200 && status < 300) {
      for (const [key, record] of batch) {
        this.sent.set(key, readingValue(record));
        // A reading that arrived during the post stays pending only if it
        // differs from what was just accepted.
        const now = this.pending.get(key);
        if (now && readingValue(now) === readingValue(record)) {
          this.pending.delete(key);
        }
      }
      return { sent: batch.length, status };
    }
    if (!retry) {
      for (const [key, record] of batch) {
        const now = this.pending.get(key);
        if (now && readingValue(now) === readingValue(record)) {
          this.pending.delete(key);
        }
      }
    }
    this.deps.warn?.(
      `tokemetry: limit push got ${status === 0 ? 'no response' : `HTTP ${status}`}; ` +
        (retry
          ? 'will retry'
          : `dropped the batch (${rejectionReason(status, reply)})`),
    );
    return { sent: 0, status };
  }
}
