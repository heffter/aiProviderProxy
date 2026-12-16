/**
 * Content-log retention + disclosure tests (epic AIPP-11, subtask 11.6).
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
import {
  pruneHistory,
  PRUNE_TARGET_RATIO,
  restrictOwnerOnly,
  contentLogDisclosure,
} from '../../src/ops/content-log/index.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000; // fixed reference time

function entry(id: string, ageDays: number): string {
  return JSON.stringify({
    id,
    timestamp: new Date(NOW - ageDays * DAY).toISOString(),
  });
}

describe('pruneHistory', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-hist-'));
    path = join(dir, 'history.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('drops entries older than the retention window', async () => {
    writeFileSync(
      path,
      [entry('old', 10), entry('fresh', 1)].join('\n') + '\n',
      'utf8',
    );
    const result = await pruneHistory(
      path,
      { retentionDays: 7, maxEntries: 100 },
      NOW,
    );
    expect(result).toMatchObject({ kept: 1, pruned: 1, contentDropped: 0 });
    const kept = readFileSync(path, 'utf8').trim().split('\n');
    expect(kept).toHaveLength(1);
    expect(JSON.parse(kept[0]).id).toBe('fresh');
  });

  it('caps to maxEntries, keeping the newest', async () => {
    const lines = [entry('a', 3), entry('b', 2), entry('c', 1)];
    writeFileSync(path, lines.join('\n') + '\n', 'utf8');
    const result = await pruneHistory(
      path,
      { retentionDays: 30, maxEntries: 2 },
      NOW,
    );
    expect(result.kept).toBe(2);
    const ids = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).id);
    expect(ids).toEqual(['b', 'c']); // oldest ('a') dropped
  });

  it('keeps undated entries (cannot age them out)', async () => {
    writeFileSync(path, JSON.stringify({ id: 'x' }) + '\n', 'utf8');
    const result = await pruneHistory(
      path,
      { retentionDays: 1, maxEntries: 100 },
      NOW,
    );
    expect(result.kept).toBe(1);
  });

  it('drops an unparseable line without failing', async () => {
    writeFileSync(path, `{bad json\n${entry('ok', 0)}\n`, 'utf8');
    const result = await pruneHistory(
      path,
      { retentionDays: 7, maxEntries: 100 },
      NOW,
    );
    expect(result.kept).toBe(1);
    expect(result.pruned).toBe(1);
  });

  it('is a no-op for a missing file', async () => {
    expect(
      await pruneHistory(join(dir, 'nope.jsonl'), {
        retentionDays: 7,
        maxEntries: 10,
      }),
    ).toEqual({ kept: 0, pruned: 0, contentDropped: 0, bytes: 0 });
  });

  it('empties the file when nothing survives', async () => {
    writeFileSync(path, entry('old', 100) + '\n', 'utf8');
    await pruneHistory(path, { retentionDays: 7, maxEntries: 100 }, NOW);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  it('past maxBytes drops the content of the oldest entries first, keeping metadata (Task 85)', async () => {
    const big = 'x'.repeat(1000);
    const lines = ['a', 'b', 'c'].map((id, i) =>
      JSON.stringify({
        id,
        timestamp: new Date(NOW - (3 - i) * 1000).toISOString(),
        inputTokens: 10,
        content: { request: big },
      }),
    );
    writeFileSync(path, lines.join('\n') + '\n', 'utf8');
    // Room for one entry with content and two without, at 90% of the cap.
    const result = await pruneHistory(
      path,
      { retentionDays: 7, maxEntries: 100, maxBytes: 1600 },
      NOW,
    );
    expect(result).toMatchObject({ kept: 3, pruned: 0, contentDropped: 2 });
    const kept = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(kept.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(kept[0]).toMatchObject({ inputTokens: 10, contentDropped: true });
    expect(kept[0]?.content).toBeUndefined();
    expect(kept[1]?.content).toBeUndefined();
    expect(kept[2]?.content).toEqual({ request: big });
    expect(result.bytes).toBeLessThanOrEqual(1600 * PRUNE_TARGET_RATIO);
    expect(result.bytes).toBe(readFileSync(path).length);
  });

  it('rejects a failed write and leaves the log as it was (Task 85 review)', async () => {
    const body = [entry('old', 30), entry('new', 1)].join('\n') + '\n';
    writeFileSync(path, body, 'utf8');
    // The temp path is taken by a directory: opening it for writing fails.
    // Before, this was an unhandled stream error that ended the process.
    mkdirSync(`${path}.tmp`);
    await expect(
      pruneHistory(path, { retentionDays: 7, maxEntries: 100 }, NOW),
    ).rejects.toThrow();
    expect(readFileSync(path, 'utf8')).toBe(body);
  });

  it('past maxBytes strips down to 90% of it, for headroom', async () => {
    // Ten entries with small content: one strip meets the cap, the 90%
    // target needs several.
    const lines = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({
        id: `e${i}`,
        timestamp: new Date(NOW - (10 - i) * 1000).toISOString(),
        metadata: 'm'.repeat(80),
        content: { request: 'y'.repeat(30) },
      }),
    );
    writeFileSync(path, lines.join('\n') + '\n', 'utf8');
    const cap = readFileSync(path).length - 1;
    const result = await pruneHistory(
      path,
      { retentionDays: 7, maxEntries: 100, maxBytes: cap },
      NOW,
    );
    expect(result.contentDropped).toBeGreaterThan(1);
    expect(result.bytes).toBeLessThanOrEqual(PRUNE_TARGET_RATIO * cap);
  });

  it('within maxBytes keeps every entry untouched', async () => {
    const line = JSON.stringify({
      id: 'a',
      timestamp: new Date(NOW).toISOString(),
      content: { request: 'hi' },
    });
    writeFileSync(path, line + '\n', 'utf8');
    const result = await pruneHistory(
      path,
      { retentionDays: 7, maxEntries: 100, maxBytes: 10_000 },
      NOW,
    );
    expect(result.contentDropped).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(line + '\n');
  });

  it('streams a log with CRLF line endings and a multi-byte character', async () => {
    const a = JSON.stringify({
      id: 'a',
      timestamp: new Date(NOW).toISOString(),
      note: 'é',
    });
    writeFileSync(path, `${entry('old', 30)}\r\n${a}\r\n`, 'utf8');
    const result = await pruneHistory(
      path,
      { retentionDays: 7, maxEntries: 100, maxBytes: 1_000 },
      NOW,
    );
    expect(result).toMatchObject({ kept: 1, pruned: 1 });
    expect(readFileSync(path, 'utf8')).toBe(a + '\n');
  });

  it('leaves the file untouched when nothing is pruned', async () => {
    const body = `${entry('a', 1)}\r\n`;
    writeFileSync(path, body, 'utf8');
    const result = await pruneHistory(
      path,
      { retentionDays: 7, maxEntries: 100, maxBytes: 10_000 },
      NOW,
    );
    expect(result).toMatchObject({ kept: 1, pruned: 0, contentDropped: 0 });
    // Not rewritten: the CRLF ending a rewrite would normalize is still there.
    expect(readFileSync(path, 'utf8')).toBe(body);
  });
});

describe('restrictOwnerOnly', () => {
  it('does not throw and returns a boolean', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-perm-'));
    const path = join(dir, 'f.jsonl');
    writeFileSync(path, 'x', 'utf8');
    expect(typeof restrictOwnerOnly(path)).toBe('boolean');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('contentLogDisclosure', () => {
  it('states where content is stored, retention, and how to disable', () => {
    const text = contentLogDisclosure({
      enabled: true,
      retentionDays: 7,
      home: '/home/x/.aiproviderproxy',
    });
    expect(text).toContain('Content logging is currently ON');
    expect(text).toContain('history.jsonl');
    expect(text).toContain('7 day(s)');
    expect(text).toContain('aipp content-log off');
    expect(text).toContain('never leaves your machine');
  });

  it('reflects the disabled state', () => {
    const text = contentLogDisclosure({
      enabled: false,
      retentionDays: 3,
      home: '/tmp/home',
    });
    expect(text).toContain('Content logging is currently OFF');
    expect(text).toContain('3 day(s)');
  });
});
