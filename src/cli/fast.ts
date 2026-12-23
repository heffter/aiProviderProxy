/**
 * Commands that are run without loading the rest of the CLI (Task 116).
 *
 * Kept apart from the entry file so it can be tested: the entry file runs
 * and exits the process when it is imported.
 */

import { configPath } from '../config/home.js';

/** The commands that have a fast path. */
export const FAST_COMMANDS: readonly string[] = ['statusline'];

/**
 * The runner for a command line that has a fast path, or undefined when
 * the command router must handle it. The router knows these commands too,
 * so the result is the same either way; only the start-up time differs.
 */
export function fastCommand(
  argv: readonly string[],
): (() => Promise<number>) | undefined {
  if (argv[0] !== 'statusline') {
    return undefined;
  }
  return async () => {
    const { cmdStatusline } = await import('./commands/statusline.js');
    return cmdStatusline(
      argv.slice(1),
      {
        out: (line) => process.stdout.write(`${line}\n`),
        err: (line) => process.stderr.write(`${line}\n`),
      },
      configPath(),
    );
  };
}
