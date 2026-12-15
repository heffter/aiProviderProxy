/**
 * Dashboard data-builder tests (epic AIPP-11, subtask 11.1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readHistory,
  gateContent,
  listRuns,
  getRun,
  summarize,
  HistorySummarizer,
} from '../../src/ops/dashboard/index.js';
import type { HistoryEntry } from '../../src/ops/trackers/history-sink.js';

function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    schemaVersion: 2,
    id: 'r1',
    timestamp: '2026-07-26T12:00:00.000Z',
    provider: 'anthropic',
    requestedModel: 'claude-sonnet-4-5',
    routedModel: 'claude-sonnet-4-5',
    nativeModel: 'claude-sonnet-4-5',
    outcome: 'success',
    success: true,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    latencyMs: 100,
    costEstimateUsd: 0.01,
    ...over,
  };
}

describe('dashboard data', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-dash-'));
    path = join(dir, 'history.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads history newest-first with a limit', async () => {
    writeFileSync(
      path,
      [entry({ id: 'a' }), entry({ id: 'b' }), entry({ id: 'c' })]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8',
    );
    const runs = await readHistory(path, 2);
    expect(runs.map((r) => r.id)).toEqual(['c', 'b']); // newest first, limited
  });

  it('returns an empty list for a missing file', async () => {
    expect(await readHistory(join(dir, 'nope.jsonl'))).toEqual([]);
  });

  it('gates content off unless content logging is enabled', () => {
    const withContent = entry({
      content: { request: { a: 1 }, response: { b: 2 } },
    });
    expect(gateContent(withContent, true).content).toBeDefined();
    expect(gateContent(withContent, false).content).toBeUndefined();
  });

  it('lists and fetches runs with content gating', async () => {
    writeFileSync(
      path,
      JSON.stringify(entry({ id: 'x', content: { request: { p: 1 } } })) + '\n',
      'utf8',
    );
    expect((await listRuns(path, false))[0].content).toBeUndefined();
    expect((await listRuns(path, true))[0].content).toBeDefined();
    expect((await getRun(path, 'x', true))?.content).toBeDefined();
    expect((await getRun(path, 'x', false))?.content).toBeUndefined();
    expect(await getRun(path, 'missing', true)).toBeUndefined();
  });

  it('summarizes cost, tokens, and provider/agent breakdown', async () => {
    writeFileSync(
      path,
      [
        entry({
          id: '1',
          provider: 'anthropic',
          agentId: 'cc',
          costEstimateUsd: 0.02,
        }),
        entry({
          id: '2',
          provider: 'zai',
          success: false,
          costEstimateUsd: 0.01,
        }),
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8',
    );
    const s = await summarize(path);
    expect(s.totalRequests).toBe(2);
    expect(s.successRate).toBe(0.5);
    expect(s.totalCostUsd).toBeCloseTo(0.03, 5);
    expect(s.byProvider.anthropic.requests).toBe(1);
    expect(s.byProvider.zai.requests).toBe(1);
    expect(s.byAgent.cc.requests).toBe(1);
  });

  it('counts unknown usage separately instead of summing it as zero (Task 32)', async () => {
    writeFileSync(
      path,
      [
        entry({ id: '1', inputTokens: 10, outputTokens: 5 }),
        entry({ id: '2', inputTokens: null, outputTokens: null }),
      ]
        .map((e) => JSON.stringify(e))
        .join('\n') + '\n',
      'utf8',
    );
    const s = await summarize(path);
    expect(s.totalRequests).toBe(2);
    expect(s.totalInputTokens).toBe(10);
    expect(s.totalOutputTokens).toBe(5);
    expect(s.uncertainUsageRequests).toBe(1);
  });
  /** Lines of history, newline-terminated, as the sink writes them. */
  function lines(...entries: HistoryEntry[]): string {
    return entries.map((e) => JSON.stringify(e) + '\n').join('');
  }

  describe('chunked reading (Task 84)', () => {
    // A 7-byte chunk splits every line, and the 3-byte character below,
    // several times: the readers must reassemble both.
    const tiny = { chunkBytes: 7 };

    it('reassembles lines and multi-byte characters split across chunks', async () => {
      writeFileSync(
        path,
        lines(
          entry({ id: 'a', agentId: 'ügynök€' }),
          entry({ id: 'b' }),
          entry({ id: 'c', agentId: '€€€' }),
        ),
        'utf8',
      );
      const all = await readHistory(path, 10, tiny);
      expect(all.map((r) => r.id)).toEqual(['c', 'b', 'a']);
      expect(all[2].agentId).toBe('ügynök€');
      expect(all[0].agentId).toBe('€€€');
      expect((await readHistory(path, 1, tiny)).map((r) => r.id)).toEqual([
        'c',
      ]);
      expect((await summarize(path, 7)).byAgent).toEqual({
        'ügynök€': { requests: 1, costUsd: 0.01 },
        '€€€': { requests: 1, costUsd: 0.01 },
      });
    });

    it('reads a last line that has no trailing newline when listing', async () => {
      writeFileSync(
        path,
        lines(entry({ id: 'a' })) + JSON.stringify(entry({ id: 'b' })),
        'utf8',
      );
      expect((await readHistory(path, 10, tiny)).map((r) => r.id)).toEqual([
        'b',
        'a',
      ]);
    });

    it('skips corrupt and blank lines', async () => {
      writeFileSync(
        path,
        lines(entry({ id: 'a' })) + '{not json\n\n' + lines(entry({ id: 'b' })),
        'utf8',
      );
      expect((await readHistory(path, 10, tiny)).map((r) => r.id)).toEqual([
        'b',
        'a',
      ]);
      expect((await summarize(path, 7)).totalRequests).toBe(2);
    });

    it('drops content while reading when asked', async () => {
      writeFileSync(
        path,
        lines(entry({ id: 'a', content: { request: { p: 1 } } })),
        'utf8',
      );
      const [kept] = await readHistory(path, 1, tiny);
      const [dropped] = await readHistory(path, 1, {
        ...tiny,
        dropContent: true,
      });
      expect(kept.content).toBeDefined();
      expect(dropped.content).toBeUndefined();
      expect(dropped.id).toBe('a');
    });

    it('finds a run by id without matching an id that merely contains it', async () => {
      writeFileSync(
        path,
        lines(
          entry({ id: 'x', costEstimateUsd: 1 }),
          entry({ id: 'xy', costEstimateUsd: 2 }),
          entry({ id: 'z', agentId: 'x', costEstimateUsd: 3 }),
        ),
        'utf8',
      );
      expect((await getRun(path, 'x', true, tiny))?.costEstimateUsd).toBe(1);
      expect((await getRun(path, 'xy', true, tiny))?.costEstimateUsd).toBe(2);
    });
    it('reads metadata without parsing the transcript, and falls back when unsure', async () => {
      // The normal shape: transcript last, full of nested "content" keys.
      const normal = entry({
        id: 'n',
        costEstimateUsd: 2,
        content: {
          request: {
            messages: [{ role: 'user', content: 'hi, "content": x' }],
          },
        },
      });
      // A nested "content" key BEFORE the top-level one: the fast cut lands
      // inside an object, fails to parse, and the full parse takes over.
      const odd = {
        extra: { a: 1, content: 2 },
        ...entry({ id: 'o', costEstimateUsd: 3 }),
        content: { request: { p: 1 } },
      };
      writeFileSync(
        path,
        JSON.stringify(normal) + '\n' + JSON.stringify(odd) + '\n',
        'utf8',
      );
      const read = await readHistory(path, 10, { ...tiny, dropContent: true });
      expect(read.map((r) => [r.id, r.costEstimateUsd, r.content])).toEqual([
        ['o', 3, undefined],
        ['n', 2, undefined],
      ]);
      expect((read[0] as unknown as { extra: unknown }).extra).toEqual({
        a: 1,
        content: 2,
      });
      expect((await summarize(path, 7)).totalCostUsd).toBe(5);
    });
  });

  describe('HistorySummarizer (Task 84)', () => {
    it('folds in only what was appended since the last read', async () => {
      writeFileSync(
        path,
        lines(entry({ id: 'a', costEstimateUsd: 1 })),
        'utf8',
      );
      const summarizer = new HistorySummarizer(path, 7);
      expect((await summarizer.read()).totalRequests).toBe(1);

      appendFileSync(path, lines(entry({ id: 'b', costEstimateUsd: 2 })));
      const second = await summarizer.read();
      expect(second.totalRequests).toBe(2);
      expect(second.totalCostUsd).toBe(3);
      // A read with nothing appended does not count anything twice.
      expect((await summarizer.read()).totalRequests).toBe(2);
    });

    it('leaves a half-written last line for the next read', async () => {
      const whole = JSON.stringify(entry({ id: 'b', costEstimateUsd: 2 }));
      writeFileSync(
        path,
        lines(entry({ id: 'a', costEstimateUsd: 1 })) + whole.slice(0, 20),
        'utf8',
      );
      const summarizer = new HistorySummarizer(path, 7);
      expect((await summarizer.read()).totalRequests).toBe(1);
      appendFileSync(path, whole.slice(20) + '\n');
      const after = await summarizer.read();
      expect(after.totalRequests).toBe(2);
      expect(after.totalCostUsd).toBe(3);
    });

    it('starts over when the log shrinks', async () => {
      writeFileSync(
        path,
        lines(entry({ id: 'a' }), entry({ id: 'b' }), entry({ id: 'c' })),
        'utf8',
      );
      const summarizer = new HistorySummarizer(path, 7);
      expect((await summarizer.read()).totalRequests).toBe(3);
      writeFileSync(path, lines(entry({ id: 'd', provider: 'zai' })), 'utf8');
      const after = await summarizer.read();
      expect(after.totalRequests).toBe(1);
      expect(Object.keys(after.byProvider)).toEqual(['zai']);
    });

    it('resets when the log disappears', async () => {
      writeFileSync(path, lines(entry({ id: 'a' })), 'utf8');
      const summarizer = new HistorySummarizer(path, 7);
      expect((await summarizer.read()).totalRequests).toBe(1);
      rmSync(path);
      expect((await summarizer.read()).totalRequests).toBe(0);
    });

    it('shares one scan between concurrent reads', async () => {
      writeFileSync(
        path,
        lines(entry({ id: 'a' }), entry({ id: 'b' })),
        'utf8',
      );
      const summarizer = new HistorySummarizer(path, 7);
      const [one, two] = await Promise.all([
        summarizer.read(),
        summarizer.read(),
      ]);
      expect(one.totalRequests).toBe(2);
      expect(two.totalRequests).toBe(2);
    });

    it('returns a copy the caller cannot use to change the totals', async () => {
      writeFileSync(path, lines(entry({ id: 'a' })), 'utf8');
      const summarizer = new HistorySummarizer(path, 7);
      const first = await summarizer.read();
      first.byProvider.anthropic.requests = 99;
      first.totalRequests = 99;
      const again = await summarizer.read();
      expect(again.totalRequests).toBe(1);
      expect(again.byProvider.anthropic.requests).toBe(1);
    });
  });
});
