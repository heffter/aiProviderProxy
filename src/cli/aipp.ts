#!/usr/bin/env node
/**
 * aipp CLI executable entrypoint (epic AIPP-2, subtask 2.6).
 *
 * Thin wrapper that runs the command router and exits with its code. All logic
 * lives in {@link runCli} so it can be tested without spawning a process.
 *
 * One command does not go through the router: `aipp statusline` (Task 116)
 * is run again and again by the tool that shows it, and loading the whole
 * CLI costs well over a second. Its module is loaded alone.
 */

import { fastCommand } from './fast.js';

const argv = process.argv.slice(2);

async function main(): Promise<number> {
  const fast = fastCommand(argv);
  if (fast) {
    return fast();
  }
  const { runCli } = await import('./cli.js');
  return runCli(argv);
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(
      `fatal: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
