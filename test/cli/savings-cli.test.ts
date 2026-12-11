/**
 * `aipp savings` CLI test (Task 65): reads history.jsonl and the persisted
 * price snapshot from the aipp home. Local files only, no egress.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliIO } from '../../src/cli/cli.js';
import { inOut, snapshotOf } from '../ops/pricing-fixture.js';

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

const recent = new Date(Date.now() - 3_600_000).toISOString();

function historyLine(over: Record<string, unknown>): string {
  return JSON.stringify({
    schemaVersion: 2,
    id: 'lr',
    timestamp: recent,
    provider: 'zai',
    requestedModel: 'claude-opus-5-5',
    routedModel: 'glm-5.2',
    nativeModel: 'glm-5.2',
    outcome: 'success',
    success: true,
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    latencyMs: 5,
    sessionId: 'sess-a',
    ...over,
  });
}

describe('aipp savings', () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-savingscli-'));
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  function seed(withPrices: boolean): void {
    writeFileSync(
      join(dir, 'history.jsonl'),
      [
        historyLine({}),
        historyLine({ credentialClass: 'subscription' }),
        historyLine({ timestamp: '2020-01-01T00:00:00.000Z' }),
      ].join('\n') + '\n',
    );
    if (withPrices) {
      writeFileSync(
        join(dir, 'pricing-snapshot.json'),
        JSON.stringify(
          snapshotOf([
            ...inOut('zai', 'glm-5.2', 1, 4),
            ...inOut('anthropic', 'claude-opus-5-5', 4, 20),
          ]),
        ),
      );
    }
  }

  it('reports the naive saving per window and session', async () => {
    seed(true);
    const { io, out } = capture();
    const code = await runCli(['savings', '--days', '7'], { io });
    const text = out.join('\n');
    expect(code).toBe(0);
    expect(text).toContain('last 7 day(s): 2 successful request(s)');
    expect(text).toContain('subscription:  1');
    expect(text).toContain('naive saving:  $3.0000 (75.0%)');
    expect(text).toContain('sess-a  1 req, 1 switched');
  });

  it('prints JSON with --json', async () => {
    seed(true);
    const { io, out } = capture();
    expect(await runCli(['savings', '--json'], { io })).toBe(0);
    const r = JSON.parse(out[0]) as {
      days: number;
      pricesAvailable: boolean;
      priced: { savingsUsd: number };
    };
    expect(r.days).toBe(30);
    expect(r.pricesAvailable).toBe(true);
    expect(r.priced.savingsUsd).toBeCloseTo(3, 9);
  });

  it('warns and exits 1 without a price snapshot', async () => {
    seed(false);
    const { io, out } = capture();
    expect(await runCli(['savings'], { io })).toBe(1);
    expect(out.join('\n')).toContain('no price snapshot');
  });

  it('rejects a bad flag value', async () => {
    const { io, err } = capture();
    expect(await runCli(['savings', '--days', '0'], { io })).toBe(2);
    expect(err.join('\n')).toContain('usage: aipp savings');
  });
});
