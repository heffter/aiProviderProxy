/**
 * `aipp stop` (Task 128): stop a running gateway from another process,
 * in the same orderly way a stop signal does.
 *
 * On Windows nothing but Ctrl+C in the gateway's own terminal reaches it
 * as a signal: `Stop-Process`, `taskkill /F` and ending a Scheduled Task
 * kill the process without the drain. This command asks the gateway to
 * stop itself, over its own port, and waits until it has.
 */

import {
  configHome,
  defaultConfig,
  loadConfig,
  redactError,
} from '../../config/index.js';
import { resolveSecret } from '../../config/credentials.js';
import {
  CONTROL_HEADER,
  processAlive,
  readControlFile,
  type ControlRecord,
} from '../../runtime/control.js';
import { isLocked } from '../../runtime/instance-lock.js';
import { type CliIO, positiveInt } from '../shared.js';
import { lastValue, parseOptions } from '../args.js';

const STOP_USAGE = 'usage: aipp stop [--force] [--timeout SECONDS]';

/**
 * Seconds added to the gateway's own grace period when waiting for it:
 * after the last request ends it still writes out usage events, sends a
 * last batch to Tokemetry and closes its databases.
 */
export const STOP_WAIT_MARGIN_SECONDS = 20;

/** How often the wait looks whether the gateway is gone, ms. */
const POLL_MS = 200;

/** What the command needs from the outside; tests replace it. */
export interface StopDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  alive?: (pid: number) => boolean;
  /** Whether a gateway holds the state directory. */
  locked?: (home: string) => Promise<boolean>;
  home?: string;
}

/** The address to call for a bind address. */
export function callHost(host: string): string {
  if (host === '0.0.0.0' || host === '') {
    return '127.0.0.1';
  }
  if (host === '::') {
    return '[::1]';
  }
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Whether the gateway of this control record is still there. */
function running(
  home: string,
  record: ControlRecord,
  alive: (pid: number) => boolean,
): boolean {
  // The file goes last in a shutdown; a crash leaves it but not the process.
  return readControlFile(home)?.token === record.token && alive(record.pid);
}

export async function cmdStop(
  args: string[],
  io: CliIO,
  file: string | undefined,
  deps: StopDeps = {},
): Promise<number> {
  const options = parseOptions(args, {
    values: { '--timeout': (raw) => positiveInt(raw) !== undefined },
    flags: ['--force'],
  });
  if (!options || options.positionals.length > 0) {
    io.err(STOP_USAGE);
    return 2;
  }
  const force = options.flags.has('--force');
  const home = deps.home ?? configHome();
  const alive = deps.alive ?? processAlive;
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const record = readControlFile(home);
  if (!record) {
    io.err(
      `no running gateway found: there is no control file in ${home} ` +
        '(the gateway writes it when it starts listening)',
    );
    return 1;
  }
  const where = `pid ${record.pid}, port ${record.port}`;
  if (!alive(record.pid)) {
    io.err(
      `the gateway of the control file (${where}) is not running; ` +
        'it ended without an orderly stop',
    );
    return 1;
  }
  // Off loopback the gateway wants its access token as well.
  let accessToken: string | undefined;
  // Until the configuration says otherwise: the shipped default.
  let configuredGrace = defaultConfig().server.shutdownGraceSeconds;
  try {
    const { server } = loadConfig(file).config;
    accessToken = resolveSecret(server.accessToken);
    configuredGrace = server.shutdownGraceSeconds;
  } catch {
    // An unreadable configuration does not stop a stop; on loopback no
    // access token is needed, and off loopback the gateway says so.
  }
  const timeout = positiveInt(lastValue(options, '--timeout'));
  /** Wait until the gateway is gone; false when it is not in time. */
  const waitUntilStopped = async (seconds: number): Promise<boolean> => {
    const deadline = now() + seconds * 1000;
    while (running(home, record, alive)) {
      if (now() >= deadline) {
        io.err(
          `the gateway is still stopping after ${seconds} s; it cuts the ` +
            'requests that are still running when its grace period ' +
            '(server.shutdownGraceSeconds) is over',
        );
        return false;
      }
      await sleep(POLL_MS);
    }
    io.out('stopped');
    return true;
  };
  let answer: { status: number; body: Record<string, unknown> };
  try {
    const res = await (deps.fetch ?? fetch)(
      `http://${callHost(record.host)}:${record.port}/api/shutdown`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [CONTROL_HEADER]: record.token,
          ...(accessToken ? { 'x-aipp-token': accessToken } : {}),
        },
        body: JSON.stringify({ force }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      // No JSON body: the status says enough.
    }
    answer = { status: res.status, body };
  } catch (err) {
    if (!running(home, record, alive)) {
      // It went away while we asked.
      io.out('stopped');
      return 0;
    }
    if (!(await (deps.locked ?? isLocked)(home))) {
      // Task 143: the process id lives, but as another program. Nobody holds
      // the state directory, so the gateway of this file is gone.
      io.err(
        `the gateway of the control file (${where}) is not running; ` +
          'it ended without an orderly stop',
      );
      return 1;
    }
    // A gateway that is stopping has closed its port and is waiting for
    // its running requests. Nothing can be asked of it any more, a forced
    // stop included; what is left is to wait for it.
    io.out(
      `the gateway (${where}) is not accepting connections ` +
        `(${redactError(err)}); it is probably stopping already. Waiting.`,
    );
    return (await waitUntilStopped(
      timeout ?? configuredGrace + STOP_WAIT_MARGIN_SECONDS,
    ))
      ? 0
      : 1;
  }
  if (answer.status !== 202) {
    const reason =
      typeof answer.body.error === 'string'
        ? answer.body.error
        : `HTTP ${answer.status}`;
    io.err(`the gateway (${where}) refused to stop: ${reason}`);
    return 1;
  }
  const grace =
    typeof answer.body.graceSeconds === 'number' ? answer.body.graceSeconds : 0;
  const active =
    typeof answer.body.activeRequests === 'number'
      ? answer.body.activeRequests
      : 0;
  io.out(
    `stopping the gateway (${where}): ` +
      (active === 0
        ? 'no request is running'
        : force
          ? `cutting ${active} running request(s)`
          : `waiting for ${active} running request(s), up to ${grace} s`),
  );
  return (await waitUntilStopped(
    timeout ?? (force ? 0 : grace) + STOP_WAIT_MARGIN_SECONDS,
  ))
    ? 0
    : 1;
}
