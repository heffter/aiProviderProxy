/**
 * Tests for the `aipp tokemetry` CLI command (epic AIPP-5, subtask 5.5).
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runCli, type CliIO } from '../../src/cli/cli.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/outbox.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

const event = (id: string) =>
  ({
    eventId: id,
    finality: 'final',
    sequence: 0,
    inputTokens: 1,
    outputTokens: 1,
  }) as unknown as CanonicalUsageEvent;

function collector(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

describe('aipp tokemetry', () => {
  it('prints exporter status', async () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    outbox.enqueue(event('e1'), 0);
    const { io, out } = collector();
    const code = await runCli(['tokemetry', 'status'], {
      io,
      openTokemetryOutbox: () => outbox,
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('tokemetry exporter: healthy');
    expect(out.join('\n')).toContain('pending:  1');
  });

  it('lists dead-lettered events', async () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const id = outbox.enqueue(event('poison-1'), 0);
    outbox.markDead([id], 'poison: ingest 400');
    const { io, out } = collector();
    const code = await runCli(['tokemetry', 'dlq'], {
      io,
      openTokemetryOutbox: () => outbox,
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('1 dead-lettered event');
    expect(out.join('\n')).toContain('poison-1');
  });

  describe('redrive (Task 103)', () => {
    const withDead = () => {
      const outbox = new TokemetryOutbox({
        database: new Database(':memory:'),
      });
      outbox.markDead(
        [outbox.enqueue(event('d1'), 0), outbox.enqueue(event('d2'), 0)],
        'retry age exceeded (7.0 d): ingest 503',
      );
      outbox.markDead([outbox.enqueue(event('d3'), 0)], 'poison: ingest 400');
      return outbox;
    };

    it('only reports without --apply', async () => {
      const outbox = withDead();
      const { io, out } = collector();
      const code = await runCli(['tokemetry', 'redrive'], {
        io,
        openTokemetryOutbox: () => outbox,
      });
      expect(code).toBe(0);
      const text = out.join('\n');
      expect(text).toContain('3 dead-lettered event(s)');
      expect(text).toMatch(/2 {2}retry age exceeded/);
      expect(text).toMatch(/1 {2}poison: ingest 400/);
      expect(text).toContain('dry run');
      expect(outbox.counts()).toMatchObject({ pending: 0, dead: 3 });
    });

    it('queues the dead events again with --apply', async () => {
      const outbox = withDead();
      const { io, out } = collector();
      const code = await runCli(['tokemetry', 'redrive', '--apply'], {
        io,
        openTokemetryOutbox: () => outbox,
      });
      expect(code).toBe(0);
      expect(out.join('\n')).toContain('queued 3 event(s) again');
      expect(outbox.counts()).toMatchObject({ pending: 3, dead: 0 });
    });

    it('says so when there is nothing to redrive', async () => {
      const outbox = new TokemetryOutbox({
        database: new Database(':memory:'),
      });
      const { io, out } = collector();
      const code = await runCli(['tokemetry', 'redrive', '--apply'], {
        io,
        openTokemetryOutbox: () => outbox,
      });
      expect(code).toBe(0);
      expect(out).toEqual(['0 dead-lettered event(s)']);
    });
  });

  it('rejects an invalid subcommand', async () => {
    const { io } = collector();
    expect(
      await runCli(['tokemetry', 'nope'], {
        io,
        openTokemetryOutbox: () =>
          new TokemetryOutbox({ database: new Database(':memory:') }),
      }),
    ).toBe(2);
  });

  describe('backfill (Task 91)', () => {
    const line = (id: string, credentialClass: string) =>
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
        credentialClass,
        latencyMs: 100,
      });
    const history = () => {
      const dir = mkdtempSync(join(tmpdir(), 'aipp-backfill-cli-'));
      const path = join(dir, 'history.jsonl');
      writeFileSync(
        path,
        [line('a', 'configured'), line('s', 'subscription')].join('\n'),
      );
      return path;
    };

    it('reports without queueing on a dry run', async () => {
      const outbox = new TokemetryOutbox({
        database: new Database(':memory:'),
      });
      const { io, out } = collector();
      const code = await runCli(
        ['tokemetry', 'backfill', '--history', history()],
        {
          io,
          openTokemetryOutbox: () => outbox,
        },
      );
      expect(code).toBe(0);
      expect(out[0]).toContain('1 request(s) to backfill');
      expect(out[0]).toContain('1 subscription');
      expect(out.join('\n')).toContain('xai/grok-4.3');
      expect(out.join('\n')).toContain('dry run');
      expect(outbox.counts().pending).toBe(0);
    });

    it('queues with --apply, and a rerun queues nothing', async () => {
      const outbox = new TokemetryOutbox({
        database: new Database(':memory:'),
      });
      const path = history();
      const deps = () => ({
        io: collector().io,
        openTokemetryOutbox: () => outbox,
      });
      expect(
        await runCli(
          ['tokemetry', 'backfill', '--history', path, '--apply'],
          deps(),
        ),
      ).toBe(0);
      expect(outbox.counts().pending).toBe(1);
      const { io, out } = collector();
      await runCli(['tokemetry', 'backfill', '--history', path, '--apply'], {
        io,
        openTokemetryOutbox: () => outbox,
      });
      expect(out[0]).toContain('0 request(s) to backfill');
      expect(outbox.counts().pending).toBe(1);
    });

    it('rejects a bad date', async () => {
      const { io, err } = collector();
      expect(
        await runCli(['tokemetry', 'backfill', '--since', 'yesterday-ish'], {
          io,
          openTokemetryOutbox: () =>
            new TokemetryOutbox({ database: new Database(':memory:') }),
        }),
      ).toBe(2);
      expect(err[0]).toContain('ISO');
    });
  });
});
