/**
 * Task 113: the buffered asynchronous log writers and the retention shared
 * by the JSON-lines logs.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlLog, LatestFile } from '../../src/ops/logfile/jsonl-log.js';
import { pruneHistory } from '../../src/ops/content-log/retention.js';
import { EventSinkRegistry } from '../../src/lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-jsonl-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const lines = (file: string): unknown[] =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as unknown);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('JsonlLog', () => {
  it('holds lines in memory and writes them together, in order', async () => {
    const file = join(dir, 'sub', 'deeper', 'log.jsonl');
    const log = new JsonlLog({ file, flushIntervalMs: 60_000 });
    for (let i = 0; i < 5; i++) {
      log.append({ i });
    }
    // Appending did no file work: not even the directory exists.
    expect(existsSync(join(dir, 'sub'))).toBe(false);
    expect(log.pending).toBe(5);
    await log.flush();
    expect(log.pending).toBe(0);
    expect(lines(file)).toEqual([0, 1, 2, 3, 4].map((i) => ({ i })));
    log.append({ i: 5 });
    log.appendLine('{"i":6}');
    await log.flush();
    expect(lines(file)).toHaveLength(7);
    expect(lines(file)[6]).toEqual({ i: 6 });
  });

  it('prunes beside a running and a queued write without locking up (Task 141)', async () => {
    const file = join(dir, 'log.jsonl');
    const log = new JsonlLog({ file, flushIntervalMs: 60_000 });
    log.append({ i: 0 });
    const running = log.flush();
    log.append({ i: 1 });
    const queued = log.flush();
    const pruned = log.prune({ retentionDays: 1, maxBytes: 1_000_000 });
    log.append({ i: 2 });
    const ended = await Promise.race([
      Promise.all([running, queued, pruned]).then(() => 'ended'),
      sleep(2_000).then(() => 'locked'),
    ]);
    expect(ended).toBe('ended');
    await log.flush();
    expect(lines(file)).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }]);
  });

  it('goes on writing after a prune that failed (Task 141)', async () => {
    const file = join(dir, 'as-directory');
    mkdirSync(file);
    const log = new JsonlLog({ file, flushIntervalMs: 60_000 });
    await expect(
      log.prune({ retentionDays: 1, maxBytes: 1 }),
    ).rejects.toThrow();
    rmSync(file, { recursive: true });
    log.append({ i: 1 });
    await log.flush();
    expect(lines(file)).toEqual([{ i: 1 }]);
  });

  it('writes by itself after the flush interval', async () => {
    const file = join(dir, 'log.jsonl');
    const log = new JsonlLog({ file, flushIntervalMs: 5 });
    log.append({ a: 1 });
    for (let i = 0; i < 100 && !existsSync(file); i++) {
      await sleep(5);
    }
    // The timer's write may still be running; flush waits for it.
    await log.flush();
    expect(lines(file)).toEqual([{ a: 1 }]);
  });

  it('appends to a file that already has lines', async () => {
    const file = join(dir, 'log.jsonl');
    writeFileSync(file, '{"old":true}\n');
    const log = new JsonlLog({ file });
    log.append({ new: true });
    await log.flush();
    expect(lines(file)).toEqual([{ old: true }, { new: true }]);
  });

  it('keeps the lines when the file cannot be written and writes them later', async () => {
    // A directory where the file should be: every write fails.
    const file = join(dir, 'log.jsonl');
    mkdirSync(file);
    const errors: string[] = [];
    const log = new JsonlLog({
      file,
      flushIntervalMs: 60_000,
      onError: (m) => errors.push(m),
    });
    log.append({ n: 1 });
    await expect(log.flush()).resolves.toBeUndefined();
    log.append({ n: 2 });
    await log.flush();
    expect(log.pending).toBe(2);
    // Said once, not per attempt.
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('cannot write the log');
    // The obstacle goes away: both lines arrive, in order.
    rmSync(file, { recursive: true });
    await log.flush();
    expect(lines(file)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(log.pending).toBe(0);
  });

  it('drops the oldest lines past its bound and says so', async () => {
    const file = join(dir, 'log.jsonl');
    mkdirSync(file);
    const errors: string[] = [];
    const log = new JsonlLog({
      file,
      flushIntervalMs: 60_000,
      maxBufferedLines: 3,
      onError: (m) => errors.push(m),
    });
    for (let i = 0; i < 5; i++) {
      log.append({ i });
    }
    expect(log.pending).toBe(3);
    expect(errors.filter((e) => e.includes('dropped'))).toHaveLength(2);
    rmSync(file, { recursive: true });
    await log.flush();
    expect(lines(file)).toEqual([{ i: 2 }, { i: 3 }, { i: 4 }]);
  });

  it('holds lines accepted during a prune and appends them after it', async () => {
    const file = join(dir, 'log.jsonl');
    const now = Date.parse('2026-12-23T00:00:00Z');
    writeFileSync(
      file,
      [
        { ts: '2026-01-01T00:00:00Z', id: 'old' },
        { ts: '2026-12-22T00:00:00Z', id: 'recent' },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    const log = new JsonlLog({ file, flushIntervalMs: 60_000 });
    const pruning = log.prune({ retentionDays: 30 }, now, {
      timestampField: 'ts',
    });
    expect(log.prune({ retentionDays: 30 }, now)).toBe(pruning);
    log.append({ ts: '2026-12-23T00:00:00Z', id: 'during' });
    // A flush asked for during the prune waits for it.
    const flushed = log.flush();
    expect(await pruning).toMatchObject({ kept: 1, pruned: 1 });
    await flushed;
    await log.flush();
    expect(lines(file).map((r) => (r as { id: string }).id)).toEqual([
      'recent',
      'during',
    ]);
  });
});

describe('LatestFile', () => {
  it('writes the newest content once for several changes', async () => {
    const file = join(dir, 'state.json');
    const latest = new LatestFile({ file, flushIntervalMs: 60_000 });
    latest.set('one');
    latest.set('two');
    latest.set('three');
    expect(existsSync(file)).toBe(false);
    expect(latest.pending).toBe(true);
    await latest.flush();
    expect(readFileSync(file, 'utf8')).toBe('three');
    expect(latest.pending).toBe(false);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    // Nothing waiting: a flush leaves the file alone.
    writeFileSync(file, 'touched');
    await latest.flush();
    expect(readFileSync(file, 'utf8')).toBe('touched');
  });

  it('writes by itself after the flush interval', async () => {
    const file = join(dir, 'state.json');
    const latest = new LatestFile({ file, flushIntervalMs: 5 });
    latest.set('x');
    for (let i = 0; i < 100 && !existsSync(file); i++) {
      await sleep(5);
    }
    await latest.flush();
    expect(readFileSync(file, 'utf8')).toBe('x');
  });

  it('reports a failed write and does not throw', async () => {
    const errors: string[] = [];
    const latest = new LatestFile({
      file: join(dir, 'missing', 'state.json'),
      onError: (m) => errors.push(m),
    });
    latest.set('x');
    await expect(latest.flush()).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('cannot write');
  });
});

describe('retention for logs other than the history log', () => {
  const DAY = 86_400_000;
  const now = Date.parse('2026-12-23T00:00:00Z');

  it('dates an entry by the named field: ISO text, milliseconds or seconds', async () => {
    const file = join(dir, 'log.jsonl');
    const recs = [
      { ts: new Date(now - 100 * DAY).toISOString(), id: 'iso-old' },
      { ts: now - 100 * DAY, id: 'ms-old' },
      { ts: Math.floor((now - 100 * DAY) / 1000), id: 's-old' },
      { ts: new Date(now - DAY).toISOString(), id: 'iso-new' },
      { ts: now - DAY, id: 'ms-new' },
      { ts: Math.floor((now - DAY) / 1000), id: 's-new' },
      { id: 'undated' },
    ];
    writeFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const result = await pruneHistory(file, { retentionDays: 90 }, now, {
      timestampField: 'ts',
    });
    expect(result).toMatchObject({ kept: 4, pruned: 3 });
    expect(lines(file).map((r) => (r as { id: string }).id)).toEqual([
      'iso-new',
      'ms-new',
      's-new',
      'undated',
    ]);
  });

  it('keeps every entry inside the retention when the log is under its cap', async () => {
    const file = join(dir, 'log.jsonl');
    const text =
      Array.from({ length: 50 }, (_, i) =>
        JSON.stringify({ ts: now - i * 1000, i }),
      ).join('\n') + '\n';
    writeFileSync(file, text);
    const result = await pruneHistory(
      file,
      { retentionDays: 90, maxBytes: 1024 * 1024 },
      now,
      { timestampField: 'ts', overCap: 'drop-oldest' },
    );
    expect(result).toMatchObject({ kept: 50, pruned: 0 });
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('past the cap, drops the oldest entries whole and keeps the newest', async () => {
    const file = join(dir, 'log.jsonl');
    const recs = Array.from({ length: 100 }, (_, i) => ({
      ts: now - (100 - i) * 1000,
      i,
      pad: 'x'.repeat(80),
    }));
    writeFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const size = readFileSync(file).length;
    const cap = Math.floor(size / 2);
    const result = await pruneHistory(
      file,
      { retentionDays: 90, maxBytes: cap },
      now,
      { timestampField: 'ts', overCap: 'drop-oldest' },
    );
    expect(result.bytes).toBeLessThanOrEqual(cap * 0.9);
    expect(result.pruned).toBeGreaterThan(50);
    const kept = lines(file) as Array<{ i: number; pad?: string }>;
    expect(kept.length).toBe(result.kept);
    // The newest survive, whole, in order.
    expect(kept[kept.length - 1]?.i).toBe(99);
    expect(kept[0]?.i).toBe(100 - kept.length);
    expect(kept.every((r) => r.pad?.length === 80)).toBe(true);
  });

  it('without that option a cap never removes an entry', async () => {
    const file = join(dir, 'log.jsonl');
    const recs = Array.from({ length: 20 }, (_, i) => ({
      timestamp: new Date(now - i * 1000).toISOString(),
      i,
    }));
    writeFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const result = await pruneHistory(
      file,
      { retentionDays: 90, maxBytes: 100 },
      now,
    );
    expect(result).toMatchObject({ kept: 20, pruned: 0 });
  });
});

describe('the sink registry', () => {
  it('has each sink write what it buffered before drain resolves', async () => {
    const order: string[] = [];
    const sinks = new EventSinkRegistry();
    sinks.register({
      name: 'buffered',
      onLogicalRequestFinal: () => {
        order.push('event');
      },
      flush: async () => {
        await sleep(5);
        order.push('flushed');
      },
    });
    sinks.register({
      name: 'broken',
      flush: () => Promise.reject(new Error('disk')),
    });
    sinks.emitLogicalRequestFinal({} as CanonicalUsageEvent);
    await sinks.drain();
    expect(order).toEqual(['event', 'flushed']);
  });
});

describe('the logs config', () => {
  it('has documented defaults and refuses unknown keys', async () => {
    const { configSchema } = await import('../../src/config/schema.js');
    const parsed = configSchema.parse({});
    expect(parsed.logs).toEqual({
      retentionDays: 90,
      maxBytes: 256 * 1024 * 1024,
      flushIntervalMs: 250,
    });
    expect(parsed.alerts.retentionDays).toBe(7);
    expect(parsed.anomaly.maxBufferSize).toBe(100);
    expect(parsed.subscriptionWindows.writeIntervalMs).toBe(60_000);
    expect(configSchema.safeParse({ logs: { retention: 5 } }).success).toBe(
      false,
    );
    expect(
      configSchema.safeParse({ logs: { flushIntervalMs: 120_000 } }).success,
    ).toBe(false);
  });
});
