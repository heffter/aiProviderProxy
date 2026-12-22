/**
 * Content-log retention and permissions (epic AIPP-11, subtask 11.6;
 * NFR-PRIV-003, decision D-006).
 *
 * The history log (history.jsonl) may contain full prompts and responses when
 * content logging is on. This module enforces the retention window and entry
 * cap from config and restricts the file to owner-only where the platform
 * supports it, so locally-stored content does not accumulate unbounded or stay
 * world-readable.
 *
 * Task 85: the log is read as a stream, line by line. It once grew past
 * 512 MB, the longest string V8 can hold, and the old whole-file read then
 * failed silently, so retention stopped. A byte cap (`maxBytes`) drops the
 * stored content of the oldest entries first and keeps their metadata, which
 * `aipp savings`, the dashboard and the budget history read.
 */

import {
  createReadStream,
  createWriteStream,
  existsSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { Readable } from 'node:stream';
import { restrictToUser } from '../../config/security.js';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';

/**
 * Share of `maxBytes` the prune strips down to once the log is past the
 * cap (Task 85 review): headroom so the next interval does not cross it.
 */
export const PRUNE_TARGET_RATIO = 0.9;

/** Retention policy for the history log. */
export interface RetentionPolicy {
  /** Maximum age of a retained entry, in days. */
  retentionDays: number;
  /** Maximum number of retained entries (newest kept). */
  maxEntries: number;
  /**
   * Maximum size of the log in bytes (Task 85). Past it, the stored content
   * of the oldest entries is dropped, keeping their metadata. Unset: no cap.
   */
  maxBytes?: number;
}

/** Outcome of a prune pass. */
export interface PruneResult {
  kept: number;
  pruned: number;
  /** Entries whose stored content was dropped to meet `maxBytes`. */
  contentDropped: number;
  /** Size of the log after the pass, in bytes. */
  bytes: number;
}

/** What the first pass learns about one line. */
interface LineInfo {
  /** Epoch millis, or undefined when the entry is undated or unparseable. */
  at?: number;
  valid: boolean;
  /** Bytes of the line with its newline. */
  bytes: number;
  /** Bytes the line would lose without its `content` field. */
  contentBytes: number;
}

/** Each non-empty line of a file, in order, read as a stream. */
async function* readLines(path: string): AsyncGenerator<string> {
  const lines = createInterface({
    input: createReadStream(path, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    const raw = line.trim();
    if (raw) {
      yield raw;
    }
  }
}

function withoutContent(parsed: Record<string, unknown>): string {
  const { content: _content, ...rest } = parsed;
  return JSON.stringify({ ...rest, contentDropped: true });
}

/**
 * Prune the history log to the retention policy: drop entries older than
 * `retentionDays`, keep at most `maxEntries` (newest), and, past `maxBytes`,
 * drop the stored content of the oldest kept entries. The file is read and
 * written as streams, rewritten atomically (temp + rename) and re-restricted
 * to owner-only. Missing files and unparseable lines are handled gracefully
 * (a bad line is dropped, not fatal).
 */
export async function pruneHistory(
  path: string,
  policy: RetentionPolicy,
  now: number = Date.now(),
): Promise<PruneResult> {
  if (!existsSync(path)) {
    return { kept: 0, pruned: 0, contentDropped: 0, bytes: 0 };
  }
  // Pass 1: date and size every line; nothing is held but these numbers.
  const infos: LineInfo[] = [];
  for await (const raw of readLines(path)) {
    const bytes = Buffer.byteLength(raw) + 1;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const t =
        typeof parsed.timestamp === 'string'
          ? Date.parse(parsed.timestamp)
          : Number.NaN;
      infos.push({
        ...(Number.isNaN(t) ? {} : { at: t }),
        valid: true,
        bytes,
        contentBytes:
          parsed.content === undefined
            ? 0
            : bytes - Buffer.byteLength(withoutContent(parsed)) - 1,
      });
    } catch {
      infos.push({ valid: false, bytes, contentBytes: 0 });
    }
  }

  // Which lines survive: valid, within the window (undated ones cannot be
  // aged out), and among the newest maxEntries (appended in order).
  const cutoff = now - policy.retentionDays * 24 * 60 * 60 * 1000;
  const surviving = infos
    .map((info, i) => ({ info, i }))
    .filter(
      ({ info }) => info.valid && (info.at === undefined || info.at >= cutoff),
    );
  const kept =
    surviving.length > policy.maxEntries
      ? surviving.slice(surviving.length - policy.maxEntries)
      : surviving;
  const keep = new Set(kept.map((k) => k.i));

  // Past the byte cap, drop content from the oldest kept entries first,
  // down to PRUNE_TARGET_RATIO of the cap: stopping exactly at the cap would
  // put the next interval's entries over it again and rewrite the whole
  // file every interval.
  const strip = new Set<number>();
  let total = kept.reduce((sum, k) => sum + k.info.bytes, 0);
  if (policy.maxBytes !== undefined && total > policy.maxBytes) {
    const target = policy.maxBytes * PRUNE_TARGET_RATIO;
    for (const { info, i } of kept) {
      if (total <= target) break;
      if (info.contentBytes > 0) {
        strip.add(i);
        total -= info.contentBytes;
      }
    }
  }

  // Nothing to drop: leave the file alone. With the target ratio above, a log
  // at the cap is rewritten about once per 10% of the cap of new entries,
  // not every interval.
  if (kept.length === infos.length && strip.size === 0) {
    restrictOwnerOnly(path);
    return {
      kept: kept.length,
      pruned: 0,
      contentDropped: 0,
      bytes: statSync(path).size,
    };
  }

  // Pass 2: write the survivors to a temp file, then swap it in.
  const tmp = `${path}.tmp`;
  async function* survivors(): AsyncGenerator<string> {
    let i = 0;
    for await (const raw of readLines(path)) {
      const index = i++;
      if (!keep.has(index)) continue;
      yield `${
        strip.has(index)
          ? withoutContent(JSON.parse(raw) as Record<string, unknown>)
          : raw
      }\n`;
    }
  }
  // pipeline() rejects on an error at either end (a full disk, a locked
  // temp file), so a failed prune throws to the caller and leaves the log
  // as it was, instead of an unhandled stream error ending the process.
  try {
    await pipeline(
      Readable.from(survivors()),
      // Owner-only from the first byte: the temp file holds the same
      // prompts and responses as the log it replaces.
      createWriteStream(tmp, { encoding: 'utf8', mode: 0o600 }),
    );
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort: the prune's own error is the one to report.
    }
    throw err;
  }
  restrictOwnerOnly(path);

  return {
    kept: kept.length,
    pruned: infos.length - kept.length,
    contentDropped: strip.size,
    bytes: statSync(path).size,
  };
}

/**
 * Restrict a file to the current user: mode 0600 on POSIX, a single-grant
 * access-control list on Windows (Task 95; before, this was a `chmod`, which
 * does nothing useful on Windows).
 *
 * @returns true if the restriction was applied.
 */
export function restrictOwnerOnly(path: string): boolean {
  return restrictToUser(path);
}
