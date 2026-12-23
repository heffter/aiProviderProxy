/**
 * `aipp tokemetry`: exporter status and the backfill of past usage.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { join } from 'node:path';
import { configHome, redactError } from '../../config/index.js';
import {
  TokemetryOutbox,
  exporterHealth,
  planBackfill,
  formatExporterHealth,
} from '../../integrations/tokemetry/index.js';
import { dataFile, DATA_FILES } from '../../ops/index.js';
import { type CliIO, type CliDeps } from '../shared.js';
import { flagValue, hasFlag } from '../args.js';

export function cmdTokemetry(
  args: string[],
  io: CliIO,
  deps: CliDeps,
): number | Promise<number> {
  const sub = args[0];
  if (sub === 'backfill') {
    return cmdTokemetryBackfill(args.slice(1), io, deps);
  }
  if (sub !== 'status' && sub !== 'dlq' && sub !== 'redrive') {
    io.err('usage: aipp tokemetry status|dlq|redrive|backfill');
    return 2;
  }
  const outbox =
    deps.openTokemetryOutbox?.() ??
    new TokemetryOutbox({ path: join(configHome(), 'tokemetry-outbox.db') });
  try {
    if (sub === 'status') {
      io.out(formatExporterHealth(exporterHealth(outbox)));
    } else if (sub === 'redrive') {
      // Task 103: dead rows go back in the queue; the running gateway's
      // exporter sends them. A dry run (the default) only reports.
      const summary = outbox.deadSummary();
      const total = summary.reduce((n, row) => n + row.count, 0);
      io.out(`${total} dead-lettered event(s)`);
      for (const row of summary.slice(0, 20)) {
        io.out(`  ${String(row.count).padStart(5)}  ${row.error}`);
      }
      if (total === 0) {
        return 0;
      }
      if (!hasFlag(args, '--apply')) {
        io.out('dry run: nothing changed; add --apply to queue them again');
        return 0;
      }
      const revived = outbox.redrive();
      io.out(
        `queued ${revived} event(s) again; the gateway exports them when ` +
          'integrations.tokemetry.enabled is true (aipp tokemetry status)',
      );
    } else {
      const dead = outbox.deadLetters();
      io.out(`${dead.length} dead-lettered event(s)`);
      for (const row of dead.slice(0, 50)) {
        io.out(`  ${row.event_id}  ${row.last_error ?? ''}`);
      }
    }
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  } finally {
    if (!deps.openTokemetryOutbox) {
      outbox.close();
    }
  }
}

/**
 * `aipp tokemetry backfill` (Task 91): rebuild the requests Tokemetry never
 * received from history.jsonl and queue them in the outbox, where the running
 * gateway's exporter sends them. A dry run (the default) only reports.
 */
async function cmdTokemetryBackfill(
  args: string[],
  io: CliIO,
  deps: CliDeps,
): Promise<number> {
  const bound = (flag: string): number | undefined | null => {
    const raw = flagValue(args, flag);
    if (raw === undefined) {
      return undefined;
    }
    const at = Date.parse(raw);
    return Number.isNaN(at) ? null : at;
  };
  const since = bound('--since');
  const until = bound('--until');
  if (since === null || until === null) {
    io.err('error: --since and --until take an ISO date or time');
    return 2;
  }
  const apply = hasFlag(args, '--apply');
  const historyPath =
    flagValue(args, '--history') ?? dataFile(DATA_FILES.history);
  const outbox =
    deps.openTokemetryOutbox?.() ??
    new TokemetryOutbox({ path: join(configHome(), 'tokemetry-outbox.db') });
  try {
    const plan = await planBackfill(historyPath, {
      since,
      until,
      queuedLogicalIds: outbox.queuedLogicalIds(),
    });
    const s = plan.skipped;
    io.out(
      `${plan.events.length} request(s) to backfill; skipped: ` +
        `${s.subscription} subscription (the collector reports them), ` +
        `${s.alreadyQueued} already queued, ${s.outOfRange} out of range, ` +
        `${s.unreadable} unreadable`,
    );
    for (const [model, n] of [...plan.byModel].sort((a, b) => b[1] - a[1])) {
      io.out(`  ${String(n).padStart(5)}  ${model}`);
    }
    if (!apply) {
      io.out('dry run: nothing queued; add --apply to queue them');
      return 0;
    }
    for (const event of plan.events) {
      outbox.enqueue(event);
    }
    io.out(
      `queued ${plan.events.length}; the gateway exports them when ` +
        'integrations.tokemetry.enabled is true (aipp tokemetry status)',
    );
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  } finally {
    if (!deps.openTokemetryOutbox) {
      outbox.close();
    }
  }
}
