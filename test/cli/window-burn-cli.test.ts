/**
 * `aipp window-burn` (Task 72) end to end: reads the burn log and history
 * from the aipp home and prints dollars per 1% of a window by model.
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
  return {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    out,
    err,
  };
}

describe('aipp window-burn', () => {
  let dir: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-burncli-'));
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('says there is nothing yet without a burn log', async () => {
    const { io, out } = capture();
    expect(await runCli(['window-burn'], { io })).toBe(0);
    expect(out.join('\n')).toContain('No window-burn log yet');
  });

  it('compares the forecast with what happened (Task 116)', async () => {
    const t0 = Date.parse('2026-12-12T10:00:00Z');
    const reading = (hoursIn: number, u: number) =>
      JSON.stringify({
        ts: t0 + hoursIn * 3_600_000,
        account: 'a',
        window: '5h',
        utilization: u,
        resetsAt: t0 + 5 * 3_600_000,
      });
    writeFileSync(
      join(dir, 'window-burn.jsonl'),
      `${reading(1, 0.2)}\n${reading(2.5, 0.3)}\n${reading(4.5, 0.4)}\n`,
    );
    const { io, out } = capture();
    expect(await runCli(['window-burn', '--forecast-check'], { io })).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('5h: 1 finished window(s)');
    expect(text).toMatch(/damped {2}mean {3}4\.5 points/);
    expect(text).toMatch(/linear {2}mean {2}40\.0 points/);
  });

  it('refuses an option it does not know', async () => {
    const { io, err } = capture();
    expect(await runCli(['window-burn', '--nope'], { io })).toBe(2);
    expect(err.join('\n')).toContain('usage: aipp window-burn');
  });

  it('attributes a rise to the model that used it', async () => {
    const t0 = Date.parse('2026-12-12T10:00:00Z');
    const reading = (ts: number, u: number) =>
      JSON.stringify({
        ts,
        account: 'a',
        window: '5h',
        utilization: u,
        resetsAt: t0 + 5 * 3_600_000,
      });
    writeFileSync(
      join(dir, 'window-burn.jsonl'),
      `${reading(t0, 0.1)}\n${reading(t0 + 60_000, 0.12)}\n`,
    );
    const line = (over: Record<string, unknown>) =>
      JSON.stringify({
        schemaVersion: 2,
        timestamp: new Date(t0 + 30_000).toISOString(),
        provider: 'anthropic',
        nativeModel: 'claude-opus-5-5',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        credentialClass: 'subscription',
        content: { request: {} },
        ...over,
      });
    writeFileSync(
      join(dir, 'history.jsonl'),
      [
        line({}),
        // Before the first reading: not part of any interval.
        line({ timestamp: '2026-12-11T00:00:00.000Z' }),
        // API-key traffic does not use the window.
        line({ credentialClass: 'configured' }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dir, 'pricing-snapshot.json'),
      JSON.stringify(
        snapshotOf([...inOut('anthropic', 'claude-opus-5-5', 4, 20)]),
      ),
    );
    const { io, out } = capture();
    expect(await runCli(['window-burn'], { io })).toBe(0);
    // $4 of Opus for a 2% rise: $2 per 1%.
    expect(out.join('\n')).toMatch(
      /5h\s+claude-opus-5-5\s+1 interval\(s\)\s+\$2\.00 list per 1%\s+500,000 tokens/,
    );
  });
});
