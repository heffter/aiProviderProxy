/** Tokemetry batch and outbox size limits (Task 127). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  OutboxFullError,
  TokemetryOutbox,
} from '../../../src/integrations/tokemetry/outbox.js';
import {
  BATCHER_DEFAULTS,
  TokemetryBatcher,
} from '../../../src/integrations/tokemetry/batcher.js';
import {
  exporterHealth,
  formatExporterHealth,
} from '../../../src/integrations/tokemetry/health.js';
import { defaultConfig } from '../../../src/config/index.js';
import { createGatewayRuntime } from '../../../src/runtime/index.js';
import { runCli } from '../../../src/cli/cli.js';
import type { CanonicalUsageEvent } from '../../../src/lifecycle/usage-event.js';
import type {
  Transport,
  TransportRequest,
} from '../../../src/providers/types.js';

function canonical(
  id: string,
  overrides: Partial<CanonicalUsageEvent> = {},
): CanonicalUsageEvent {
  return {
    schemaVersion: 1,
    eventId: id,
    logicalRequestId: `req-${id}`,
    attemptId: 'a',
    eventKind: 'attempt',
    finality: 'final',
    sequence: 0,
    timestampStarted: '2026-01-01T00:00:00.000Z',
    provider: 'anthropic',
    nativeModel: 'claude-sonnet-4-20250514',
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteShortTokens: 0,
    cacheWriteLongTokens: 0,
    ...overrides,
  } as CanonicalUsageEvent;
}

const bytes = (text: string | undefined) =>
  Buffer.byteLength(text ?? '', 'utf8');
const ENVELOPE = bytes('{"schema_version":2,"events":[]}');

function batching(
  batchMaxBytes: number | undefined,
  status: (call: number) => number = () => 200,
) {
  const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
  const sent: TransportRequest[] = [];
  const transport: Transport = async (request) => {
    sent.push(request);
    return { status: status(sent.length), headers: {}, body: '{}' };
  };
  const batcher = new TokemetryBatcher(
    {
      endpoint: 'http://ingest.test/api/v2/ingest/events',
      token: 't',
      ...(batchMaxBytes !== undefined ? { batchMaxBytes } : {}),
      mapperConfig: { project: { mode: 'omit' } },
    },
    { outbox, transport, now: () => 1000 },
  );
  const ids = () =>
    sent.map((r) =>
      (
        JSON.parse(r.body ?? '{}') as { events: Array<{ event_id: string }> }
      ).events.map((e) => e.event_id),
    );
  return { outbox, batcher, sent, ids };
}

/** Bytes one event of these tests takes in a request, with its comma. */
async function eventBytes(): Promise<number> {
  const probe = batching(undefined);
  probe.outbox.enqueue(canonical('e1'), 0);
  await probe.batcher.flushOnce();
  return bytes(probe.sent[0].body) - ENVELOPE + 1;
}

describe('batchMaxBytes', () => {
  it('sends the claimed events in as many requests as the limit needs', async () => {
    const one = await eventBytes();
    // Room for exactly two events.
    const limit = ENVELOPE + 2 * one;
    const { outbox, batcher, sent, ids } = batching(limit);
    for (const id of ['e1', 'e2', 'e3', 'e4', 'e5']) {
      outbox.enqueue(canonical(id), 0);
    }
    const result = await batcher.flushOnce();
    expect(ids()).toEqual([['e1', 'e2'], ['e3', 'e4'], ['e5']]);
    expect(result).toEqual({ claimed: 5, exported: 5, retried: 0, dead: 0 });
    for (const request of sent) {
      expect(bytes(request.body)).toBeLessThanOrEqual(limit);
      expect(
        (JSON.parse(request.body ?? '{}') as { schema_version: number })
          .schema_version,
      ).toBe(2);
    }
    expect(outbox.counts().pending).toBe(0);
  });

  it('one byte less and only one event fits', async () => {
    const one = await eventBytes();
    const { outbox, batcher, ids } = batching(ENVELOPE + 2 * one - 1);
    for (const id of ['e1', 'e2', 'e3']) {
      outbox.enqueue(canonical(id), 0);
    }
    await batcher.flushOnce();
    expect(ids()).toEqual([['e1'], ['e2'], ['e3']]);
  });

  it('sends an event that is over the limit on its own, alone', async () => {
    const { outbox, batcher, ids } = batching(10);
    outbox.enqueue(canonical('e1'), 0);
    outbox.enqueue(canonical('e2'), 0);
    const result = await batcher.flushOnce();
    expect(ids()).toEqual([['e1'], ['e2']]);
    expect(result.exported).toBe(2);
  });

  it('counts bytes, not characters', async () => {
    const wide = { nativeModel: 'é'.repeat(200) };
    const probe = batching(undefined);
    probe.outbox.enqueue(canonical('e1', wide), 0);
    probe.outbox.enqueue(canonical('e2', wide), 0);
    await probe.batcher.flushOnce();
    const body = probe.sent[0].body ?? '';
    // Both fit when characters are counted; they do not in bytes.
    const limit = body.length + 100;
    expect(bytes(body)).toBeGreaterThan(limit);

    const { outbox, batcher, sent } = batching(limit);
    outbox.enqueue(canonical('e1', wide), 0);
    outbox.enqueue(canonical('e2', wide), 0);
    await batcher.flushOnce();
    expect(sent).toHaveLength(2);
    expect(bytes(sent[0].body)).toBeLessThanOrEqual(limit);
  });

  it('a failed request holds back only its own events', async () => {
    const one = await eventBytes();
    const { outbox, batcher, sent } = batching(ENVELOPE + 2 * one, (call) =>
      call === 2 ? 503 : 200,
    );
    for (const id of ['e1', 'e2', 'e3', 'e4', 'e5']) {
      outbox.enqueue(canonical(id), 0);
    }
    const result = await batcher.flushOnce();
    expect(sent).toHaveLength(3);
    expect(result).toEqual({ claimed: 5, exported: 3, retried: 2, dead: 0 });
    expect(outbox.counts()).toMatchObject({ pending: 2, exported: 3 });
  });

  it('defaults to the configured default', () => {
    expect(BATCHER_DEFAULTS.batchMaxBytes).toBe(
      defaultConfig().integrations.tokemetry.batchMaxBytes,
    );
    expect(BATCHER_DEFAULTS.batchMaxBytes).toBe(1_000_000);
  });
});

let dir: string;
let savedHome: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-outbox-limit-'));
  savedHome = process.env.AIPP_HOME;
  process.env.AIPP_HOME = dir;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.AIPP_HOME;
  else process.env.AIPP_HOME = savedHome;
  delete process.env.AIPP_TEST_TOKEMETRY_TOKEN;
  rmSync(dir, { recursive: true, force: true });
});

// A whole number of 4 kB pages, so that use can equal the limit exactly.
const LIMIT = 49 * 4096;
const big = (id: string) =>
  canonical(id, {
    nativeModel: 'm'.repeat(2000),
  } as Partial<CanonicalUsageEvent>);

/** Enqueue until the outbox refuses; returns how many it took. */
function fill(outbox: TokemetryOutbox, prefix: string): number {
  for (let i = 0; i < 1000; i++) {
    const before = outbox.usedBytes();
    try {
      outbox.enqueue(big(`${prefix}${i}`), 0);
    } catch (err) {
      expect(err).toBeInstanceOf(OutboxFullError);
      // Refused exactly from the limit on, and never below it.
      expect(before).toBeGreaterThanOrEqual(LIMIT);
      return i;
    }
    expect(before).toBeLessThan(LIMIT);
  }
  throw new Error('the outbox never filled');
}

function limited(name = 'outbox.db') {
  const full: number[] = [];
  const outbox = new TokemetryOutbox({
    path: join(dir, name),
    maxBytes: LIMIT,
    onFull: (used) => full.push(used),
  });
  return { outbox, full };
}

describe('queueMaxBytes', () => {
  it('refuses a new event at the limit, counts it, and says so once', () => {
    const { outbox, full } = limited();
    const stored = fill(outbox, 'a');
    try {
      // A 2 kB event takes about 5 kB of pages (overflow page, indexes).
      expect(stored).toBeGreaterThan(30);
      expect(stored).toBeLessThan(110);
      expect(outbox.usedBytes()).toBeGreaterThanOrEqual(LIMIT);
      expect(outbox.usedBytes()).toBeLessThan(LIMIT + 3 * 4096);
      expect(outbox.counts()).toEqual({
        pending: stored,
        exported: 0,
        dead: 0,
        expired: 0,
        refused: 1,
      });
      expect(full).toEqual([outbox.usedBytes()]);

      expect(() => outbox.enqueue(big('again'), 0)).toThrow(
        new RegExp(
          `tokemetry outbox is full: \\d+ bytes in use, limit ${LIMIT}$`,
        ),
      );
      expect(outbox.counts().refused).toBe(2);
      expect(outbox.counts().pending).toBe(stored);
      expect(full).toHaveLength(1);
    } finally {
      outbox.close();
    }
  });

  it('removes exported rows first, and remembers their requests', () => {
    const { outbox, full } = limited();
    const stored = fill(outbox, 'a');
    try {
      const claimed = outbox.claimBatch(1000, 1, 60_000);
      // Exported a moment ago: far inside any retention time.
      outbox.markExported(
        claimed.map((r) => r.id),
        5,
      );
      const before = outbox.usedBytes();
      outbox.enqueue(big('new'), 5);
      expect(outbox.usedBytes()).toBeLessThan(before);
      expect(outbox.counts()).toEqual({
        pending: 1,
        exported: stored,
        dead: 0,
        expired: 0,
        refused: 1,
      });
      // A backfill still knows these requests were delivered.
      expect(outbox.queuedLogicalIds().has('req-a0')).toBe(true);
      expect(outbox.queuedLogicalIds().size).toBe(stored + 1);
      expect(full).toHaveLength(1);
    } finally {
      outbox.close();
    }
  });

  it('never removes pending or dead rows to make room', () => {
    const { outbox } = limited();
    const stored = fill(outbox, 'a');
    try {
      const claimed = outbox.claimBatch(10, 1, 60_000);
      outbox.markDead(
        claimed.map((r) => r.id),
        'poison',
        1,
      );
      expect(() => outbox.enqueue(big('new'), 2)).toThrow(OutboxFullError);
      expect(outbox.counts()).toMatchObject({
        pending: stored - 10,
        dead: 10,
        refused: 2,
      });
    } finally {
      outbox.close();
    }
  });

  it('accepts events again when there is room, and reports the next time it fills', () => {
    const { outbox, full } = limited();
    fill(outbox, 'a');
    try {
      outbox.markExported(
        outbox.claimBatch(1000, 1, 60_000).map((r) => r.id),
        1,
      );
      outbox.enqueue(big('b-first'), 2);
      expect(full).toHaveLength(1);
      fill(outbox, 'b');
      expect(full).toHaveLength(2);
    } finally {
      outbox.close();
    }
  });

  it('is unlimited when no limit is given', () => {
    const outbox = new TokemetryOutbox({ path: join(dir, 'free.db') });
    try {
      for (let i = 0; i < 150; i++) {
        outbox.enqueue(big(`f${i}`), 0);
      }
      expect(outbox.usedBytes()).toBeGreaterThan(LIMIT);
      expect(outbox.counts()).toMatchObject({ pending: 150, refused: 0 });
    } finally {
      outbox.close();
    }
  });

  it('shows refused events in the exporter report', () => {
    const { outbox } = limited();
    fill(outbox, 'a');
    try {
      const health = exporterHealth(outbox, { now: 10 });
      expect(health.refused).toBe(1);
      expect(formatExporterHealth(health)).toContain(
        '  refused:  1 (the outbox was full; aipp tokemetry backfill ' +
          'queues them again from the request history)',
      );
    } finally {
      outbox.close();
    }
    const empty = new TokemetryOutbox({ database: new Database(':memory:') });
    expect(formatExporterHealth(exporterHealth(empty))).not.toContain(
      'refused',
    );
  });
});

describe('the limits in the runtime and the CLI', () => {
  function config(change: (tk: ReturnType<typeof tokemetry>) => void) {
    const cfg = defaultConfig();
    cfg.server.port = 0;
    cfg.proxy.port = 0;
    const tk = cfg.integrations.tokemetry;
    tk.enabled = true;
    tk.baseUrl = 'http://ingest.test';
    tk.credential = { type: 'env', name: 'AIPP_TEST_TOKEMETRY_TOKEN' };
    tk.queuePath = join(dir, 'runtime-outbox.db');
    change(tk);
    return cfg;
  }
  const tokemetry = () => defaultConfig().integrations.tokemetry;

  it('the gateway splits its export by integrations.tokemetry.batchMaxBytes', async () => {
    process.env.AIPP_TEST_TOKEMETRY_TOKEN = 'secret-token';
    const one = await eventBytes();
    const posts: TransportRequest[] = [];
    const runtime = createGatewayRuntime(
      config((tk) => {
        // Room for one event of the size the runtime sends, not for two.
        tk.batchMaxBytes = ENVELOPE + one + 200;
      }),
      {
        home: dir,
        transport: (async (request) => {
          if (request.method === 'POST') posts.push(request);
          return { status: 200, headers: {}, body: '{}' };
        }) as Transport,
        flushIntervalMs: 60_000,
        startProxy: false,
        warn: () => undefined,
      },
    );
    runtime.outbox!.enqueue(canonical('e1'), 0);
    runtime.outbox!.enqueue(canonical('e2'), 0);
    await runtime.stop();
    expect(posts).toHaveLength(2);
  });

  it('the gateway bounds its outbox by integrations.tokemetry.queueMaxBytes and warns', async () => {
    process.env.AIPP_TEST_TOKEMETRY_TOKEN = 'secret-token';
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(
      config((tk) => {
        tk.queueMaxBytes = LIMIT;
      }),
      {
        home: dir,
        transport: (async () => ({
          status: 503,
          headers: {},
          body: '{}',
        })) as Transport,
        flushIntervalMs: 60_000,
        startProxy: false,
        warn: (m) => warnings.push(m),
      },
    );
    try {
      const stored = fill(runtime.outbox!, 'a');
      expect(stored).toBeLessThan(110);
      expect(() => runtime.outbox!.enqueue(big('x'), 0)).toThrow(
        OutboxFullError,
      );
      const said = warnings.filter((w) => w.includes('the outbox is full'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`limit ${LIMIT}`);
      expect(said[0]).toContain('integrations.tokemetry.queueMaxBytes');
    } finally {
      await runtime.stop();
    }
  });

  const line = (id: string) =>
    JSON.stringify({
      schemaVersion: 2,
      id,
      timestamp: '2026-12-15T10:00:00.000Z',
      provider: 'xai',
      requestedModel: 'grok-4.3',
      routedModel: 'grok-4.3',
      nativeModel: 'grok-4.3',
      outcome: 'success',
      success: true,
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 0,
      credentialClass: 'configured',
      latencyMs: 100,
    });
  async function cli(file: string, ...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['tokemetry', ...args], {
      io: { out: (l) => out.push(l), err: (l) => err.push(l) },
      configFile: file,
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }

  it('aipp tokemetry reads the outbox at queuePath', async () => {
    const queuePath = join(dir, 'elsewhere.db');
    const seeded = new TokemetryOutbox({ path: queuePath });
    seeded.enqueue(canonical('e1'), 0);
    seeded.close();
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({ integrations: { tokemetry: { queuePath } } }),
    );
    const status = await cli(file, 'status');
    expect(status.code).toBe(0);
    expect(status.out).toContain('pending:  1');

    // An unreadable configuration still gives a report, from the default file.
    writeFileSync(file, '{ not json');
    const fallback = await cli(file, 'status');
    expect(fallback.code).toBe(0);
    expect(fallback.out).toContain('pending:  0');
  });

  it('aipp tokemetry backfill stops at the limit and says what was queued', async () => {
    const queuePath = join(dir, 'small.db');
    const seeded = new TokemetryOutbox({ path: queuePath, maxBytes: LIMIT });
    const stored = fill(seeded, 'a');
    seeded.close();
    const history = join(dir, 'history.jsonl');
    writeFileSync(history, [line('h1'), line('h2')].join('\n'));
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        integrations: { tokemetry: { queuePath, queueMaxBytes: LIMIT } },
      }),
    );
    const full = await cli(file, 'backfill', '--history', history, '--apply');
    expect(full.code).toBe(1);
    expect(full.err).toContain('the outbox is full: queued 0 of 2.');
    expect(full.err).toContain('integrations.tokemetry.queueMaxBytes');
    expect(full.out).not.toContain('queued 2');

    // With room, the same call queues both.
    writeFileSync(
      file,
      JSON.stringify({
        integrations: {
          tokemetry: { queuePath, queueMaxBytes: LIMIT * 10 },
        },
      }),
    );
    const ok = await cli(file, 'backfill', '--history', history, '--apply');
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('queued 2');
    const check = new TokemetryOutbox({ path: queuePath });
    expect(check.counts().pending).toBe(stored + 2);
    check.close();
  });
});
