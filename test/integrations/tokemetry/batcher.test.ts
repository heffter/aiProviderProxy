/**
 * Unit tests for the Tokemetry exporter batcher (epic AIPP-5, subtask 5.3).
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { TokemetryOutbox } from '../../../src/integrations/tokemetry/outbox.js';
import { TokemetryBatcher } from '../../../src/integrations/tokemetry/batcher.js';
import {
  MockIngestServer,
  INGEST_ENDPOINT_PATH,
} from './mock-ingest-server.js';
import type { CanonicalUsageEvent } from '../../../src/lifecycle/usage-event.js';

const TOKEN = 'export-token';

function canonical(
  id: string,
  overrides: Partial<CanonicalUsageEvent> = {},
): CanonicalUsageEvent {
  return {
    schemaVersion: 1,
    eventId: id,
    logicalRequestId: 'l',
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

const HOUR = 60 * 60 * 1000;

function harness() {
  const db = new Database(':memory:');
  const outbox = new TokemetryOutbox({ database: db });
  /** The first row as stored, for what the outbox API does not expose. */
  const row = () =>
    db.prepare('SELECT * FROM outbox_events ORDER BY id LIMIT 1').get() as {
      attempts: number;
      next_attempt_at: number;
    };
  const server = new MockIngestServer({ token: TOKEN });
  let time = 0;
  const batcher = new TokemetryBatcher(
    {
      endpoint: `http://mock${INGEST_ENDPOINT_PATH}`,
      token: TOKEN,
      maxAgeMs: HOUR,
      baseBackoffMs: 1000,
      maxBackoffMs: 60_000,
      mapperConfig: { project: { mode: 'omit' } },
    },
    { outbox, transport: server.transport(), now: () => time },
  );
  return {
    outbox,
    server,
    batcher,
    row,
    setTime: (t: number) => {
      time = t;
    },
  };
}

describe('happy path', () => {
  it('exports a batch and marks it exported', async () => {
    const { outbox, server, batcher } = harness();
    outbox.enqueue(canonical('e1'), 0);
    outbox.enqueue(canonical('e2'), 0);
    const result = await batcher.flushOnce();
    expect(result).toMatchObject({ claimed: 2, exported: 2, dead: 0 });
    expect(
      server
        .events()
        .map((e) => e.event_id)
        .sort(),
    ).toEqual(['e1', 'e2']);
    expect(outbox.counts()).toMatchObject({ pending: 0, exported: 2 });
  });
});

describe('retry with backoff', () => {
  it('retries a retryable failure after the backoff elapses', async () => {
    const { outbox, server, batcher, setTime } = harness();
    outbox.enqueue(canonical('e1'), 0);
    server.injectFailures(1, 503);

    const first = await batcher.flushOnce();
    expect(first).toMatchObject({ exported: 0, retried: 1 });
    expect(outbox.counts().pending).toBe(1);

    // Before backoff elapses: nothing is claimed.
    setTime(500);
    expect((await batcher.flushOnce()).claimed).toBe(0);

    // After backoff: exported.
    setTime(1000);
    expect((await batcher.flushOnce()).exported).toBe(1);
    expect(server.events()).toHaveLength(1);
  });
});

describe('poison splitting', () => {
  it('isolates a poison event to the DLQ and exports the healthy ones', async () => {
    const { outbox, server, batcher } = harness();
    outbox.enqueue(canonical('good-1'), 0);
    outbox.enqueue(canonical('poison', { outputTokens: -5 }), 0); // rejected by the server
    outbox.enqueue(canonical('good-2'), 0);

    const result = await batcher.flushOnce();
    expect(result.exported).toBe(2);
    expect(result.dead).toBe(1);
    expect(
      server
        .events()
        .map((e) => e.event_id)
        .sort(),
    ).toEqual(['good-1', 'good-2']);
    expect(outbox.deadLetters().map((r) => r.event_id)).toEqual(['poison']);
  });
});

describe('dead-lettering by age (Task 103)', () => {
  it('keeps retrying, however many attempts, while the event is young', async () => {
    // Before Task 103 the fifth failure dead-lettered the event: about half
    // a minute of outage.
    const { outbox, server, batcher, setTime, row } = harness();
    outbox.enqueue(canonical('e1'), 0);
    server.injectFailures(1000, 500);
    for (let t = 0; t < HOUR; t += 61_000) {
      setTime(t);
      await batcher.flushOnce();
    }
    expect(outbox.counts()).toMatchObject({ pending: 1, dead: 0 });
    expect(row().attempts).toBeGreaterThan(40);
  });

  it('gives the event up once it has failed for the whole retry age', async () => {
    const { outbox, server, batcher, setTime } = harness();
    outbox.enqueue(canonical('e1'), 0);
    server.injectFailures(1000, 500);
    setTime(HOUR - 1);
    expect(await batcher.flushOnce()).toMatchObject({ retried: 1, dead: 0 });
    setTime(HOUR + 60_000);
    expect(await batcher.flushOnce()).toMatchObject({ retried: 0, dead: 1 });
    const dead = outbox.deadLetters();
    expect(dead.map((r) => r.event_id)).toEqual(['e1']);
    expect(dead[0].last_error).toContain('retry age exceeded');
    expect(dead[0].dead_at).toBe(HOUR + 60_000);
  });

  it('delivers an old event that succeeds: age alone kills nothing', async () => {
    const { outbox, server, batcher, setTime } = harness();
    outbox.enqueue(canonical('e1'), 0);
    setTime(100 * HOUR);
    expect(await batcher.flushOnce()).toMatchObject({ exported: 1, dead: 0 });
    expect(server.events()).toHaveLength(1);
  });

  it.each([
    [404, 'pending'],
    [405, 'pending'],
    [410, 'pending'],
    [400, 'dead'],
    [422, 'dead'],
    [413, 'dead'],
  ])('answered %i, an event is %s (Task 143)', async (status, expected) => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    outbox.enqueue(canonical('e1'));
    let bounded = false;
    const batcher = new TokemetryBatcher(
      { endpoint: 'http://mock/ingest', token: TOKEN },
      {
        outbox,
        now: () => 0,
        transport: async (_request, options) => {
          bounded = options?.signal !== undefined;
          return { status, headers: {}, body: '' };
        },
      },
    );
    const result = await batcher.flushOnce();
    expect(result.dead).toBe(expected === 'dead' ? 1 : 0);
    expect(result.retried).toBe(expected === 'dead' ? 0 : 1);
    expect(bounded).toBe(true);
  });

  it('retries an auth failure like an outage', async () => {
    const { outbox, server, batcher } = harness();
    outbox.enqueue(canonical('e1'), 0);
    server.injectFailures(1, 401);
    expect(await batcher.flushOnce()).toMatchObject({ retried: 1, dead: 0 });
  });

  it('gives a redriven event the full retry age again', async () => {
    const { outbox, server, batcher, setTime } = harness();
    outbox.enqueue(canonical('e1'), 0);
    server.injectFailures(1000, 500);
    setTime(2 * HOUR);
    await batcher.flushOnce();
    expect(outbox.counts().dead).toBe(1);
    expect(outbox.redrive(2 * HOUR)).toBe(1);
    setTime(2 * HOUR + 1000);
    // Still failing, but young again: retried, not killed at once.
    expect(await batcher.flushOnce()).toMatchObject({ retried: 1, dead: 0 });
  });
});

describe('backoff (Task 103)', () => {
  it('doubles from the base and stops at the cap', async () => {
    const { outbox, server, batcher, setTime, row } = harness();
    outbox.enqueue(canonical('e1'), 0);
    server.injectFailures(1000, 500);
    const delays: number[] = [];
    let t = 0;
    for (let i = 0; i < 9; i += 1) {
      setTime(t);
      await batcher.flushOnce();
      delays.push(row().next_attempt_at - t);
      t = row().next_attempt_at;
    }
    expect(delays).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ]);
  });
});
