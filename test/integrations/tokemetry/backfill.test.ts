/**
 * Backfilling Tokemetry from history.jsonl (Task 91).
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  historyEntryToEvent,
  planBackfill,
} from '../../../src/integrations/tokemetry/backfill.js';
import { mapToIngest } from '../../../src/integrations/tokemetry/mapper.js';
import { TokemetryOutbox } from '../../../src/integrations/tokemetry/outbox.js';
import type { HistoryEntry } from '../../../src/ops/trackers/history-sink.js';

function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    schemaVersion: 2,
    id: 'lr-1',
    timestamp: '2026-12-15T10:00:02.000Z',
    provider: 'google',
    requestedModel: 'gemini-3.5-flash',
    routedModel: 'gemini-3.5-flash',
    nativeModel: 'gemini-3.5-flash',
    outcome: 'success',
    success: true,
    inputTokens: 120,
    outputTokens: 30,
    cacheReadTokens: 20,
    cacheWriteShortTokens: 5,
    cacheWriteLongTokens: 0,
    credentialClass: 'configured',
    provenance: 'observed',
    latencyMs: 2000,
    ...over,
  };
}

function historyFile(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'aipp-backfill-'));
  const path = join(dir, 'history.jsonl');
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}

describe('historyEntryToEvent', () => {
  it('rebuilds a final attempt that Tokemetry prices', () => {
    const wire = mapToIngest(historyEntryToEvent(entry()), {
      sourceName: 'aiproviderproxy',
    });
    expect(wire).toMatchObject({
      event_kind: 'attempt',
      finality: 'final',
      provider: 'google',
      native_model: 'gemini-3.5-flash',
      ts_started: '2026-12-15T10:00:00.000Z',
      ts_completed: '2026-12-15T10:00:02.000Z',
      // input excludes cache reads for non-Anthropic providers (Q9)
      input_tokens: 100,
      output_tokens: 30,
      cache_read_tokens: 20,
      cache_write_short_tokens: 5,
      cache_write_long_tokens: 0,
      success: true,
      logical_request_id: 'lr-1',
    });
    expect(wire.extra.gateway.credential_class).toBe('configured');
    expect(wire.extra.gateway.backfilled_from).toBe('history');
  });

  it('derives the same event id on every run', () => {
    const a = historyEntryToEvent(entry());
    const b = historyEntryToEvent(entry());
    expect(a.eventId).toBe(b.eventId);
    expect(historyEntryToEvent(entry({ id: 'lr-2' })).eventId).not.toBe(
      a.eventId,
    );
  });

  it('books a pre-split cache write count as 5-minute writes', () => {
    const e = entry({ cacheWriteTokens: 40 });
    delete e.cacheWriteShortTokens;
    delete e.cacheWriteLongTokens;
    const event = historyEntryToEvent(e);
    expect(event.cacheWriteShortTokens).toBe(40);
    expect(event.cacheWriteLongTokens).toBe(0);
  });

  it('keeps unknown usage unknown', () => {
    const event = historyEntryToEvent(
      entry({ inputTokens: null, outputTokens: null, success: false }),
    );
    expect(event.provenance).toBe('uncertain');
    expect(event.inputTokens).toBeNull();
    expect(event.success).toBe(false);
  });
});

describe('planBackfill', () => {
  it('skips subscription, queued, out-of-range and unreadable entries', async () => {
    const path = historyFile([
      JSON.stringify(entry({ id: 'keep' })),
      JSON.stringify(entry({ id: 'sub', credentialClass: 'subscription' })),
      JSON.stringify(entry({ id: 'live' })),
      JSON.stringify(entry({ id: 'old', timestamp: '2026-12-01T00:00:00Z' })),
      JSON.stringify(entry({ id: 'keep' })),
      '{not json',
      JSON.stringify({ hello: 'world' }),
      JSON.stringify(
        entry({ id: 'xai', provider: 'xai', nativeModel: 'grok-4.3' }),
      ),
    ]);
    const plan = await planBackfill(path, {
      since: Date.parse('2026-12-10T00:00:00Z'),
      queuedLogicalIds: new Set(['live']),
    });
    expect(plan.events.map((e) => e.logicalRequestId)).toEqual(['keep', 'xai']);
    expect(plan.skipped).toEqual({
      subscription: 1,
      // 'live' is in the outbox; the second 'keep' line is a repeat
      alreadyQueued: 2,
      outOfRange: 1,
      unreadable: 2,
    });
    expect(Object.fromEntries(plan.byModel)).toEqual({
      'google/gemini-3.5-flash': 1,
      'xai/grok-4.3': 1,
    });
  });

  it('treats --until as exclusive', async () => {
    const path = historyFile([JSON.stringify(entry())]);
    const at = Date.parse(entry().timestamp);
    expect(
      (await planBackfill(path, { until: at, queuedLogicalIds: new Set() }))
        .events,
    ).toHaveLength(0);
    expect(
      (await planBackfill(path, { until: at + 1, queuedLogicalIds: new Set() }))
        .events,
    ).toHaveLength(1);
  });
});

describe('TokemetryOutbox.queuedLogicalIds', () => {
  it('returns logical ids in every state', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const a = outbox.enqueue(historyEntryToEvent(entry({ id: 'a' })), 0);
    outbox.enqueue(historyEntryToEvent(entry({ id: 'b' })), 0);
    outbox.markExported([a]);
    expect([...outbox.queuedLogicalIds()].sort()).toEqual(['a', 'b']);
  });
});
