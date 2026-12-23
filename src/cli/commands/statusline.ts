/**
 * `aipp statusline` (Task 116): one line about the subscription windows,
 * the model the last request went to and the overflow spend, for a tool's
 * status line.
 *
 * Read-only and local: it reads three files in the data directory and
 * talks to nothing, not even the gateway, so it works while the gateway
 * is stopped and cannot slow a request. It always exits 0 and prints
 * exactly one line: a status line that shows an error or nothing is worse
 * than one that says less.
 *
 * It must also start fast, because a tool runs it again and again. So
 * this module and everything it imports stay clear of the configuration
 * schema and of the database driver (the schema alone takes about a
 * second to build); the entry file loads this module without the rest of
 * the CLI. A test walks the imports and fails when one of them creeps in.
 */

import { existsSync, readFileSync } from 'node:fs';
import { DEFAULT_OVERFLOW_MONTHLY_USD } from '../../config/defaults.js';
import { dataFile, DATA_FILES } from '../../ops/trackers/paths.js';
import { readHistory } from '../../ops/dashboard/data.js';
import {
  DEFAULT_STATUS_PROVIDER,
  statusLine,
  type OverflowState,
} from '../../ops/statusline/statusline.js';
import {
  readWindowSnapshots,
  WINDOWS_FILE,
} from '../../ops/subscription/windows.js';
import { monthKey, OVERFLOW_SPEND_FILE } from '../../routing/overflow.js';
import { lastValue, parseOptions, present } from '../args.js';
import type { CliDeps, CliIO } from '../shared.js';

/**
 * The monthly overflow cap from the configuration file, read as plain
 * JSON: the full loader would cost the line a second. An absent file or
 * setting means the default; a file that cannot be read means unknown.
 */
function readOverflowCap(file: string): number | undefined {
  if (!existsSync(file)) {
    return DEFAULT_OVERFLOW_MONTHLY_USD;
  }
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    routing?: { dynamic?: { overflowMonthlyUsd?: unknown } };
  };
  const value = parsed.routing?.dynamic?.overflowMonthlyUsd;
  if (value === undefined) {
    return DEFAULT_OVERFLOW_MONTHLY_USD;
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

const STATUSLINE_USAGE = 'usage: aipp statusline [--provider <id>]';

/** What the line says when nothing can be read. */
export const STATUSLINE_UNAVAILABLE = 'aipp status unavailable';

/** The month's overflow spend from its file; undefined when there is none. */
function readOverflowSpend(file: string, now: number): number | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    months?: Record<string, unknown>;
  };
  const value = parsed.months?.[monthKey(now)];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Run a step; a failure means that part of the line is left out. */
function attempt<T>(step: () => T): T | undefined {
  try {
    return step();
  } catch {
    return undefined;
  }
}

/** `aipp statusline [--provider <id>]`. */
export async function cmdStatusline(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps = {},
): Promise<number> {
  const options = parseOptions(args, { values: { '--provider': present } });
  if (!options) {
    io.err(STATUSLINE_USAGE);
    return 2;
  }
  try {
    const now = (deps.now?.() ?? new Date()).getTime();
    const provider =
      lastValue(options, '--provider') ?? DEFAULT_STATUS_PROVIDER;
    const snapshots =
      attempt(() => readWindowSnapshots(dataFile(WINDOWS_FILE))) ?? [];
    const [last] = await readHistory(dataFile(DATA_FILES.history), 1, {
      dropContent: true,
    }).catch(() => []);
    const spentUsd = attempt(() =>
      readOverflowSpend(dataFile(OVERFLOW_SPEND_FILE), now),
    );
    let overflow: OverflowState | undefined;
    if (spentUsd !== undefined) {
      // The cap is in the configuration; a file that does not load only
      // costs the line the cap.
      const capUsd = attempt(() => readOverflowCap(file));
      overflow = { spentUsd, ...(capUsd !== undefined ? { capUsd } : {}) };
    }
    io.out(
      statusLine({
        now,
        snapshots,
        provider,
        ...(last
          ? {
              lastRequest: {
                provider: last.provider,
                routedModel: last.routedModel,
              },
            }
          : {}),
        ...(overflow ? { overflow } : {}),
      }),
    );
  } catch {
    io.out(STATUSLINE_UNAVAILABLE);
  }
  return 0;
}
