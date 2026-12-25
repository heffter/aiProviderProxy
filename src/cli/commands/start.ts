/**
 * `aipp start` and `aipp version`: run the gateway in the foreground and
 * stop it cleanly on a signal.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { BIN_NAME, PRODUCT_NAME } from '../../identity.js';
import {
  redactError,
  configHome,
  configPath,
  loadConfig,
  secureStateFiles,
} from '../../config/index.js';
import { createGatewayRuntime } from '../../runtime/index.js';
import {
  LOCK_WAIT_MS,
  acquireInstanceLock,
} from '../../runtime/instance-lock.js';
import { contentLogDisclosure } from '../../ops/index.js';
import type { Config } from '../../config/index.js';
import { existsSync } from 'node:fs';
import { type CliIO, type CliDeps } from '../shared.js';

/**
 * On first run, print the privacy disclosure so operators know content may be
 * stored locally (epic AIPP-11, subtask 11.6). Retention is enforced by the
 * gateway runtime, at start and periodically (Task 85).
 */
export function contentLogStartup(
  io: CliIO,
  config: Config,
  home: string,
  firstRun: boolean,
): void {
  if (firstRun && config.contentLog.enabled) {
    io.out(
      contentLogDisclosure({
        enabled: config.contentLog.enabled,
        retentionDays: config.contentLog.retentionDays,
        home,
      }),
    );
  }
}

/**
 * Default gateway boot: load config, compose the full runtime (sinks, Tokemetry
 * export, budget/cache/mesh) via {@link createGatewayRuntime}, and listen. On
 * SIGINT/SIGTERM it runs an orderly shutdown (stop the export pump, drain sinks,
 * flush the outbox, close DBs) before resolving.
 */
async function defaultStartGateway(
  io: CliIO,
  configFile?: string,
): Promise<number> {
  const path = configFile ?? configPath();
  const firstRun = !existsSync(path);
  const { config, warnings } = loadConfig(configFile);
  for (const w of warnings) {
    io.err(`warning: ${w}`);
  }
  contentLogStartup(io, config, configHome(), firstRun);
  // Restrict every local state file to the owner (best-effort; NFR-SEC-002).
  secureStateFiles(configHome());
  // Before any store is opened (Task 143): two gateways on one state
  // directory overwrite each other's records.
  const release = await acquireInstanceLock(configHome(), LOCK_WAIT_MS, () =>
    io.err('another gateway uses this state directory; waiting for it to stop'),
  );
  if (!release) {
    io.err(
      `error: another gateway still uses ${configHome()}; stop it with aipp stop`,
    );
    return 1;
  }
  try {
    const runtime = createGatewayRuntime(config, {
      warn: (message) => io.err(message),
      // Task 115: the running gateway takes valid changes from this file.
      configFile: path,
    });
    let bound: { host: string; port: number };
    try {
      bound = await runtime.listen();
    } catch (err) {
      io.err(`error: cannot listen: ${redactError(err)}`);
      await runtime.stop({ force: true });
      return 1;
    }
    io.out(
      `aiproviderproxy gateway listening on http://${bound.host}:${bound.port}`,
    );
    // Resolve only after an orderly shutdown completes.
    await stopOnSignal(runtime);
    return 0;
  } finally {
    release();
  }
}

/**
 * The signals that stop the gateway. `SIGINT` is Ctrl+C. `SIGTERM` is what
 * service managers send; Windows has no such signal. `SIGBREAK` is
 * Ctrl+Break on Windows. `SIGHUP` is the terminal closing; on Windows the
 * process is then killed about ten seconds later whatever it does.
 */
export const STOP_SIGNALS = [
  'SIGINT',
  'SIGTERM',
  'SIGBREAK',
  'SIGHUP',
] as const;

/**
 * Stop the runtime on the first stop signal and resolve when the shutdown
 * is complete (Task 105). A second signal ends the wait for running
 * requests; it does not skip the flush. Before, the second signal had no
 * handler and killed the process mid-shutdown.
 *
 * @param runtime What to stop.
 * @param signals Where the signals come from; `process` unless a test
 *   passes its own emitter.
 */
export function stopOnSignal(
  runtime: {
    stop(options?: { force?: boolean }): Promise<void>;
    onStopRequest?(listener: (force: boolean) => void): void;
  },
  signals: Pick<NodeJS.Process, 'on' | 'off'> = process,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let received = 0;
    const stop = (force: boolean): void => {
      void runtime
        .stop({ force })
        .catch(() => undefined)
        .then(() => {
          for (const signal of STOP_SIGNALS) {
            signals.off(signal, onSignal);
          }
          resolve();
        });
    };
    const onSignal = (): void => {
      received += 1;
      stop(received > 1);
    };
    for (const signal of STOP_SIGNALS) {
      signals.on(signal, onSignal);
    }
    // Task 128: `aipp stop` asks over the gateway's port. It forces only
    // when told to; asking twice is not a second signal.
    runtime.onStopRequest?.(stop);
  });
}

export function cmdVersion(io: CliIO): number {
  io.out(`${PRODUCT_NAME} ${BIN_NAME}`);
  return 0;
}

export async function cmdStart(
  _args: string[],
  io: CliIO,
  deps: CliDeps,
): Promise<number> {
  const start = deps.startGateway ?? defaultStartGateway;
  return start(io, deps.configFile);
}
