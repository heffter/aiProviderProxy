/**
 * `aipp classifier-eval` (Task 111): compares the two classifier modes on
 * the content log, from local files alone.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliIO } from '../../src/cli/cli.js';
import { withEgressGuard } from '../helpers/egress-guard.js';

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

const line = (sessionId: string, request: unknown) =>
  JSON.stringify({ id: sessionId, sessionId, content: { request } });

describe('aipp classifier-eval', () => {
  let dir: string;
  let cfg: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-classifier-'));
    cfg = join(dir, 'config.json');
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('compares the modes on a content log without any network call', async () => {
    const history = join(dir, 'log.jsonl');
    writeFileSync(
      history,
      [
        line('s1', { messages: [{ role: 'user', content: 'private words' }] }),
        line('s2', {
          tools: [{ name: 'Edit' }],
          thinking: { type: 'enabled', budget_tokens: 1024 },
          messages: [{ role: 'user', content: 'hi' }],
        }),
        // A line without content, a broken line and a line without a
        // request are passed over.
        JSON.stringify({ id: 'x', sessionId: 's3' }),
        '{"content": broken',
        JSON.stringify({ id: 'y', content: { response: {} } }),
      ].join('\n'),
    );
    const { io, out, err } = capture();
    const { result: code, calls } = await withEgressGuard([], () =>
      runCli(['classifier-eval', '--history', history], {
        io,
        configFile: cfg,
      }),
    );
    const text = out.join('\n');
    expect(code, err.join('\n')).toBe(0);
    expect(calls).toEqual([]);
    expect(text).toContain('(in effect: keywords)');
    expect(text).toContain('Session starts: 2');
    expect(text).toContain('All recorded requests: 2');
    expect(text).toContain('simple -> moderate: 1 request(s)');
    expect(text).not.toContain('private words');
  });

  it('uses the classifier settings of the config', async () => {
    const history = join(dir, 'log.jsonl');
    writeFileSync(
      history,
      line('s1', {
        tools: [{ name: 'Edit' }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    // One tool offered now counts 4, enough for `complex`.
    writeFileSync(
      cfg,
      JSON.stringify({
        routing: {
          classifier: {
            mode: 'structural',
            structural: { toolCountSteps: [{ above: 0, score: 4 }] },
          },
        },
      }),
    );
    const { io, out } = capture();
    const code = await runCli(['classifier-eval', '--history', history], {
      io,
      configFile: cfg,
    });
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('(in effect: structural)');
    expect(text).toContain('simple -> complex: 1 request(s)');
  });

  it('says what to do when there is no content log', async () => {
    const { io, err } = capture();
    const code = await runCli(['classifier-eval'], { io, configFile: cfg });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('No content log');
  });
});
