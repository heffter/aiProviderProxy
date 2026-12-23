/**
 * Watches the configuration file of a running gateway (Task 115).
 *
 * The file is checked by its modification time and size at a fixed
 * interval. `fs.watch` would be immediate, but it reports differently on
 * every platform and loses the file when an editor replaces it on save; a
 * poll of one `stat` call has neither problem, and a few seconds of delay
 * do not matter here.
 *
 * A changed file is read only once it has looked the same on two checks in
 * a row, so a file that is still being written is not read half-way. It is
 * then loaded and validated exactly as at start. A file that does not
 * load, or is not valid, changes nothing: the gateway keeps the
 * configuration it has, and the reason is logged once per version of the
 * file.
 */

import { statSync } from 'node:fs';
import { redactError } from './redact.js';
import type { Config } from './schema.js';

/** What applying a configuration did. */
export interface ApplyResult {
  /** Settings that changed and took effect, as `section.key`. */
  applied: readonly string[];
  /** Settings that differ from the file and need a restart. */
  pending: readonly string[];
}

/** Dependencies and settings of a {@link ConfigWatcher}. */
export interface ConfigWatcherOptions {
  /** The configuration file. */
  path: string;
  /** Time between checks, in ms. */
  pollMs: number;
  /** Load and validate the file; throws when it cannot be used. */
  load: (path: string) => { config: Config; warnings: readonly string[] };
  /** Hand a valid configuration to the gateway. */
  apply: (config: Config) => ApplyResult;
  /** Where the watcher says what it did. One line per call. */
  log: (message: string) => void;
  /** What identifies a version of the file; for tests. */
  signature?: (path: string) => string;
}

/** Modification time and size, or `missing` when the file cannot be read. */
function fileSignature(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}

/** Polls the configuration file and applies valid changes. */
export class ConfigWatcher {
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The version of the file that was last dealt with. */
  private handled: string;
  /** A version seen once, waiting to be seen again unchanged. */
  private candidate: string | undefined;
  private readonly signature: (path: string) => string;

  constructor(private readonly options: ConfigWatcherOptions) {
    this.signature = options.signature ?? fileSignature;
    // The gateway was started from the file as it is now.
    this.handled = this.signature(options.path);
  }

  /** Start checking. Does nothing when already started. */
  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => this.check(), this.options.pollMs);
    // The watcher alone must not keep the process alive.
    this.timer.unref?.();
  }

  /** Stop checking. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * One check. Never throws: whatever goes wrong is logged and the
   * running configuration stays.
   */
  check(): void {
    const { path, log } = this.options;
    const now = this.signature(path);
    if (now === this.handled) {
      this.candidate = undefined;
      return;
    }
    if (now !== this.candidate) {
      // First sight of this version: wait until it stops changing.
      this.candidate = now;
      return;
    }
    this.handled = now;
    this.candidate = undefined;
    if (now === 'missing') {
      log(
        `config: ${path} is gone; the gateway keeps running with the configuration it has`,
      );
      return;
    }
    try {
      const { config, warnings } = this.options.load(path);
      const result = this.options.apply(config);
      for (const warning of warnings) {
        log(`config: warning: ${warning}`);
      }
      if (result.applied.length > 0) {
        log(`config: reloaded ${path}; applied: ${result.applied.join(', ')}`);
      }
      if (result.pending.length > 0) {
        log(
          `config: these settings differ from ${path} and take effect at the next restart of the gateway: ${result.pending.join(', ')}`,
        );
      }
      if (result.applied.length === 0 && result.pending.length === 0) {
        log(`config: ${path} was written, but no setting changed`);
      }
    } catch (err) {
      const reason = redactError(err);
      log(
        `config: ${path} was not applied, and the gateway keeps running with the configuration it has: ${reason}`,
      );
    }
  }
}
