/**
 * Dashboard data builders (epic AIPP-11, subtask 11.1; FR-IDENT-006).
 *
 * Assemble the local dashboard's API payloads from the history log, the budget
 * ledger, and the Tokemetry exporter health. Request and response CONTENT is
 * included only when content logging is enabled; with it off, runs carry
 * metadata and token counts only (NFR-PRIV-003).
 *
 * Task 84: the history log is never read whole. With content logging on, every
 * entry carries the full request, so a few days of agent sessions reach
 * gigabytes -- past V8's maximum string length (~512 MiB), where
 * `readFileSync(path, 'utf8')` throws ERR_STRING_TOO_LONG after seconds of
 * blocking the event loop. The log is read in byte chunks instead, lines are
 * split on the newline byte (a multi-byte character can never contain 0x0A,
 * so splitting the Buffer is UTF-8 safe), and reads are asynchronous so a large
 * scan does not stall inference traffic.
 */

import { existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { HistoryEntry } from '../trackers/history-sink.js';

/** Bytes read per chunk while scanning the history log. */
export const HISTORY_CHUNK_BYTES = 1024 * 1024;

const NEWLINE = 0x0a;

/** Options shared by the history readers. */
export interface HistoryReadOptions {
  /** Bytes per read; tests pass a tiny value to exercise chunk boundaries. */
  chunkBytes?: number;
  /**
   * Drop each entry's `content` while reading. Callers that only need
   * metadata (reports, summaries) set this so a multi-gigabyte log is not
   * held in memory as request transcripts.
   */
  dropContent?: boolean;
  /**
   * Stop at the first entry older than this time, epoch ms (Task 118). The
   * log is in time order, so nothing before it is read.
   */
  since?: number;
}

/** Where an entry's content starts; the history sink always writes it last. */
const CONTENT_MARKER = Buffer.from(',"content":', 'utf8');

/**
 * Parse only the metadata in front of an entry's content: a line can be
 * hundreds of kilobytes of transcript, and parsing it whole just to discard it
 * made the first summary of a gigabyte log take half a minute. The marker
 * cannot occur inside a JSON string (its quote would be escaped), so a cut at
 * its first occurrence either closes the top-level object -- valid JSON -- or
 * lands inside a nested value and fails to parse; on failure the caller falls
 * back to the full parse.
 */
function parseHead(line: Buffer): HistoryEntry | undefined {
  const cut = line.indexOf(CONTENT_MARKER);
  if (cut < 0) {
    return undefined;
  }
  try {
    const head = JSON.parse(
      `${line.subarray(0, cut).toString('utf8')}}`,
    ) as HistoryEntry;
    return typeof head.id === 'string' ? head : undefined;
  } catch {
    return undefined;
  }
}

function parseLine(
  line: Buffer,
  dropContent: boolean,
): HistoryEntry | undefined {
  if (dropContent) {
    const head = parseHead(line);
    if (head) {
      return head;
    }
  }
  const text = line.toString('utf8').trim();
  if (!text) {
    return undefined;
  }
  try {
    const entry = JSON.parse(text) as HistoryEntry;
    if (dropContent && 'content' in entry) {
      const { content: _content, ...rest } = entry;
      void _content;
      return rest as HistoryEntry;
    }
    return entry;
  } catch {
    // A corrupt line is skipped, as before.
    return undefined;
  }
}

/**
 * Visit the log's lines newest-first, reading backwards from the end. The
 * visitor returns false to stop early, so a "latest N" read touches only the
 * tail of the file.
 */
export async function scanBackward(
  path: string,
  visit: (line: Buffer) => boolean,
  chunkBytes: number,
): Promise<void> {
  const handle = await open(path, 'r');
  try {
    let position = (await handle.stat()).size;
    // Bytes after the last newline seen so far: the end of a line whose start
    // is still further back in the file.
    let carry: Buffer = Buffer.alloc(0);
    while (position > 0) {
      const size = Math.min(chunkBytes, position);
      position -= size;
      const chunk = Buffer.alloc(size);
      await handle.read(chunk, 0, size, position);
      const data = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      let end = data.length;
      for (let i = data.length - 1; i >= 0; i -= 1) {
        if (data[i] === NEWLINE) {
          if (end > i + 1 && !visit(data.subarray(i + 1, end))) {
            return;
          }
          end = i;
        }
      }
      // A copy, so the chunk it came from can be collected.
      carry = Buffer.from(data.subarray(0, end));
    }
    if (carry.length > 0) {
      visit(carry);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Visit complete lines oldest-first from byte `from`. A trailing line without
 * its newline may still be being written, so it is left unread; the returned
 * offset points at its start for the next call.
 */
async function scanForward(
  path: string,
  from: number,
  visit: (line: Buffer) => void,
  chunkBytes: number,
): Promise<number> {
  const handle = await open(path, 'r');
  try {
    const size = (await handle.stat()).size;
    let position = from;
    let consumed = from;
    let carry: Buffer = Buffer.alloc(0);
    while (position < size) {
      const length = Math.min(chunkBytes, size - position);
      const chunk = Buffer.alloc(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      if (bytesRead === 0) {
        break;
      }
      position += bytesRead;
      const data =
        carry.length > 0
          ? Buffer.concat([carry, chunk.subarray(0, bytesRead)])
          : chunk.subarray(0, bytesRead);
      let start = 0;
      for (let i = 0; i < data.length; i += 1) {
        if (data[i] === NEWLINE) {
          if (i > start) {
            visit(data.subarray(start, i));
          }
          consumed += i + 1 - start;
          start = i + 1;
        }
      }
      carry = Buffer.from(data.subarray(start));
    }
    return consumed;
  } finally {
    await handle.close();
  }
}

/** Read up to `limit` most-recent history entries (newest first). */
export async function readHistory(
  path: string,
  limit = 100,
  options: HistoryReadOptions = {},
): Promise<HistoryEntry[]> {
  if (!existsSync(path) || limit <= 0) {
    return [];
  }
  const dropContent = options.dropContent ?? false;
  const entries: HistoryEntry[] = [];
  await scanBackward(
    path,
    (line) => {
      const entry = parseLine(line, dropContent);
      if (entry) {
        if (
          options.since !== undefined &&
          Date.parse(entry.timestamp) < options.since
        ) {
          return false;
        }
        entries.push(entry);
      }
      return entries.length < limit;
    },
    options.chunkBytes ?? HISTORY_CHUNK_BYTES,
  );
  return entries;
}

/**
 * Strip request/response content from a run unless content logging is on. The
 * returned object is a copy; the on-disk entry is untouched.
 */
export function gateContent(
  entry: HistoryEntry,
  contentLogEnabled: boolean,
): HistoryEntry {
  if (contentLogEnabled) {
    return entry;
  }
  const { content: _content, ...rest } = entry;
  void _content;
  return rest as HistoryEntry;
}

/** A run in a list view: gated content applied. */
export async function listRuns(
  path: string,
  contentLogEnabled: boolean,
  limit = 100,
  options: Omit<HistoryReadOptions, 'dropContent'> = {},
): Promise<HistoryEntry[]> {
  const runs = await readHistory(path, limit, {
    ...options,
    dropContent: !contentLogEnabled,
  });
  return runs.map((e) => gateContent(e, contentLogEnabled));
}

/**
 * A single run by id, with gated content, or undefined. Scans newest-first and
 * stops at the match; ids are parsed only from lines that mention them.
 */
export async function getRun(
  path: string,
  id: string,
  contentLogEnabled: boolean,
  options: Omit<HistoryReadOptions, 'dropContent'> = {},
): Promise<HistoryEntry | undefined> {
  if (!existsSync(path)) {
    return undefined;
  }
  const needle = Buffer.from(JSON.stringify(id), 'utf8');
  let found: HistoryEntry | undefined;
  await scanBackward(
    path,
    (line) => {
      if (!line.includes(needle)) {
        return true;
      }
      const entry = parseLine(line, !contentLogEnabled);
      if (entry?.id === id) {
        found = entry;
        return false;
      }
      return true;
    },
    options.chunkBytes ?? HISTORY_CHUNK_BYTES,
  );
  return found ? gateContent(found, contentLogEnabled) : undefined;
}

/** Aggregate dashboard summary. */
export interface DashboardSummary {
  totalRequests: number;
  successRate: number;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  /** Requests whose usage is unknown (Task 32); excluded from the totals. */
  uncertainUsageRequests: number;
  /**
   * Paid requests without a known cost (Task 146). The total is at least what
   * was spent when there are any. Attempts that another one replaced are not in
   * this log; the budget counts them.
   */
  unpricedRequests: number;
  byProvider: Record<string, { requests: number; costUsd: number }>;
  byAgent: Record<string, { requests: number; costUsd: number }>;
  /** Per local key label (Task 122); requests without a key are not in it. */
  byClientKey: Record<string, { requests: number; costUsd: number }>;
}

function emptySummary(): DashboardSummary {
  return {
    totalRequests: 0,
    successRate: 0,
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    uncertainUsageRequests: 0,
    unpricedRequests: 0,
    byProvider: {},
    byAgent: {},
    byClientKey: {},
  };
}

/**
 * Incremental history summary (Task 84). The history log is append-only, so
 * the summary is folded forward from the byte offset reached last time: the
 * first call scans the whole log once, later calls read only what was
 * appended. A log that shrank or was replaced (rotation, manual truncation) is
 * re-scanned from the start. Concurrent callers share one in-flight scan.
 *
 * Every entry in the log is counted (the former whole-file reader capped the
 * summary at the newest 100000 entries only because it held them all in
 * memory).
 */
export class HistorySummarizer {
  private offset = 0;
  private identity: { ino: number; dev: number } | undefined;
  private summary = emptySummary();
  private successes = 0;
  private inFlight: Promise<DashboardSummary> | undefined;

  /**
   * @param path The history log.
   * @param chunkBytes Bytes per read; tests pass a tiny value.
   */
  constructor(
    private readonly path: string,
    private readonly chunkBytes = HISTORY_CHUNK_BYTES,
    /** Providers that cost nothing (`budget.unpriced.freeProviders`). */
    private readonly freeProviders: readonly string[] = [],
  ) {}

  /** The summary of every complete entry currently in the log. */
  read(): Promise<DashboardSummary> {
    this.inFlight ??= this.refresh().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private reset(): void {
    this.offset = 0;
    this.summary = emptySummary();
    this.successes = 0;
  }

  private async refresh(): Promise<DashboardSummary> {
    if (!existsSync(this.path)) {
      this.reset();
      this.identity = undefined;
      return this.snapshot();
    }
    const info = await stat(this.path);
    const replaced =
      this.identity !== undefined &&
      (this.identity.ino !== info.ino || this.identity.dev !== info.dev);
    if (replaced || info.size < this.offset) {
      this.reset();
    }
    this.identity = { ino: info.ino, dev: info.dev };
    this.offset = await scanForward(
      this.path,
      this.offset,
      (line) => {
        const entry = parseLine(line, true);
        if (entry) {
          this.add(entry);
        }
      },
      this.chunkBytes,
    );
    return this.snapshot();
  }

  private add(e: HistoryEntry): void {
    const s = this.summary;
    s.totalRequests += 1;
    if (e.success) {
      this.successes += 1;
    }
    const cost = e.costEstimateUsd ?? 0;
    s.totalCostUsd += cost;
    if (
      e.costEstimateUsd === undefined &&
      (e.credentialClass === 'configured' || e.credentialClass === 'client') &&
      !this.freeProviders.includes(e.provider) &&
      // Unknown usage counts; none at all (refused, a cache hit) cost nothing.
      (e.inputTokens !== 0 || e.outputTokens !== 0)
    ) {
      s.unpricedRequests += 1;
    }
    // Unknown usage (null) is counted, never summed as zero. Entries written
    // before Task 32 always carry numbers.
    if (e.inputTokens === null || e.outputTokens === null) {
      s.uncertainUsageRequests += 1;
    } else {
      s.totalInputTokens += e.inputTokens;
      s.totalOutputTokens += e.outputTokens;
    }

    const p = (s.byProvider[e.provider] ??= { requests: 0, costUsd: 0 });
    p.requests += 1;
    p.costUsd += cost;

    if (e.agentId) {
      const a = (s.byAgent[e.agentId] ??= { requests: 0, costUsd: 0 });
      a.requests += 1;
      a.costUsd += cost;
    }
    if (e.clientKey) {
      const k = (s.byClientKey[e.clientKey] ??= { requests: 0, costUsd: 0 });
      k.requests += 1;
      k.costUsd += cost;
    }
  }

  /** A copy, so a caller cannot mutate the running totals. */
  private snapshot(): DashboardSummary {
    const s = this.summary;
    return {
      ...s,
      successRate: s.totalRequests > 0 ? this.successes / s.totalRequests : 0,
      byProvider: Object.fromEntries(
        Object.entries(s.byProvider).map(([k, v]) => [k, { ...v }]),
      ),
      byAgent: Object.fromEntries(
        Object.entries(s.byAgent).map(([k, v]) => [k, { ...v }]),
      ),
      byClientKey: Object.fromEntries(
        Object.entries(s.byClientKey).map(([k, v]) => [k, { ...v }]),
      ),
    };
  }
}

/** Build the cost/usage/provider/agent summary from the whole history log. */
export function summarize(
  path: string,
  chunkBytes = HISTORY_CHUNK_BYTES,
): Promise<DashboardSummary> {
  return new HistorySummarizer(path, chunkBytes).read();
}
