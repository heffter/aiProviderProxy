/**
 * Buffered, asynchronous writers for the local log files (Task 113).
 *
 * The history, routing, window-burn and shadow logs each appended to their
 * file synchronously, once per request, and two of them checked or created
 * the directory every time. {@link JsonlLog} collects lines in memory and
 * writes them together, off the event loop, a short time later; the lines
 * of one log stay in order. {@link LatestFile} does the same for a file
 * that is replaced whole. Both are flushed at shutdown.
 *
 * What this costs: lines written in the last flush interval are lost if
 * the process is killed. The interval is `logs.flushIntervalMs`.
 */

import { existsSync } from 'node:fs';
import { appendFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  pruneHistory,
  restrictOwnerOnly,
  type PruneOptions,
  type PruneResult,
  type RetentionPolicy,
} from '../content-log/retention.js';

/** Default time a line waits in memory before it is written, in ms. */
export const DEFAULT_LOG_FLUSH_MS = 250;

/**
 * Default bound on lines held in memory while the file cannot be written
 * (a full disk, a locked file). Past it the oldest lines are dropped.
 */
export const DEFAULT_MAX_BUFFERED_LINES = 10_000;

/** Options for {@link JsonlLog}. */
export interface JsonlLogOptions {
  /** Absolute path of the log file. */
  file: string;
  /** Time a line waits before it is written, in ms. */
  flushIntervalMs?: number;
  /** Restrict a newly created file to its owner (it may hold prompts). */
  ownerOnly?: boolean;
  /** Lines kept in memory while writing fails. */
  maxBufferedLines?: number;
  /**
   * Told once when writing starts to fail and once when lines are dropped;
   * never per line. Omitted: failures are silent, as logging must not
   * fail a request.
   */
  onError?: (message: string) => void;
}

/** One append-only JSON-lines file with a buffered asynchronous writer. */
export class JsonlLog {
  /** Absolute path of the log file. */
  readonly file: string;
  private readonly flushIntervalMs: number;
  private readonly ownerOnly: boolean;
  private readonly maxBufferedLines: number;
  private readonly onError?: (message: string) => void;
  private buffer: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> = Promise.resolve();
  private pruning: Promise<PruneResult> | undefined;
  private dirReady = false;
  private failing = false;

  constructor(options: JsonlLogOptions) {
    this.file = options.file;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_LOG_FLUSH_MS;
    this.ownerOnly = options.ownerOnly ?? false;
    this.maxBufferedLines =
      options.maxBufferedLines ?? DEFAULT_MAX_BUFFERED_LINES;
    this.onError = options.onError;
  }

  /** Lines accepted and not yet written. */
  get pending(): number {
    return this.buffer.length;
  }

  /** Add one record as a JSON line. Never throws and never waits. */
  append(record: unknown): void {
    this.appendLine(JSON.stringify(record));
  }

  /** Add one line that is already serialized (without its newline). */
  appendLine(line: string): void {
    this.buffer.push(`${line}\n`);
    this.trim();
    this.schedule();
  }

  /**
   * Write everything accepted so far. Resolves when it is on disk or the
   * write has failed (the lines then stay in memory for the next try); it
   * never rejects.
   */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.writing = this.writing.then(() => this.writeOut());
    return this.writing;
  }

  /**
   * Prune the file to a retention policy while the log is in use. Lines
   * accepted meanwhile wait in memory and are appended after the rewrite,
   * so none is lost or interleaved. A prune already running is joined. A
   * failed prune leaves the file as it was and rejects.
   */
  prune(
    policy: RetentionPolicy,
    now?: number,
    options?: PruneOptions,
  ): Promise<PruneResult> {
    if (this.pruning) {
      return this.pruning;
    }
    // The prune is one link of the chain of writes: those queued before it
    // finish first and those queued after it wait. It used to stand beside
    // the chain and wait for it, while a queued write waited for the prune,
    // so that neither ever ended (Task 141).
    const run = this.writing.then(() =>
      pruneHistory(this.file, policy, now, options),
    );
    const settled = (): void => {
      this.pruning = undefined;
      if (this.buffer.length > 0) {
        void this.flush();
      }
    };
    // The caller gets the prune's error; the chain of writes goes on.
    this.writing = run.then(settled, settled);
    this.pruning = run;
    return run;
  }

  private schedule(): void {
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.flushIntervalMs);
    // A waiting log line must not keep the process alive.
    this.timer.unref?.();
  }

  private trim(): void {
    const over = this.buffer.length - this.maxBufferedLines;
    if (over > 0) {
      this.buffer.splice(0, over);
      this.onError?.(
        `${this.file}: ${over} oldest log line${over === 1 ? '' : 's'} dropped; the file cannot be written`,
      );
    }
  }

  private async writeOut(): Promise<void> {
    if (this.buffer.length === 0) {
      return;
    }
    const lines = this.buffer;
    this.buffer = [];
    try {
      if (!this.dirReady) {
        await mkdir(dirname(this.file), { recursive: true });
      }
      const isNew = !this.dirReady && !existsSync(this.file);
      await appendFile(this.file, lines.join(''), {
        encoding: 'utf8',
        ...(this.ownerOnly ? { mode: 0o600 } : {}),
      });
      if (isNew && this.ownerOnly) {
        restrictOwnerOnly(this.file);
      }
      this.dirReady = true;
      this.failing = false;
    } catch (err) {
      // Keep the lines, in order, for the next try.
      this.dirReady = false;
      this.buffer = lines.concat(this.buffer);
      if (!this.failing) {
        this.failing = true;
        this.onError?.(`${this.file}: cannot write the log: ${String(err)}`);
      }
      this.trim();
      this.schedule();
    }
  }
}

/** Options for {@link LatestFile}. */
export interface LatestFileOptions {
  /** Absolute path of the file. */
  file: string;
  /** Time the newest content waits before it is written, in ms. */
  flushIntervalMs?: number;
  /** Told when a write fails. */
  onError?: (message: string) => void;
}

/**
 * A file that always holds the newest content given to it, written
 * atomically (temporary file, then rename) and asynchronously. Several
 * changes within the flush interval cost one write.
 */
export class LatestFile {
  /** Absolute path of the file. */
  readonly file: string;
  private readonly flushIntervalMs: number;
  private readonly onError?: (message: string) => void;
  private next: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(options: LatestFileOptions) {
    this.file = options.file;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_LOG_FLUSH_MS;
    this.onError = options.onError;
  }

  /** Whether content is waiting to be written. */
  get pending(): boolean {
    return this.next !== undefined;
  }

  /** Replace the file's content. Never throws and never waits. */
  set(content: string): void {
    this.next = content;
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  /** Write the waiting content. Never rejects. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.writing = this.writing.then(() => this.writeOut());
    return this.writing;
  }

  private async writeOut(): Promise<void> {
    const content = this.next;
    if (content === undefined) {
      return;
    }
    this.next = undefined;
    const tmp = `${this.file}.tmp`;
    try {
      await writeFile(tmp, content);
      await rename(tmp, this.file);
    } catch (err) {
      this.onError?.(`${this.file}: cannot write: ${String(err)}`);
      try {
        await rm(tmp, { force: true });
      } catch {
        // Best effort: the write's own error is the one reported.
      }
    }
  }
}
