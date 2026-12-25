/**
 * What every CLI command shares: the output seam, the injectable
 * dependencies and small formatting helpers.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import type { ProxyProbe } from '../proxy/probe.js';
import { TokemetryOutbox } from '../integrations/tokemetry/index.js';
import { userInfo } from 'node:os';
import { type Report } from './operator.js';
import { type ServiceHost } from '../ops/service/install.js';
import type { Readable, Writable } from 'node:stream';
import type { Transport } from '../providers/types.js';
import { type CatalogueFetch } from '../models/catalogue-store.js';

/** Output sink; defaults to stdout/stderr. */
export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Injectable dependencies for {@link runCli}. */
export interface CliDeps {
  io?: CliIO;
  /** Config file path override (else resolved from env). */
  configFile?: string;
  /** Opens the Tokemetry outbox; injected in tests. */
  openTokemetryOutbox?: () => TokemetryOutbox;
  /** Replacements for what `aipp stop` uses from the outside (tests). */
  stop?: import('./commands/stop.js').StopDeps;
  /** Replacements for what `aipp key` uses from the outside (tests). */
  key?: import('./commands/key.js').KeyDeps;
  /** Boots the gateway for `start`; injected in tests. Resolves when it stops. */
  startGateway?: (io: CliIO, configFile?: string) => Promise<number>;
  /** Whether the gateway answers at a base URL; injected in tests (Task 66). */
  probeHealth?: (baseUrl: string) => Promise<boolean>;
  /** Port probe for the Claude Code proxy (Task 82); tests inject one. */
  probePort?: (host: string, port: number) => Promise<boolean>;
  /** Whether the proxy takes the current token (Task 147); tests inject one. */
  probeProxy?: (probe: ProxyProbe) => Promise<boolean>;
  /** Runs service-manager commands; injected in tests (Task 66). */
  serviceHost?: ServiceHost;
  /** Starts Codex and waits for it; injected in tests (Task 140). */
  runProgram?: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<number>;
  /** The environment `aipp codex` starts Codex with; injected in tests. */
  env?: NodeJS.ProcessEnv;
  /** The user's home, working directory and %APPDATA%; injected in tests. */
  homeDir?: string;
  cwd?: string;
  appData?: string;
  /** The download for `aipp models refresh`; injected in tests (Task 109). */
  catalogueFetch?: CatalogueFetch;
  /** The clock for `aipp models`; injected in tests. */
  now?: () => Date;
  /** HTTP to the running gateway for `aipp replay-eval`; injected in tests. */
  fetchImpl?: typeof fetch;
  /** Transport for `aipp doctor --check-providers`; injected in tests. */
  providerTransport?: Transport;
  /** Streams and fetch for `aipp mcp`; injected in tests (Task 74.3). */
  mcp?: {
    input: Readable;
    output: Writable;
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
  };
}

export function defaultIO(): CliIO {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  };
}

/** The OS user for the audit row; never fails the command. */
export function cliActor(): string {
  try {
    return `cli:${userInfo().username}`;
  } catch {
    return 'cli';
  }
}

/** A USD amount for display. */
export function usd(amount: number, digits = 4): string {
  return `$${amount.toFixed(digits)}`;
}

/** Print a report; exit 1 when it found something to fix. */
export function printReport(io: CliIO, report: Report): number {
  for (const line of report.lines) {
    io.out(line);
  }
  return report.warnings > 0 ? 1 : 0;
}

/** A positive integer flag value, or undefined when invalid. */
export function positiveInt(value: string | undefined): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
