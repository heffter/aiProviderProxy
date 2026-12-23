/**
 * Cache writes in the local history log (Task 54.8).
 *
 * Found by a live run: a Claude Code request through aipp showed
 * `inputTokens: 2` in history.jsonl, because Anthropic's input count excludes
 * the cached prompt and the log kept only cache reads. The thousands of
 * cache-write tokens, billed above the input rate, were invisible there.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HistorySink } from '../../src/ops/trackers/history-sink.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-history-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function recorded(
  over: Partial<CanonicalUsageEvent>,
): Promise<Record<string, unknown>> {
  const written = new HistorySink({ dir });
  written.onLogicalRequestFinal({
    logicalRequestId: 'lr-1',
    timestampCompleted: '2026-12-10T21:00:00.000Z',
    provider: 'anthropic',
    requestedModel: 'claude-haiku-5-5',
    routedModel: 'claude-haiku-5-5',
    nativeModel: 'claude-haiku-5-5',
    outcome: 'success',
    success: true,
    inputTokens: 2,
    outputTokens: 5,
    cacheReadTokens: 0,
    latencyMs: 10,
    ...over,
  } as unknown as CanonicalUsageEvent);
  await written.flush();
  const line = readFileSync(join(dir, 'history.jsonl'), 'utf8').trim();
  return JSON.parse(line) as Record<string, unknown>;
}

describe('history cache writes (Task 54.8)', () => {
  it('records the 5-minute and 1-hour cache writes together', async () => {
    const e = await recorded({
      cacheWriteShortTokens: 9000,
      cacheWriteLongTokens: 1000,
    });
    expect(e.cacheWriteTokens).toBe(10000);
  });

  it('keeps unknown cache writes unknown, never zero', async () => {
    const e = await recorded({
      cacheWriteShortTokens: null,
      cacheWriteLongTokens: null,
    });
    expect(e.cacheWriteTokens).toBeNull();
  });
});

describe('history fields for the savings report (Task 65)', () => {
  it('records the cache writes split and the serving credential', async () => {
    const e = await recorded({
      cacheWriteShortTokens: 9000,
      cacheWriteLongTokens: 1000,
      routing: { attemptIndex: 0, credentialClass: 'subscription' },
    } as Partial<CanonicalUsageEvent>);
    expect(e.cacheWriteShortTokens).toBe(9000);
    expect(e.cacheWriteLongTokens).toBe(1000);
    expect(e.credentialClass).toBe('subscription');
  });

  it('leaves the credential out when it is unknown', async () => {
    const e = await recorded({
      routing: { attemptIndex: 0 },
    } as Partial<CanonicalUsageEvent>);
    expect('credentialClass' in e).toBe(false);
  });
});
