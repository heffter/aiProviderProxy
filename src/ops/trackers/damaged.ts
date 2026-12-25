/**
 * What to do with a state file that cannot be read (Task 143).
 *
 * The gateway starts without it, but the next write would replace it, and with
 * it the only trace of what was recorded. It is moved aside, and the owner is
 * told: a spending cap has just started from zero.
 */

import { existsSync, renameSync } from 'node:fs';

/** Move a damaged file aside. Returns the message for the owner. */
export function setAside(
  file: string,
  lost: string,
  now: number = Date.now(),
): string {
  const kept = `${file}.damaged-${now}`;
  let where = 'it could not be moved aside';
  try {
    if (existsSync(file)) {
      renameSync(file, kept);
      where = `kept as ${kept}`;
    }
  } catch {
    // Reported below: the message says that it was not kept.
  }
  return `${file} is damaged; ${where}. ${lost}`;
}
