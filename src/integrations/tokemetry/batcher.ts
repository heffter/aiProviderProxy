/**
 * Tokemetry exporter batcher (epic AIPP-5, subtask 5.3; FR-TOK, NFR-REL).
 *
 * Drains the durable outbox in batches and POSTs them to the ingest API with:
 * - exponential backoff with a cap on retryable failures
 *   (429/5xx/timeout/connection),
 * - dead-lettering by age, not by attempt count (Task 103): an event is
 *   given up only after it has failed for `maxAgeMs`. Before, five attempts
 *   from a one-second backoff dead-lettered everything after about half a
 *   minute of outage,
 * - poison splitting: when the server rejects a whole batch as a validation
 *   error (all-or-nothing), the batch is split so the offending event is
 *   isolated to the DLQ and the healthy events still export.
 *
 * The transport is injectable so the batcher is tested against the mock ingest
 * server with no real network.
 */

import { classifyGenericError } from '../../providers/errors.js';
import type { Transport } from '../../providers/types.js';
import { mapToIngest, type MapperConfig } from './mapper.js';
import {
  DEFAULT_CLAIM_LEASE_MS,
  type OutboxRecord,
  type TokemetryOutbox,
} from './outbox.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';

/** How long Tokemetry may take to answer one request (Task 143), ms. */
export const EXPORT_TIMEOUT_MS = 15_000;

/** Answers that say the events themselves are wrong, or too large. */
const POISON_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

export interface BatcherConfig {
  endpoint: string;
  token: string;
  batchSize?: number;
  /**
   * The largest request body, in bytes (Task 127). The events claimed in
   * one flush are sent in as many requests as it takes. An event that is
   * larger than the limit on its own is sent alone: it cannot be split,
   * and the server's answer decides what happens to it.
   */
  batchMaxBytes?: number;
  /**
   * How long an event is retried before it is dead-lettered, counted from
   * when it was queued (or last redriven).
   */
  maxAgeMs?: number;
  /** Delay before the first retry; doubles per attempt up to the cap. */
  baseBackoffMs?: number;
  /** The longest delay between two attempts. */
  maxBackoffMs?: number;
  /** How long claimed rows are leased to this process. */
  claimLeaseMs?: number;
  mapperConfig?: MapperConfig;
}

export interface BatcherDeps {
  outbox: TokemetryOutbox;
  transport: Transport;
  now?: () => number;
}

/** Outcome of one flush cycle. */
export interface FlushResult {
  claimed: number;
  exported: number;
  retried: number;
  dead: number;
}

/** Defaults; the config schema (integrations.tokemetry) carries the same. */
export const BATCHER_DEFAULTS = {
  batchSize: 100,
  batchMaxBytes: 1_000_000,
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  baseBackoffMs: 1000,
  maxBackoffMs: 5 * 60 * 1000,
  claimLeaseMs: DEFAULT_CLAIM_LEASE_MS,
} as const;
const DEFAULTS = BATCHER_DEFAULTS;

// The v2 ingest envelope around the events. Written out so the size of a
// request is known from the sizes of its events.
const ENVELOPE_OPEN = '{"schema_version":2,"events":[';
const ENVELOPE_CLOSE = ']}';
const ENVELOPE_BYTES = ENVELOPE_OPEN.length + ENVELOPE_CLOSE.length;

export class TokemetryBatcher {
  private readonly outbox: TokemetryOutbox;
  private readonly transport: Transport;
  private readonly now: () => number;
  private readonly cfg: Required<Omit<BatcherConfig, 'mapperConfig'>> & {
    mapperConfig?: MapperConfig;
  };

  constructor(config: BatcherConfig, deps: BatcherDeps) {
    this.outbox = deps.outbox;
    this.transport = deps.transport;
    this.now = deps.now ?? Date.now;
    this.cfg = {
      endpoint: config.endpoint,
      token: config.token,
      batchSize: config.batchSize ?? DEFAULTS.batchSize,
      batchMaxBytes: config.batchMaxBytes ?? DEFAULTS.batchMaxBytes,
      maxAgeMs: config.maxAgeMs ?? DEFAULTS.maxAgeMs,
      claimLeaseMs: config.claimLeaseMs ?? DEFAULTS.claimLeaseMs,
      baseBackoffMs: config.baseBackoffMs ?? DEFAULTS.baseBackoffMs,
      maxBackoffMs: config.maxBackoffMs ?? DEFAULTS.maxBackoffMs,
      mapperConfig: config.mapperConfig,
    };
  }

  private backoffMs(attempts: number): number {
    return Math.min(
      this.cfg.baseBackoffMs * 2 ** attempts,
      this.cfg.maxBackoffMs,
    );
  }

  /** Drain one batch from the outbox. */
  async flushOnce(): Promise<FlushResult> {
    const now = this.now();
    const records = this.outbox.claimBatch(
      this.cfg.batchSize,
      now,
      this.cfg.claimLeaseMs,
    );
    const result: FlushResult = {
      claimed: records.length,
      exported: 0,
      retried: 0,
      dead: 0,
    };
    if (records.length === 0) {
      return result;
    }
    for (const batch of this.bySize(records)) {
      await this.handle(batch, now, result);
    }
    return result;
  }

  /** The event as it is sent, serialized. */
  private wire(record: OutboxRecord): string {
    return JSON.stringify(
      mapToIngest(
        JSON.parse(record.payload) as CanonicalUsageEvent,
        this.cfg.mapperConfig,
      ),
    );
  }

  /**
   * Split claimed records, in order, into batches whose request body
   * stays within `batchMaxBytes` (Task 127).
   */
  private bySize(records: OutboxRecord[]): OutboxRecord[][] {
    const batches: OutboxRecord[][] = [];
    let current: OutboxRecord[] = [];
    let bytes = ENVELOPE_BYTES;
    for (const record of records) {
      // One byte for the comma between two events.
      const size = Buffer.byteLength(this.wire(record), 'utf8') + 1;
      if (current.length > 0 && bytes + size > this.cfg.batchMaxBytes) {
        batches.push(current);
        current = [];
        bytes = ENVELOPE_BYTES;
      }
      current.push(record);
      bytes += size;
    }
    if (current.length > 0) {
      batches.push(current);
    }
    return batches;
  }

  private async post(
    records: OutboxRecord[],
  ): Promise<{ status: number; cause?: unknown }> {
    const events = records.map((r) => this.wire(r));
    try {
      const request = {
        url: this.cfg.endpoint,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.cfg.token}`,
        },
        // v2 ingest envelope: POST /api/v2/ingest/events (AIPP-13.4).
        body: `${ENVELOPE_OPEN}${events.join(',')}${ENVELOPE_CLOSE}`,
      };
      // Bounded (Task 143): the last flush runs while the gateway stops, and
      // a silent server held it for minutes. The events stay in the outbox.
      const res = await this.transport(request, {
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
      return { status: res.status };
    } catch (cause) {
      return { status: 0, cause };
    }
  }

  /**
   * A failed attempt: retry later, or give the event up once it has been
   * failing for longer than `maxAgeMs`.
   */
  private retryOrExpire(
    records: OutboxRecord[],
    now: number,
    error: string,
    result: FlushResult,
  ): void {
    const toDead: number[] = [];
    for (const record of records) {
      const since = record.retry_from ?? record.created_at;
      if (now - since >= this.cfg.maxAgeMs) {
        toDead.push(record.id);
      } else {
        this.outbox.markFailed(
          [record.id],
          now + this.backoffMs(record.attempts),
          error,
        );
        result.retried += 1;
      }
    }
    if (toDead.length > 0) {
      const days = (this.cfg.maxAgeMs / (24 * 60 * 60 * 1000)).toFixed(1);
      this.outbox.markDead(
        toDead,
        `retry age exceeded (${days} d): ${error}`,
        now,
      );
    }
    result.dead += toDead.length;
  }

  private async handle(
    records: OutboxRecord[],
    now: number,
    result: FlushResult,
  ): Promise<void> {
    const { status, cause } = await this.post(records);

    if (status >= 200 && status < 300) {
      this.outbox.markExported(
        records.map((r) => r.id),
        now,
      );
      result.exported += records.length;
      return;
    }

    const category = classifyGenericError({
      status: status || undefined,
      cause,
    });
    const error = `ingest ${status}: ${category}`;

    // Only an answer about the events themselves condemns them (Task 143). A
    // 404 or 405 comes from a proxy or a server being redeployed, and used to
    // write off everything that was waiting.
    if (POISON_STATUSES.has(status)) {
      // Poison: the whole batch was rejected. Isolate the offender.
      if (records.length === 1) {
        this.outbox.markDead([records[0].id], `poison: ${error}`, now);
        result.dead += 1;
        return;
      }
      for (const record of records) {
        await this.handle([record], now, result);
      }
      return;
    }

    // Everything else is retried until the event is too old: an outage, a
    // rate limit, an expired token (fixed by the owner), or an error this
    // code does not know.
    this.retryOrExpire(records, now, error, result);
  }
}
