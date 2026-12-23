/** `aipp statusline` end to end, and its fast start (Task 116). */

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
import { dirname, join, resolve } from 'node:path';
import { runCli } from '../../src/cli/cli.js';
import { fastCommand, FAST_COMMANDS } from '../../src/cli/fast.js';
import { dataFile } from '../../src/ops/trackers/paths.js';
import { monthKey } from '../../src/routing/overflow.js';

const NOW = new Date('2026-12-23T12:00:00Z');
const H = 3_600_000;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) },
    out,
    err,
  };
}

describe('aipp statusline', () => {
  let dir: string;
  let savedHome: string | undefined;
  let savedConfig: string | undefined;
  const put = (name: string, text: string) => {
    const file = dataFile(name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const run = async (args: string[] = []) => {
    const c = capture();
    const code = await runCli(['statusline', ...args], {
      io: c.io,
      now: () => NOW,
    });
    return { code, ...c };
  };
  const windows = () =>
    put(
      'subscription-windows.json',
      JSON.stringify({
        snapshots: [
          {
            account: 'a',
            observedAt: NOW.getTime(),
            windows: [
              {
                window: '7d',
                utilization: 0.19,
                resetsAt: NOW.getTime() + 10 * H,
              },
            ],
          },
          {
            account: 'c',
            provider: 'openai',
            observedAt: NOW.getTime(),
            windows: [
              {
                window: '5h',
                utilization: 0.1,
                resetsAt: NOW.getTime() + 2 * H,
              },
            ],
          },
        ],
        fired: [],
      }),
    );
  const history = (provider: string, routedModel: string) =>
    put(
      'history.jsonl',
      `${JSON.stringify({ schemaVersion: 2, id: 'old', timestamp: '2026-12-23T11:00:00Z', provider: 'anthropic', requestedModel: 'x', routedModel: 'older-model', nativeModel: 'x', outcome: 'success', success: true, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, latencyMs: 1 })}\n` +
        `${JSON.stringify({ schemaVersion: 2, id: 'new', timestamp: '2026-12-23T11:59:00Z', provider, requestedModel: 'x', routedModel, nativeModel: 'x', outcome: 'success', success: true, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, latencyMs: 1 })}\n`,
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-statusline-'));
    savedHome = process.env.AIPP_HOME;
    savedConfig = process.env.AIPP_CONFIG_PATH;
    process.env.AIPP_HOME = dir;
    delete process.env.AIPP_CONFIG_PATH;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    if (savedConfig !== undefined) process.env.AIPP_CONFIG_PATH = savedConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  it('prints one line and exits 0 with no data at all', async () => {
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toEqual(['aipp windows: no reading']);
    expect(r.err).toEqual([]);
  });

  it('shows the windows, the model of the newest request and the overflow spend', async () => {
    windows();
    history('anthropic', 'claude-opus-5-5');
    put(
      'overflow-spend.json',
      JSON.stringify({
        months: { [monthKey(NOW.getTime())]: 1.2, '2026-11': 9 },
      }),
    );
    const r = await run();
    expect(r.out).toEqual([
      'aipp 7d 19% (resets 10h 0m) | -> claude-opus-5-5 | overflow $1.20/$60.00 mo',
    ]);
  });

  it('takes the cap from the configuration file', async () => {
    put('overflow-spend.json', JSON.stringify({ months: {} }));
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ routing: { dynamic: { overflowMonthlyUsd: 25 } } }),
    );
    expect((await run()).out).toEqual([
      'aipp windows: no reading | overflow $0.00/$25.00 mo',
    ]);
  });

  it('leaves the cap out when the configuration file cannot be read', async () => {
    put('overflow-spend.json', JSON.stringify({ months: {} }));
    writeFileSync(join(dir, 'config.json'), '{ not json');
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toEqual(['aipp windows: no reading | overflow $0.00 mo']);
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ routing: { dynamic: { overflowMonthlyUsd: 'many' } } }),
    );
    expect((await run()).out).toEqual([
      'aipp windows: no reading | overflow $0.00 mo',
    ]);
  });

  it('shows another plan with --provider', async () => {
    windows();
    history('anthropic', 'claude-opus-5-5');
    expect((await run(['--provider', 'openai'])).out).toEqual([
      'aipp 5h 10% (resets 2h 0m) | -> anthropic/claude-opus-5-5',
    ]);
  });

  it('still prints a line when its files are damaged', async () => {
    put('subscription-windows.json', '{ torn');
    put('history.jsonl', 'not json\n');
    put('overflow-spend.json', '[[[');
    const r = await run();
    expect(r.code).toBe(0);
    expect(r.out).toEqual(['aipp windows: no reading']);
    expect(r.err).toEqual([]);
  });

  it('refuses an option it does not know', async () => {
    const r = await run(['--nope']);
    expect(r.code).toBe(2);
    expect(r.err.join('\n')).toContain('usage: aipp statusline');
  });

  it('writes nothing', async () => {
    await run();
    expect(existsSync(dataFile('history.jsonl'))).toBe(false);
    expect(existsSync(join(dir, 'config.json'))).toBe(false);
  });
});

describe('the fast path of the entry file', () => {
  it('exists for statusline only', () => {
    expect(FAST_COMMANDS).toEqual(['statusline']);
    expect(fastCommand(['statusline'])).toBeTypeOf('function');
    expect(fastCommand(['statusline', '--provider', 'openai'])).toBeTypeOf(
      'function',
    );
    for (const argv of [[], ['doctor'], ['quota', 'statusline'], ['--help']]) {
      expect(fastCommand(argv)).toBeUndefined();
    }
  });

  /**
   * Every module a file loads when it runs: its own imports and theirs.
   * `import type` lines are erased by the compiler and do not count; an
   * `await import()` counts, since it loads when it is reached.
   */
  function loaded(entry: string): {
    files: Set<string>;
    packages: Set<string>;
  } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const queue = [resolve(entry)];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (files.has(file)) {
        continue;
      }
      files.add(file);
      const text = readFileSync(file, 'utf8');
      const specifiers = [
        ...text.matchAll(
          /^(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?'([^']+)'/gm,
        ),
        ...text.matchAll(/import\(\s*'([^']+)'\s*\)/g),
      ].map((m) => m[1]);
      for (const specifier of specifiers) {
        if (specifier.startsWith('.')) {
          queue.push(resolve(dirname(file), specifier.replace(/\.js$/, '.ts')));
        } else {
          packages.add(specifier);
        }
      }
    }
    return { files, packages };
  }

  const slow = (file: string) =>
    /[\\/]config[\\/](schema|loader|index)\.ts$/.test(file) ||
    /[\\/]cli[\\/](cli|shared)\.ts$/.test(file);

  it('keeps the statusline command clear of the schema, the CLI and the database', () => {
    for (const entry of ['src/cli/commands/statusline.ts', 'src/cli/fast.ts']) {
      const { files, packages } = loaded(entry);
      expect([...files].filter(slow), entry).toEqual([]);
      expect(
        [...packages].filter((p) => !p.startsWith('node:')),
        entry,
      ).toEqual([]);
      expect([...packages], entry).not.toContain('node:sqlite');
      // The walk found the real graph, not an empty one.
      expect(files.size).toBeGreaterThan(5);
    }
  });

  it('would notice a slow import (the walk sees the whole CLI from the router)', () => {
    const { files, packages } = loaded('src/cli/cli.ts');
    expect([...files].filter(slow).length).toBeGreaterThan(0);
    expect([...packages]).toContain('zod');
  });
});
