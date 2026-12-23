/**
 * Unit tests for the Tokemetry durable outbox (epic AIPP-5, subtask 5.1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { TokemetryOutbox } from '../../../src/integrations/tokemetry/outbox.js';
import type { CanonicalUsageEvent } from '../../../src/lifecycle/usage-event.js';

function event(id: string, sequence = 0): CanonicalUsageEvent {
  return {
    schemaVersion: 1,
    eventId: id,
    logicalRequestId: 'l',
    attemptId: 'a',
    eventKind: 'attempt',
    finality: 'final',
    sequence,
    inputTokens: 10,
    outputTokens: 5,
  } as unknown as CanonicalUsageEvent;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-outbox-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('enqueue / claim / export', () => {
  it('commits an event and claims it as pending', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    outbox.enqueue(event('e1'), 1000);
    const batch = outbox.claimBatch(10, 1000);
    expect(batch).toHaveLength(1);
    expect(batch[0].event_id).toBe('e1');
    expect(batch[0].state).toBe('pending');

    outbox.markExported([batch[0].id]);
    expect(outbox.claimBatch(10, 1000)).toHaveLength(0);
    expect(outbox.counts()).toMatchObject({ pending: 0, exported: 1 });
    outbox.close();
  });
});

describe('retry backoff and dead-lettering', () => {
  it('honours next_attempt_at and moves poison rows to the DLQ', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const id = outbox.enqueue(event('e1'), 0);

    outbox.markFailed([id], 5000, 'HTTP 500');
    expect(outbox.claimBatch(10, 1000)).toHaveLength(0); // still backing off
    expect(outbox.claimBatch(10, 5000)).toHaveLength(1); // backoff elapsed

    outbox.markDead([id], 'exhausted retries');
    expect(outbox.claimBatch(10, 10_000)).toHaveLength(0);
    expect(outbox.deadLetters().map((r) => r.event_id)).toEqual(['e1']);
    expect(outbox.counts().dead).toBe(1);
    outbox.close();
  });
});

describe('durability across restart (commit-before-export)', () => {
  it('recovers pending events after the process is killed', () => {
    const path = join(dir, 'outbox.db');
    // First "process": commit an event, then simulate a crash (just close/drop).
    const first = new TokemetryOutbox({ path });
    first.enqueue(event('e-durable'), 1000);
    first.close();

    // Second "process": reopen the same file -- the event must still be pending.
    const second = new TokemetryOutbox({ path });
    const batch = second.claimBatch(10, 2000);
    expect(batch).toHaveLength(1);
    expect(batch[0].event_id).toBe('e-durable');
    second.close();
  });
});

describe('retention (Task 103)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const fresh = () =>
    new TokemetryOutbox({ database: new Database(':memory:') });
  const request = (id: string, logical: string): CanonicalUsageEvent =>
    ({ ...event(id), logicalRequestId: logical }) as CanonicalUsageEvent;

  it('purges exported rows by the time they were exported', () => {
    const outbox = fresh();
    const old = outbox.enqueue(event('old'), 0);
    const late = outbox.enqueue(event('late'), 0);
    outbox.markExported([old], 1000);
    // Queued long ago, exported just now: not yet due.
    outbox.markExported([late], 5000);
    expect(outbox.purgeExported(2000)).toBe(1);
    expect(outbox.purgeExported(2000)).toBe(0);
  });

  it('keeps counting purged rows as exported', () => {
    const outbox = fresh();
    outbox.markExported(
      [outbox.enqueue(event('a'), 0), outbox.enqueue(event('b'), 0)],
      1000,
    );
    outbox.purgeExported(2000);
    outbox.markExported([outbox.enqueue(event('c'), 3000)], 3000);
    expect(outbox.counts()).toEqual({
      pending: 0,
      exported: 3,
      dead: 0,
      expired: 0,
      refused: 0,
    });
  });

  it('remembers the requests of purged rows for the backfill', () => {
    // Without this, a backfill after the purge would send a request that
    // was exported live a second time, under a different event id.
    const outbox = fresh();
    outbox.markExported(
      [
        outbox.enqueue(request('e1', 'req-1'), 0),
        outbox.enqueue(request('e1b', 'req-1'), 0),
        outbox.enqueue(request('e2', 'req-2'), 0),
      ],
      1000,
    );
    outbox.enqueue(request('e3', 'req-3'), 0);
    expect(outbox.purgeExported(2000)).toBe(3);
    expect([...outbox.queuedLogicalIds()].sort()).toEqual([
      'req-1',
      'req-2',
      'req-3',
    ]);
  });

  it('never purges a pending row, however old', () => {
    const outbox = fresh();
    outbox.enqueue(event('waiting'), 0);
    expect(
      outbox.applyRetention({ exportedMs: 1, deadMs: 1 }, 1000 * DAY),
    ).toEqual({ purged: 0, expired: 0 });
    expect(outbox.counts().pending).toBe(1);
  });

  it('ages out dead rows after their own, longer time and counts them', () => {
    const outbox = fresh();
    const dead = outbox.enqueue(request('dead', 'req-dead'), 0);
    const done = outbox.enqueue(event('done'), 0);
    outbox.markDead([dead], 'poison: ingest 400', 0);
    outbox.markExported([done], 0);
    const policy = { exportedMs: 7 * DAY, deadMs: 90 * DAY };
    expect(outbox.applyRetention(policy, 8 * DAY)).toEqual({
      purged: 1,
      expired: 0,
    });
    expect(outbox.applyRetention(policy, 91 * DAY)).toEqual({
      purged: 0,
      expired: 1,
    });
    expect(outbox.counts()).toEqual({
      pending: 0,
      exported: 1,
      dead: 0,
      expired: 1,
      refused: 0,
    });
    // Never delivered: a backfill may still rebuild it from the history.
    expect(outbox.queuedLogicalIds().has('req-dead')).toBe(false);
  });

  it('keeps a kind forever when its age is 0', () => {
    const outbox = fresh();
    outbox.markExported([outbox.enqueue(event('done'), 0)], 0);
    outbox.markDead([outbox.enqueue(event('dead'), 0)], 'x', 0);
    expect(
      outbox.applyRetention({ exportedMs: 0, deadMs: 0 }, 1000 * DAY),
    ).toEqual({ purged: 0, expired: 0 });
    expect(outbox.counts()).toMatchObject({ exported: 1, dead: 1 });
  });
});

describe('claim lease (Task 103)', () => {
  it('does not hand out a claimed row again until the lease ends', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    outbox.enqueue(event('e1'), 0);
    outbox.enqueue(event('e2'), 0);
    const first = outbox.claimBatch(1, 1000, 500);
    expect(first.map((r) => r.event_id)).toEqual(['e1']);
    expect(first[0].claimed_until).toBe(1500);
    // The next claim skips the leased row and takes the one behind it.
    expect(outbox.claimBatch(10, 1000, 500).map((r) => r.event_id)).toEqual([
      'e2',
    ]);
    expect(outbox.claimBatch(10, 1499, 500)).toHaveLength(0);
    expect(outbox.claimBatch(10, 1500, 500)).toHaveLength(2);
  });

  it('a failed attempt ends the lease, the backoff decides the next claim', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const id = outbox.enqueue(event('e1'), 0);
    outbox.claimBatch(1, 0, 60_000);
    outbox.markFailed([id], 100, 'HTTP 503');
    expect(outbox.claimBatch(1, 100, 60_000)).toHaveLength(1);
  });

  it('names the claiming process', () => {
    const outbox = new TokemetryOutbox({
      database: new Database(':memory:'),
      owner: 'gateway-1',
    });
    outbox.enqueue(event('e1'), 0);
    expect(outbox.claimBatch(1, 0)[0].claimed_by).toBe('gateway-1');
  });
});

describe('redrive (Task 103)', () => {
  it('puts dead rows back in the queue and leaves the rest alone', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const dead = outbox.enqueue(event('dead'), 0);
    const done = outbox.enqueue(event('done'), 0);
    outbox.enqueue(event('waiting'), 0);
    outbox.markFailed([dead], 10, 'HTTP 500');
    outbox.markDead([dead], 'retry age exceeded (7.0 d): ingest 503', 20);
    outbox.markExported([done], 20);
    expect(outbox.deadSummary()).toEqual([
      { error: 'retry age exceeded (7.0 d): ingest 503', count: 1 },
    ]);
    expect(outbox.redrive(5000)).toBe(1);
    expect(outbox.counts()).toMatchObject({ pending: 2, exported: 1, dead: 0 });
    const revived = outbox
      .claimBatch(10, 5000)
      .find((r) => r.event_id === 'dead');
    expect(revived).toMatchObject({
      attempts: 0,
      next_attempt_at: 0,
      retry_from: 5000,
      dead_at: null,
    });
    expect(outbox.redrive(6000)).toBe(0);
    expect(outbox.deadSummary()).toEqual([]);
  });

  it('groups the dead by error, most frequent first', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const ids = ['a', 'b', 'c'].map((id) => outbox.enqueue(event(id), 0));
    outbox.markDead(ids.slice(0, 2), 'retry age exceeded', 0);
    outbox.markDead(ids.slice(2), 'poison: ingest 400', 0);
    expect(outbox.deadSummary()).toEqual([
      { error: 'retry age exceeded', count: 2 },
      { error: 'poison: ingest 400', count: 1 },
    ]);
  });
});

describe('an outbox file from before Task 103', () => {
  it('gets the new columns and keeps its rows', () => {
    const path = join(dir, 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE outbox_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        finality TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_error TEXT
      );
      INSERT INTO outbox_events (event_id, finality, sequence, payload, state, created_at, last_error)
      VALUES ('waiting', 'final', 0, '{"logicalRequestId":"r1"}', 'pending', 5, NULL),
             ('sent', 'final', 0, '{"logicalRequestId":"r2"}', 'exported', 5, NULL),
             ('lost', 'final', 0, '{"logicalRequestId":"r3"}', 'dead', 5, 'max attempts exceeded: ingest 503');
    `);
    old.close();

    const outbox = new TokemetryOutbox({ path });
    expect(outbox.counts()).toEqual({
      pending: 1,
      exported: 1,
      dead: 1,
      expired: 0,
      refused: 0,
    });
    // Rows without the new timestamps fall back on when they were queued.
    expect(outbox.claimBatch(10, 100).map((r) => r.event_id)).toEqual([
      'waiting',
    ]);
    expect(outbox.redrive(200)).toBe(1);
    expect(outbox.purgeExported(6)).toBe(1);
    expect(outbox.queuedLogicalIds().has('r2')).toBe(true);
    outbox.close();
    // Opening it again changes nothing.
    const again = new TokemetryOutbox({ path });
    expect(again.counts()).toMatchObject({ pending: 2, exported: 1, dead: 0 });
    again.close();
  });
});
