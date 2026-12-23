/**
 * Which argument lists each strict command refuses (Task 114).
 *
 * Written against the hand-rolled loops before they were replaced by the
 * shared parser in `src/cli/args.ts`, and unchanged since: a difference
 * here is a change in what the CLI accepts.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliIO } from '../../src/cli/cli.js';

function capture(): { io: CliIO; err: string[] } {
  const err: string[] = [];
  return { io: { out: () => undefined, err: (l) => err.push(l) }, err };
}

/** Whether the command answered with its usage line and exit code 2. */
async function refused(argv: string[]): Promise<boolean> {
  const { io, err } = capture();
  const code = await runCli(argv, { io });
  const usage = err.some((line) => line.startsWith('usage:'));
  // The two always go together; a mismatch is itself a failure.
  expect(usage, `${argv.join(' ')} -> ${code}: ${err.join(' | ')}`).toBe(
    code === 2,
  );
  return usage;
}

const REFUSED: string[][] = [
  ['savings', '--days'],
  ['savings', '--days', '0'],
  ['savings', '--top', 'x'],
  ['savings', '--top', '1.5'],
  ['savings', 'extra'],
  ['savings', '-x'],
  ['savings', '--unknown'],
  ['overflow', '--json', '--json'],
  ['overflow', 'x'],
  ['overflow', '--days', '3'],
  ['budget'],
  ['budget', 'bogus'],
  ['budget', 'status', 'extra'],
  ['budget', 'status', '--unknown'],
  ['budget', 'release'],
  ['budget', 'release', 'id1'],
  ['budget', 'release', 'id1', '--reason'],
  ['budget', 'release', 'id1', '--reason', 'r', '--actual', '-1'],
  ['budget', 'release', 'id1', '--reason', 'r', '--actual', 'abc'],
  ['budget', 'release', 'id1', '--reason', 'r', '--actual'],
  ['budget', 'release', '--reason', 'x'],
  ['budget', 'release', 'id1', 'id2', '--reason', 'r'],
  ['proxy'],
  ['proxy', 'bogus'],
  ['proxy', 'init', 'foo'],
  ['proxy', 'init', '--rotate', '--force'],
  ['proxy', 'status', '--rotate'],
  ['connect'],
  ['connect', 'claude', 'foo'],
  ['connect', 'codex', '--project'],
  ['connect', 'codex', '--key-env'],
  ['connect', 'codex', '--key-env', 'not a name'],
  ['connect', 'codex', '--key-env', 'A"B'],
  ['connect', 'claude', '--key-env', 'AIPP_KEY'],
  ['disconnect', 'codex', '--key-env', 'AIPP_KEY'],
  ['connect', 'codex', '--base-url'],
  ['connect', '--project'],
  ['connect', '--status', 'x'],
  ['disconnect', 'claude', '--base-url'],
  ['disconnect', '--status'],
  ['policy', 'explain'],
  ['policy', 'explain', 'm1', 'm2'],
  ['policy', 'explain', 'm', '--surface', 'bogus'],
  ['policy', 'explain', 'm', '--surface'],
  ['policy', 'explain', 'm', '--header', 'novalue'],
  ['policy', 'explain', 'm', '--header'],
  ['policy', 'explain', 'm', '--prompt'],
  ['policy', 'explain', 'm', '--body'],
  ['policy', 'explain', 'm', '--foo'],
  ['policy', 'explain', '--prompt', 'only a prompt'],
];

const ACCEPTED: string[][] = [
  ['savings'],
  ['savings', '--json'],
  ['savings', '--json', '--json', '--days', '3', '--days', '5', '--top', '2'],
  ['overflow'],
  ['overflow', '--json'],
  ['budget', 'status'],
  // Status ignores these two options, and takes them even without a value.
  ['budget', 'status', '--reason'],
  ['budget', 'status', '--actual'],
  ['budget', 'status', '--reason', 'r', '--actual', 'abc'],
  ['budget', 'release', 'nope', '--reason', 'x'],
  ['budget', 'release', 'nope', '--reason', 'x', '--actual', '0'],
  ['budget', 'release', 'nope', '--actual', '1.5', '--reason', '--odd'],
  ['policy', 'explain', 'claude-sonnet-4-5'],
  [
    'policy',
    'explain',
    'claude-sonnet-4-5',
    '--surface',
    'chat',
    '--prompt',
    '--a prompt that looks like an option',
    '--header',
    'x-a=b=c',
    '--header',
    'x-b=1',
  ],
  // A single dash is not an option here: it is taken as the model name.
  ['policy', 'explain', '-m'],
  ['policy', 'explain', '--surface', 'responses', 'gpt-4o'],
];

describe('strict CLI commands', () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-args-'));
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(REFUSED.map((argv) => [argv.join(' '), argv] as const))(
    'refuses: aipp %s',
    async (_name, argv) => {
      expect(await refused([...argv])).toBe(true);
    },
  );

  it.each(ACCEPTED.map((argv) => [argv.join(' '), argv] as const))(
    'accepts: aipp %s',
    async (_name, argv) => {
      expect(await refused([...argv])).toBe(false);
    },
  );
});
