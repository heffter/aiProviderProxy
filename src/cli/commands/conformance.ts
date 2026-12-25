/**
 * `aipp conformance` (Task 124): what the last probe of the configured
 * providers found, and a run on request. `status` reads a local file and
 * needs no gateway; `run` asks the running gateway, and spends nothing
 * without `--approve-usd`.
 */

import { loadConfig, redactError } from '../../config/index.js';
import { resolveSecret } from '../../config/credentials.js';
import { LOCAL_KEY_HEADER } from '../../clients/local-keys.js';
import { isLoopbackHost } from '../../config/loader.js';
import {
  CONFORMANCE_FILE,
  conformanceLines,
  failingChecks,
  planLines,
  statusFromFile,
  type ConformanceOutcome,
} from '../../ops/conformance/index.js';
import { dataFile } from '../../ops/trackers/paths.js';
import { type CliDeps, type CliIO } from '../shared.js';
import { lastValue, parseOptions } from '../args.js';

const USAGE =
  'usage: aipp conformance status [--json]\n' +
  '       aipp conformance run [--approve-usd N] [--json]';

/** An amount in USD above zero. */
function amount(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+(\.\d+)?$/.test(raw)) {
    return undefined;
  }
  const value = Number(raw);
  return value > 0 ? value : undefined;
}

function cmdStatus(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): number {
  const options = parseOptions(args, { flags: ['--json'] });
  if (!options) {
    io.err(USAGE);
    return 2;
  }
  const { config } = loadConfig(file);
  const status = statusFromFile(config.conformance, dataFile(CONFORMANCE_FILE));
  if (options.flags.has('--json')) {
    io.out(JSON.stringify(status, null, 2));
  } else {
    io.out('Conformance probe');
    conformanceLines(status, (deps.now?.() ?? new Date()).getTime()).forEach(
      (line) => io.out(line),
    );
  }
  return status.lastRun && failingChecks(status.lastRun).length > 0 ? 1 : 0;
}

async function cmdRun(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  const options = parseOptions(args, {
    flags: ['--json'],
    values: { '--approve-usd': (raw) => amount(raw) !== undefined },
  });
  if (!options) {
    io.err(USAGE);
    return 2;
  }
  const approveUsd = amount(lastValue(options, '--approve-usd'));
  const { config } = loadConfig(file);
  const bind = config.server.host;
  const host =
    isLoopbackHost(bind) || bind === '0.0.0.0' || bind === '::'
      ? '127.0.0.1'
      : bind;
  const base = `http://${host.includes(':') ? `[${host}]` : host}:${config.server.port}`;
  const token = resolveSecret(config.server.accessToken);
  let status: number;
  let text: string;
  try {
    const res = await (deps.fetchImpl ?? fetch)(`${base}/api/conformance/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-aipp-token': token } : {}),
        // Task 142: a gateway that requires local keys gets this one.
        ...(process.env.AIPP_KEY
          ? { [LOCAL_KEY_HEADER]: process.env.AIPP_KEY }
          : {}),
      },
      body: JSON.stringify(approveUsd === undefined ? {} : { approveUsd }),
    });
    status = res.status;
    text = await res.text();
  } catch {
    io.err(
      `error: no gateway answered at ${base}; a run goes through the running gateway (aipp start)`,
    );
    return 1;
  }
  let answer: { ran?: unknown; error?: unknown } | null;
  try {
    answer = JSON.parse(text) as { ran?: unknown; error?: unknown } | null;
  } catch {
    answer = null;
  }
  if (typeof answer?.ran !== 'boolean') {
    const error = answer?.error as string | { message?: unknown } | undefined;
    const said = typeof error === 'object' ? error?.message : error;
    const why = typeof said === 'string' ? `: ${said}` : '';
    io.err(`error: the gateway answered HTTP ${status}${why}`);
    return 1;
  }
  const outcome = answer as ConformanceOutcome;
  if (options.flags.has('--json')) {
    io.out(JSON.stringify(outcome, null, 2));
  }
  if (!outcome.ran) {
    if (!options.flags.has('--json')) {
      io.out('Conformance probe: what a run would do');
      planLines(outcome.plan).forEach((line) => io.out(line));
    }
    if (approveUsd === undefined) {
      io.err(
        'nothing was sent. A run spends API money on the providers of these models; ' +
          'rerun with --approve-usd <amount> to spend up to that amount.',
      );
      return 0;
    }
    io.err(`the run did not start: ${outcome.reason}`);
    return 1;
  }
  const failing = failingChecks(outcome.run);
  if (!options.flags.has('--json')) {
    const checks = outcome.run.targets.flatMap((t) => t.checks);
    io.out(
      `Conformance probe: ${checks.length - failing.length} of ${checks.length} check(s) passed`,
    );
    for (const target of outcome.run.targets) {
      if (target.skipped !== undefined) {
        io.out(`  ${target.model}: skipped, ${target.skipped}`);
        continue;
      }
      for (const c of target.checks) {
        io.out(
          `  ${c.ok ? 'ok  ' : 'FAIL'} ${target.model} ${c.check}: ${c.detail}`,
        );
      }
    }
  }
  return failing.length > 0 ? 1 : 0;
}

export async function cmdConformance(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps = {},
): Promise<number> {
  try {
    switch (args[0]) {
      case 'status':
        return cmdStatus(args.slice(1), io, file, deps);
      case 'run':
        return await cmdRun(args.slice(1), io, file, deps);
      default:
        io.err(USAGE);
        return 2;
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
