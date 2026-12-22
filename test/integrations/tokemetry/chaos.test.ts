/**
 * Exporter chaos and privacy suite (epic AIPP-5, subtask 5.6; NFR-REL, NFR-PRIV).
 *
 * Proves the durability guarantee (nothing is lost after outbox commit, even
 * across a simulated forced kill and a flaky network) and that exported ingest
 * payloads carry no request/response content even when the canonical event is
 * poisoned.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { TokemetryOutbox } from '../../../src/integrations/tokemetry/outbox.js';
import { TokemetryBatcher } from '../../../src/integrations/tokemetry/batcher.js';
import {
  MockIngestServer,
  INGEST_ENDPOINT_PATH,
} from './mock-ingest-server.js';
import type {
  Transport,
  TransportRequest,
} from '../../../src/providers/types.js';
import type { CanonicalUsageEvent } from '../../../src/lifecycle/usage-event.js';

const TOKEN = 'chaos-token';

function canonical(
  id: string,
  overrides: Partial<CanonicalUsageEvent> = {},
): CanonicalUsageEvent {
  return {
    schemaVersion: 1,
    eventId: id,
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

function makeBatcher(
  outbox: TokemetryOutbox,
  transport: Transport,
  now: () => number,
  outboxOptions: { claimLeaseMs?: number } = {},
) {
  return new TokemetryBatcher(
    {
      endpoint: `http://mock${INGEST_ENDPOINT_PATH}`,
      token: TOKEN,
      baseBackoffMs: 1000,
      ...outboxOptions,
      mapperConfig: { project: { mode: 'omit' } },
    },
    { outbox, transport, now },
  );
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-chaos-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('durability across a forced kill', () => {
  it('loses nothing committed to the outbox before the crash', async () => {
    const path = join(dir, 'outbox.db');
    // Process A: commit 20 events, then "die" (close without exporting).
    const first = new TokemetryOutbox({ path });
    for (let i = 0; i < 20; i += 1) {
      first.enqueue(canonical(`e${i}`), 0);
    }
    first.close();

    // Process B: reopen the same DB and drain to the ingest server.
    const outbox = new TokemetryOutbox({ path });
    const server = new MockIngestServer({ token: TOKEN });
    const batcher = makeBatcher(outbox, server.transport(), () => 0);
    while ((await batcher.flushOnce()).claimed > 0) {
      /* drain */
    }
    expect(server.events()).toHaveLength(20); // nothing lost
    expect(outbox.counts()).toMatchObject({
      pending: 0,
      exported: 20,
      dead: 0,
    });
    outbox.close();
  });
});

describe('flaky network eventually delivers everything', () => {
  it('recovers from a burst of failures without losing events', async () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const server = new MockIngestServer({ token: TOKEN });
    for (let i = 0; i < 5; i += 1) {
      outbox.enqueue(canonical(`e${i}`), 0);
    }
    server.injectFailures(3, 503); // three transient failures up front

    let time = 0;
    const batcher = makeBatcher(outbox, server.transport(), () => time);
    for (let i = 0; i < 8 && outbox.counts().pending > 0; i += 1) {
      await batcher.flushOnce();
      time += 10 * 60 * 1000; // jump past backoff each round
    }
    expect(server.events()).toHaveLength(5);
    expect(outbox.counts()).toMatchObject({ pending: 0, dead: 0, exported: 5 });
    outbox.close();
  });
});

describe('event conservation with poison', () => {
  it('every event ends exported or dead -- none vanish', async () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const server = new MockIngestServer({ token: TOKEN });
    outbox.enqueue(canonical('ok-1'), 0);
    outbox.enqueue(canonical('poison', { outputTokens: -1 }), 0);
    outbox.enqueue(canonical('ok-2'), 0);

    const batcher = makeBatcher(outbox, server.transport(), () => 0);
    while ((await batcher.flushOnce()).claimed > 0) {
      /* drain */
    }
    const counts = outbox.counts();
    expect(counts.exported + counts.dead).toBe(3); // conservation
    expect(counts.dead).toBe(1);
    outbox.close();
  });
});

describe('privacy: exported payloads are content-free', () => {
  it('never sends content even from a poisoned canonical event', async () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const server = new MockIngestServer({ token: TOKEN });
    const bodies: string[] = [];
    const recording: Transport = async (req: TransportRequest) => {
      bodies.push(req.body ?? '');
      return server.handle(req);
    };

    const poisoned = canonical('e-priv');
    (poisoned as unknown as Record<string, unknown>).promptText =
      'MARKER_PROMPT_secret';
    (poisoned as unknown as Record<string, unknown>).messages = [
      { content: 'MARKER_MESSAGE_secret' },
    ];
    outbox.enqueue(poisoned, 0);

    const batcher = makeBatcher(outbox, recording, () => 0);
    await batcher.flushOnce();

    const sent = bodies.join('');
    expect(sent.length).toBeGreaterThan(0);
    expect(sent).not.toContain('MARKER_PROMPT_secret');
    expect(sent).not.toContain('MARKER_MESSAGE_secret');
    expect(sent).not.toMatch(/promptText|"messages"/);
    outbox.close();
  });
});

describe('an ingest outage of several minutes (Task 103)', () => {
  it('delivers every event exactly once after the ingest is back', async () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const server = new MockIngestServer({ token: TOKEN });
    const posted = new Map<string, number>();
    let down = true;
    let accepted = 0;
    const transport: Transport = async (request: TransportRequest) => {
      if (down) {
        // Alternate the two ways an outage looks: refused, and a 503.
        if (accepted++ % 2 === 0) {
          throw new Error('connect ECONNREFUSED');
        }
        return { status: 503, headers: {}, body: '' };
      }
      const body = JSON.parse(request.body ?? '{}') as {
        events: Array<{ event_id: string }>;
      };
      for (const e of body.events) {
        posted.set(e.event_id, (posted.get(e.event_id) ?? 0) + 1);
      }
      return server.handle(request);
    };
    let time = 0;
    const batcher = makeBatcher(outbox, transport, () => time);
    const SECOND = 1000;
    let queued = 0;
    const tick = async (): Promise<void> => {
      // Traffic continues during the outage: one event per pump tick.
      outbox.enqueue(canonical(`e${queued}`), time);
      queued += 1;
      await batcher.flushOnce();
      time += 5 * SECOND;
    };
    // Ten minutes down. Before Task 103 everything queued in the first
    // minute was dead-lettered here.
    while (time < 10 * 60 * SECOND) {
      await tick();
    }
    expect(outbox.counts()).toMatchObject({
      pending: queued,
      dead: 0,
      exported: 0,
    });
    down = false;
    // Back up: the backlog drains within the backoff cap (5 minutes).
    const stopQueueing = queued;
    while (outbox.counts().pending > 0 && time < 30 * 60 * SECOND) {
      await batcher.flushOnce();
      time += 5 * SECOND;
    }
    expect(outbox.counts()).toMatchObject({
      pending: 0,
      dead: 0,
      exported: stopQueueing,
    });
    expect(server.events()).toHaveLength(stopQueueing);
    expect([...posted.values()].every((n) => n === 1)).toBe(true);
    expect(posted.size).toBe(stopQueueing);
    outbox.close();
  });
});

describe('two gateway processes on one outbox (Task 103)', () => {
  /** A transport that counts what was posted and yields before answering. */
  function countingTransport(server: MockIngestServer) {
    const posted = new Map<string, number>();
    const transport: Transport = async (request: TransportRequest) => {
      const body = JSON.parse(request.body ?? '{}') as {
        events: Array<{ event_id: string }>;
      };
      for (const e of body.events) {
        posted.set(e.event_id, (posted.get(e.event_id) ?? 0) + 1);
      }
      // Let the other process run while this request is in flight.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return server.handle(request);
    };
    return { posted, transport };
  }

  it('sends each event once when both flush at the same time', async () => {
    const path = join(dir, 'shared.db');
    const a = new TokemetryOutbox({ path, owner: 'a' });
    const b = new TokemetryOutbox({ path, owner: 'b' });
    for (let i = 0; i < 40; i += 1) {
      a.enqueue(canonical(`e${i}`), 0);
    }
    const server = new MockIngestServer({ token: TOKEN });
    const { posted, transport } = countingTransport(server);
    const first = makeBatcher(a, transport, () => 0);
    const second = makeBatcher(b, transport, () => 0);
    // Before Task 103 both claimed the same 40 rows and both sent them.
    const [ra, rb] = await Promise.all([first.flushOnce(), second.flushOnce()]);
    expect(ra.claimed + rb.claimed).toBe(40);
    expect(posted.size).toBe(40);
    expect([...posted.values()].every((n) => n === 1)).toBe(true);
    expect(a.counts()).toMatchObject({ pending: 0, exported: 40, dead: 0 });
    a.close();
    b.close();
  });

  it('takes over the rows of a process that died mid-flush once its lease ends', async () => {
    const path = join(dir, 'shared.db');
    const a = new TokemetryOutbox({ path, owner: 'a' });
    const b = new TokemetryOutbox({ path, owner: 'b' });
    a.enqueue(canonical('e0'), 0);
    // Process a claims and then dies: it never marks the row.
    expect(a.claimBatch(10, 0, 60_000)).toHaveLength(1);
    a.close();
    const server = new MockIngestServer({ token: TOKEN });
    let time = 59_999;
    const survivor = makeBatcher(b, server.transport(), () => time);
    expect((await survivor.flushOnce()).claimed).toBe(0);
    time = 60_000;
    expect(await survivor.flushOnce()).toMatchObject({
      claimed: 1,
      exported: 1,
    });
    expect(server.events()).toHaveLength(1);
    b.close();
  });
});
