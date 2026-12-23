/**
 * New aipp CLI shell (epic AIPP-2, subtask 2.6).
 *
 * A small, dependency-light command router. It deliberately imports none of the
 * RelayPlane cloud machinery: there is no startup version-check ping and no
 * signup nudge, and the cloud commands (login, logout, upgrade, telemetry,
 * lifecycle) are removed from the surface. No command performs network egress.
 *
 * The shell is pure and injectable (IO, env, and the legacy runner) so it can be
 * driven in tests without spawning processes or touching the real home dir.
 */

import { configJsonSchemaText } from '../config/json-schema.js';
import { join } from 'node:path';
import { BIN_NAME, DISPLAY_NAME, PRODUCT_NAME } from '../identity.js';
import {
  configHome,
  configPath,
  loadConfig,
  saveConfig,
  safeStringify,
  redactError,
  secureStateFiles,
  unrestrictedStateFiles,
  migrateFromRelayplane,
  formatMigrationResult,
} from '../config/index.js';
import {
  TokemetryOutbox,
  exporterHealth,
  planBackfill,
  formatExporterHealth,
} from '../integrations/tokemetry/index.js';
import { createGatewayRuntime } from '../runtime/index.js';
import {
  contentLogDisclosure,
  dataFile,
  DATA_FILES,
  AlertManager,
  ResponseCache,
  detectPlatform,
  serviceTemplate,
  installHint,
  type ServicePlatform,
} from '../ops/index.js';
import type { Config } from '../config/index.js';
import {
  readPolicyFile,
  policyFilePath,
  replayPolicy,
  type Complexity,
  type ReplayRecord,
} from '../routing/index.js';
import {
  createReadStream,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { priceUsage, ratesFor } from '../ops/pricing/snapshot.js';
import { createInterface } from 'node:readline';
import {
  attribute,
  burnIntervals,
  burnReportLines,
  parseBurnLog,
  parseHistoryLine,
  summarizeBurn,
  type BurnRequest,
} from '../ops/subscription/burn.js';
import { userInfo } from 'node:os';
import { SqliteLedgerStore } from '../ops/budget/ledger.js';
import { dailyWindow, hourlyWindow } from '../ops/budget/index.js';
import { openDb } from '../ops/sqlite.js';
import {
  balanceReportLines,
  collectBalances,
  type BalanceFetch,
} from '../ops/balance/balance.js';
import { estimateLiability } from '../ops/budget/liability.js';
import type { Reservation, WindowTotals } from '../ops/budget/ledger.js';
import { PriceSnapshotStore } from '../ops/pricing/store.js';
import { createGateway } from '../gateway/server.js';
import {
  buildProviderRegistry,
  envWithCredentials,
  providerKeyEnv,
  type ProviderEntryConfig,
} from '../gateway/providers.js';
import type { ContinuationSurface } from '../routing/continuation.js';
import { PRODUCT_VERSION } from '../identity.js';
import {
  doctorReport,
  explainBudgetState,
  explainReport,
  quotaReport,
  savingsReport,
  shadowLines,
  catalogueLines,
  type CatalogueStats,
  type Report,
} from './operator.js';
import {
  buildSavingsReport,
  buildShadowReport,
  type ShadowDecision,
} from '../ops/savings/report.js';
import { SHADOW_FILE } from '../routing/dynamic-shadow.js';
import {
  monthKey,
  OVERFLOW_DECISIONS_FILE,
  OVERFLOW_SPEND_FILE,
  OverflowDecisionStore,
  OverflowSpend,
} from '../routing/overflow.js';
import {
  buildOverflowReport,
  overflowLines,
  readOverflowAttempts,
} from '../ops/overflow/report.js';
import {
  BURN_FILE,
  WINDOWS_FILE,
  readWindowSnapshots,
  windowReportLines,
} from '../ops/subscription/windows.js';
import {
  ConnectError,
  claudeBaseUrl,
  claudeProxySettingsFile,
  claudeProxyUrl,
  claudeSettingsFile,
  codexAuthMode,
  codexBaseUrl,
  codexConfigFile,
  connectClaude,
  connectClaudeProxy,
  connectCodex,
  disconnectClaude,
  disconnectClaudeProxy,
  disconnectCodex,
  type ConnectPaths,
  type ConnectResult,
  type ConnectTool,
} from '../ops/connect/index.js';
import {
  installService,
  serviceInstalled,
  uninstallService,
  type ServiceHost,
} from '../ops/service/install.js';
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { PROXY_USER } from '../proxy/server.js';
import {
  INTERCEPT_HOSTS,
  initProxyState,
  loadProxyState,
  proxyFiles,
} from '../proxy/state.js';
import { homedir } from 'node:os';
import { isLoopbackHost } from '../config/loader.js';
import { gatewayCouncil, serveMcp } from '../council/mcp.js';
import { familyOf } from '../council/host.js';
import {
  DEFAULT_JUDGE_MAX_TOKENS,
  estimateRun,
  replayReportLines,
  CALIBRATION_CANDIDATE,
  runReplay,
  selectTurns,
} from '../ops/replay/replay.js';
import {
  councilEvalLines,
  DEFAULT_PER_SESSION,
  estimateCouncilEval,
  historyQuestions,
  runCouncilEval,
  selectHardQuestions,
  transcriptQuestions,
  type CouncilEvalSettings,
} from '../ops/council-eval/eval.js';
import type { Readable, Writable } from 'node:stream';
import { resolveSecret } from '../config/credentials.js';
import { projectFromHeader } from '../routing/data-region.js';
import { readHistory } from '../ops/dashboard/data.js';
import { resolveModel } from '../models/index.js';
import {
  CATALOGUE_FILE,
  CatalogueRefreshError,
  catalogueInEffect,
  fetchCatalogue,
  saveStoredCatalogue,
  type CatalogueFetch,
} from '../models/catalogue-store.js';
import { catalogueAgeDays } from '../models/catalogue.js';
import { routingTableGaps } from '../routing/table-check.js';
import {
  compareClassifiers,
  comparisonLines,
  type RecordedRequest,
} from '../routing/classifier-eval.js';
import { estimateInputTokens } from '../ops/budget/liability.js';
import { floorGaps, qualityTable } from '../routing/dynamic.js';
import { defaultEgressFetch } from '../net/egress.js';

/** Commands available on the new CLI surface. */
export const COMMANDS = [
  'start',
  'config',
  'content-log',
  'tokemetry',
  'policy',
  'alerts',
  'cache',
  'budget',
  'quota',
  'doctor',
  'models',
  'mesh',
  'service',
  'migrate-from-relayplane',
  'version',
  'help',
] as const;

/** Cloud commands removed from the shipped surface (AIPP-2, decision D-001). */
export const REMOVED_COMMANDS = [
  'login',
  'logout',
  'upgrade',
  'telemetry',
  'lifecycle',
] as const;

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
  /** Boots the gateway for `start`; injected in tests. Resolves when it stops. */
  startGateway?: (io: CliIO, configFile?: string) => Promise<number>;
  /** Whether the gateway answers at a base URL; injected in tests (Task 66). */
  probeHealth?: (baseUrl: string) => Promise<boolean>;
  /** Port probe for the Claude Code proxy (Task 82); tests inject one. */
  probePort?: (host: string, port: number) => Promise<boolean>;
  /** Runs service-manager commands; injected in tests (Task 66). */
  serviceHost?: ServiceHost;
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
  /** Streams and fetch for `aipp mcp`; injected in tests (Task 74.3). */
  mcp?: {
    input: Readable;
    output: Writable;
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
  };
}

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
  const runtime = createGatewayRuntime(config, {
    warn: (message) => io.err(message),
  });
  const { host, port } = await runtime.listen();
  io.out(`aiproviderproxy gateway listening on http://${host}:${port}`);
  // Resolve only after an orderly shutdown completes.
  await stopOnSignal(runtime);
  return 0;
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
  runtime: { stop(options?: { force?: boolean }): Promise<void> },
  signals: Pick<NodeJS.Process, 'on' | 'off'> = process,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let received = 0;
    const stop = (): void => {
      received += 1;
      void runtime
        .stop({ force: received > 1 })
        .catch(() => undefined)
        .then(() => {
          for (const signal of STOP_SIGNALS) {
            signals.off(signal, stop);
          }
          resolve();
        });
    };
    for (const signal of STOP_SIGNALS) {
      signals.on(signal, stop);
    }
  });
}

function defaultIO(): CliIO {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  };
}

function helpText(): string {
  return [
    `${DISPLAY_NAME} (${PRODUCT_NAME}) — ${BIN_NAME}`,
    '',
    'Usage: aipp <command> [options]',
    '',
    'Commands:',
    '  start                     Start the gateway',
    '  config show               Print the effective config with secrets redacted',
    '  config schema             Print the JSON Schema of config.json for editors',
    '  content-log on|off|status Toggle or show request/response content logging',
    '  tokemetry status|dlq      Show exporter health or dead-lettered events',
    '  tokemetry redrive [--apply]',
    '                            Queue dead-lettered events again (dry run without --apply)',
    '  tokemetry backfill [--since ISO] [--until ISO] [--apply]',
    '                            Queue history requests Tokemetry never received (dry run without --apply)',
    '  policy replay|explain     Simulate a policy over the routing log, or explain one route',
    '  alerts recent|counts      Show recent alerts or counts by type',
    '  cache stats|clear         Show cache stats or clear the cache',
    '  budget status|release     Show spend and open reservations, or release one',
    '  quota status              Budget headroom, liability, subscription windows',
    '  balance                   Money left on each provider account (live or estimated)',
    '  window-burn               Subscription window use per 1%, by model (Task 72)',
    '  mcp                       Serve the council tool over MCP stdio (Task 74)',
    '  replay-eval               Replay real turns against candidates (dry run unless --approve-usd)',
    '  classifier-eval           Compare the two difficulty classifier modes on the content log (free, local)',
    '  council-eval              Council vs single models on hard questions (dry run unless --approve-usd)',
    '  savings [--days n]        Naive routing savings, overall and per session',
    '  overflow [--json]         Live overflow: sessions moved, requests, spend vs cap',
    '  doctor                    Check versions, exposure, durability and credentials',
    '  models status|refresh     The model catalogue: what is known, or fetch it anew (--dry-run)',
    '  mesh status|on|off        Toggle the local mesh learning store',
    '  connect claude|codex      Point Claude Code or Codex at aipp (--status, --project, --base-url)',
    '  disconnect claude|codex   Put back what the tool used before connect',
    '  proxy init|status         The Claude Code proxy: create its authority and token, or show it',
    '  service install|uninstall Start the gateway at logon, or stop doing so',
    '  service status|template   Show whether it is installed, or print a definition',
    '  migrate-from-relayplane   Import an existing ~/.relayplane install',
    '  version                   Print the version',
    '  help                      Show this help',
  ].join('\n');
}

function cmdVersion(io: CliIO): number {
  io.out(`${PRODUCT_NAME} ${BIN_NAME}`);
  return 0;
}

async function cmdStart(
  _args: string[],
  io: CliIO,
  deps: CliDeps,
): Promise<number> {
  const start = deps.startGateway ?? defaultStartGateway;
  return start(io, deps.configFile);
}

function cmdConfigShow(io: CliIO, file: string): number {
  try {
    const { config, warnings } = loadConfig(file);
    for (const w of warnings) {
      io.err(`warning: ${w}`);
    }
    io.out(safeStringify(config));
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

function cmdContentLog(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub !== 'on' && sub !== 'off' && sub !== 'status') {
    io.err('usage: aipp content-log on|off|status');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    if (sub === 'status') {
      io.out(`content logging is ${config.contentLog.enabled ? 'on' : 'off'}`);
      io.out(
        contentLogDisclosure({
          enabled: config.contentLog.enabled,
          retentionDays: config.contentLog.retentionDays,
          home: configHome(),
        }),
      );
      return 0;
    }
    config.contentLog.enabled = sub === 'on';
    saveConfig(config, file);
    io.out(`content logging is now ${sub}`);
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

function cmdTokemetry(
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
      if (!args.includes('--apply')) {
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
  const apply = args.includes('--apply');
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

/** Value of a `--flag value` option in an argv slice. */
function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const COMPLEXITIES: readonly Complexity[] = ['simple', 'moderate', 'complex'];

/** Map an untyped routing-log v2 line to a replay record (lenient defaults). */
function toReplayRecord(rec: Record<string, unknown>): ReplayRecord {
  const complexity = rec.complexity;
  const candidate =
    typeof rec.routedModel === 'string'
      ? rec.routedModel
      : typeof rec.candidateModel === 'string'
        ? rec.candidateModel
        : '';
  return {
    agentName: typeof rec.agentName === 'string' ? rec.agentName : undefined,
    agentFingerprint:
      typeof rec.agentFingerprint === 'string'
        ? rec.agentFingerprint
        : undefined,
    taskType: typeof rec.taskType === 'string' ? rec.taskType : 'general',
    complexity: COMPLEXITIES.includes(complexity as Complexity)
      ? (complexity as Complexity)
      : 'moderate',
    candidateModel: candidate,
  };
}

/**
 * `aipp policy replay` -- simulate a policy over the routing-log v2 records
 * and report which routed models it would have changed. Reads only local files;
 * no network egress and no writes.
 */
function cmdPolicy(args: string[], io: CliIO): number {
  if (args[0] !== 'replay') {
    io.err(
      'usage: aipp policy replay [--policy <file>] [--log <file>] | aipp policy explain <model> ...',
    );
    return 2;
  }
  const policyPath = flagValue(args, '--policy') ?? policyFilePath();
  const logPath = flagValue(args, '--log') ?? dataFile(DATA_FILES.routingLog);

  const read = readPolicyFile(policyPath);
  const policy = read.policy;
  if (!policy) {
    io.err(
      read.missing
        ? `no policy file at ${policyPath}`
        : `the policy at ${policyPath} cannot be applied:`,
    );
    for (const problem of read.problems) {
      io.err(`  ${problem}`);
    }
    return 1;
  }
  for (const note of read.notes) {
    io.err(`note: ${note}`);
  }
  if (!existsSync(logPath)) {
    io.err(`no routing log at ${logPath}`);
    return 1;
  }

  const records: ReplayRecord[] = [];
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      records.push(
        toReplayRecord(JSON.parse(trimmed) as Record<string, unknown>),
      );
    } catch {
      // skip a malformed line rather than aborting the whole replay
    }
  }

  const summary = replayPolicy(records, policy);
  io.out(
    `replayed ${summary.total} record(s): ${summary.changed} changed, ${summary.unchanged} unchanged`,
  );
  for (const change of summary.changes) {
    io.out(`  ${change.from} -> ${change.to}  (${change.resolvedBy})`);
  }
  return 0;
}

/**
 * `aipp alerts recent|counts` -- read-only view of the local alert history. It
 * never delivers webhooks or performs any network egress.
 */
function cmdAlerts(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub !== 'recent' && sub !== 'counts') {
    io.err('usage: aipp alerts recent|counts');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const manager = new AlertManager({
      enabled: config.alerts.enabled,
      cooldownMs: config.alerts.cooldownMs,
      maxHistory: config.alerts.maxHistory,
    });
    try {
      if (sub === 'counts') {
        const counts = manager.getCounts();
        io.out(
          `threshold: ${counts.threshold}  anomaly: ${counts.anomaly}  breach: ${counts.breach}`,
        );
      } else {
        const recent = manager.getRecent(20);
        if (recent.length === 0) {
          io.out('no alerts recorded');
        }
        for (const a of recent) {
          io.out(`[${a.severity}] ${a.type}: ${a.message}`);
        }
      }
      return 0;
    } finally {
      manager.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp cache stats|clear` -- inspect or clear the local response cache. No
 * network egress.
 */
function cmdCache(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub !== 'stats' && sub !== 'clear') {
    io.err('usage: aipp cache stats|clear');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const cache = new ResponseCache({
      enabled: config.cache.enabled,
      maxSizeMb: config.cache.maxSizeMb,
      defaultTtlSeconds: config.cache.defaultTtlSeconds,
      onlyWhenDeterministic: config.cache.onlyWhenDeterministic,
    });
    try {
      if (sub === 'clear') {
        cache.clear();
        io.out('cache cleared');
      } else {
        const stats = cache.getStats();
        io.out(
          `entries: ${stats.entries}  size: ${(stats.sizeBytes / 1_000_000).toFixed(2)} MB  ` +
            `hits: ${stats.hits}  misses: ${stats.misses}`,
        );
      }
      return 0;
    } finally {
      cache.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

const BUDGET_USAGE =
  'usage: aipp budget status | aipp budget release <attempt-id> --reason <text> [--actual <usd>]';

/** The OS user for the audit row; never fails the command. */
function cliActor(): string {
  try {
    return `cli:${userInfo().username}`;
  } catch {
    return 'cli';
  }
}

/** A USD amount for display. */
function usd(amount: number, digits = 4): string {
  return `$${amount.toFixed(digits)}`;
}

/**
 * `aipp budget status|release` (Task 36). Opens the local spend ledger
 * directly and runs no startup recovery, so it is safe next to a running
 * gateway. Release clears an uncertain reservation's liability and writes an
 * audit row; it is the only way uncertain liability goes away.
 */
/** Print a report; exit 1 when it found something to fix. */
function printReport(io: CliIO, report: Report): number {
  for (const line of report.lines) {
    io.out(line);
  }
  return report.warnings > 0 ? 1 : 0;
}

/** The model catalogue in effect, summarised for the operator (Task 109). */
function catalogueStats(config: Config, now: Date): CatalogueStats {
  const { catalogue } = catalogueInEffect(
    dataFile(CATALOGUE_FILE),
    config.models.catalogue.overrides,
  );
  return {
    models: catalogue.models.size,
    generatedAt: catalogue.generatedAt,
    ageDays: catalogueAgeDays(catalogue.generatedAt, now.getTime()),
    maxAgeDays: config.models.catalogue.maxAgeDays,
    sources: catalogue.sources,
    problems: catalogue.problems.map((p) => p.message),
    unknownNames: [
      ...new Set(
        [
          ...routingTableGaps(catalogue),
          // The owner's own equivalents are checked like the shipped ones.
          ...routingTableGaps(catalogue, {
            crossProvider: config.routing.crossProviderCascade.modelMapping,
          }),
        ].map((g) => g.model),
      ),
    ].sort(),
    floorGaps: floorGaps(qualityTable(config.routing.dynamic.qualityTiers)).map(
      (gap) =>
        gap.servedBy
          ? `no model is rated "${gap.floor}": a ${gap.complexity} turn is routed to a "${gap.servedBy}" model (rate one in routing.dynamic.qualityTiers)`
          : `no model is rated "${gap.floor}" or better: a ${gap.complexity} turn stays where it is`,
    ),
  };
}

/** The requests recorded in a content log, one per line that has one. */
async function* recordedRequests(
  historyFile: string,
): AsyncGenerator<RecordedRequest> {
  const lines = createInterface({
    input: createReadStream(historyFile),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.includes('"content"')) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as {
        sessionId?: unknown;
        content?: { request?: unknown };
      };
      const request = parsed.content?.request;
      if (request !== null && typeof request === 'object') {
        yield {
          ...(typeof parsed.sessionId === 'string'
            ? { sessionId: parsed.sessionId }
            : {}),
          request,
        };
      }
    } catch {
      // A malformed line is skipped, not fatal.
    }
  }
}

/**
 * `aipp classifier-eval` (Task 111): run both classifier modes over the
 * requests in the content log and show where their verdicts differ. Local
 * files only; no model is called and no request text is printed.
 */
async function cmdClassifierEval(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  try {
    const { config } = loadConfig(file);
    const historyFile =
      flagValue(args, '--history') ?? dataFile(DATA_FILES.history);
    if (!existsSync(historyFile)) {
      io.err(
        `No content log at ${historyFile}. Turn content logging on (contentLog.enabled) and use the gateway for a while, or pass --history <file>.`,
      );
      return 1;
    }
    const comparison = await compareClassifiers(
      recordedRequests(historyFile),
      config.routing.classifier,
      estimateInputTokens,
    );
    io.out(
      `Classifier modes compared on ${historyFile} (in effect: ${config.routing.classifier.mode})`,
    );
    for (const line of comparisonLines(comparison)) {
      io.out(line);
    }
    return 0;
  } catch (error) {
    io.err(`classifier-eval failed: ${(error as Error).message}`);
    return 1;
  }
}

const MODELS_USAGE =
  'usage: aipp models status|refresh [--dry-run] [--snapshot <file>]';

/**
 * `aipp models` (Task 109): show the model catalogue in effect, or fetch
 * it anew from `models.catalogue.refreshUrl`. A refresh contacts that one
 * endpoint and nothing else; `--dry-run` downloads and checks but writes
 * nothing. The gateway reads the new file at its next start.
 */
async function cmdModels(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  try {
    const { config } = loadConfig(file);
    const now = deps.now?.() ?? new Date();
    const settings = config.models.catalogue;
    if (args[0] === 'status') {
      const stats = catalogueStats(config, now);
      let warnings = 0;
      const warned: string[] = [];
      const lines = catalogueLines(stats, (text) => {
        warnings += 1;
        warned.push(`  WARN ${text}`);
      });
      io.out('Model catalogue');
      for (const line of [lines[0], ...warned, ...lines.slice(1)]) {
        io.out(line);
      }
      io.out(`  sources: ${stats.sources.join('; ')}`);
      io.out(`  refresh endpoint: ${settings.refreshUrl} (${settings.format})`);
      return warnings > 0 ? 1 : 0;
    }
    if (args[0] !== 'refresh') {
      io.err(MODELS_USAGE);
      return 2;
    }
    const path = dataFile(CATALOGUE_FILE);
    const { catalogue } = catalogueInEffect(path, []);
    const fetched = await fetchCatalogue({
      url: settings.refreshUrl,
      format: settings.format,
      ...(settings.sha256 ? { pin: settings.sha256 } : {}),
      currentCount: catalogue.models.size,
      now,
      fetch:
        deps.catalogueFetch ?? ((url, init) => defaultEgressFetch()(url, init)),
    });
    io.out(`${fetched.models.length} model(s) from ${settings.refreshUrl}`);
    io.out(`SHA-256 of the download: ${fetched.sourceSha256}`);
    if (args.includes('--dry-run')) {
      io.out('dry run: nothing was written');
      return 0;
    }
    // For maintainers: the same records as a file to ship with the program
    // (src/models/catalogue-snapshot.json). The catalogue in use is not
    // touched.
    const snapshot = flagValue(args, '--snapshot');
    if (snapshot) {
      const { sha256: _sum, sourceSha256: _source, ...shippable } = fetched;
      writeFileSync(snapshot, JSON.stringify(shippable, null, 1) + '\n');
      io.out(`snapshot written to ${snapshot}`);
      return 0;
    }
    saveStoredCatalogue(path, fetched);
    io.out(`written to ${path}; the gateway reads it at its next start`);
    return 0;
  } catch (err) {
    if (err instanceof CatalogueRefreshError) {
      io.err(`error: ${err.message}; the catalogue in use is unchanged`);
      return 1;
    }
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp doctor` (Task 41): versions, network exposure, durability, egress
 * guard, credential modes and the spend guarantee scope. Exits 1 when it
 * finds something to fix. Prints whether secrets are configured, never them.
 */
function cmdDoctor(io: CliIO, file: string): number {
  try {
    const { config, warnings } = loadConfig(file);
    for (const w of warnings) {
      io.err(`warning: ${w}`);
    }
    // Only the provider list is needed here. Credentials are left out so an
    // unresolved credentialRef is reported as a warning below instead of
    // aborting the whole check.
    const providers = Object.fromEntries(
      Object.entries(
        config.providers as Record<string, ProviderEntryConfig | undefined>,
      ).map(([id, e]) => [id, e ? { ...e, credential: undefined } : e]),
    );
    const registry = buildProviderRegistry({
      env: process.env,
      providers,
      warn: (m) => io.err(`warning: ${m}`),
    });
    const disabled = registry.disabledIds();
    const pricing = new PriceSnapshotStore({
      path: dataFile('pricing-snapshot.json'),
    });
    pricing.load();
    return printReport(
      io,
      doctorReport(config, {
        version: PRODUCT_VERSION,
        nodeVersion: process.version,
        platform: `${process.platform}/${process.arch}`,
        env: process.env,
        providers: registry
          .ids()
          .sort()
          .map((id) => ({ id, disabled: disabled.has(id) })),
        keyEnv: providerKeyEnv(config.providers),
        pricing: pricing.stats(),
        catalogue: catalogueStats(config, new Date()),
        ...((policy) => ({
          policyLoaded: config.routing.policy.enforce && policy.policy !== null,
          policyProblems: policy.problems,
          policyNotes: policy.notes,
        }))(readPolicyFile()),
        stateFiles: unrestrictedStateFiles(configHome()),
      }),
    );
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp quota status` (Task 41): headroom per window after booked spend and
 * open liability, with unresolved (uncertain) calls listed first.
 */
/**
 * The ledger's current windows and open reservations, for the read-only
 * status commands (Task 54.13). A missing ledger means nothing was admitted
 * yet: it reads as empty and is not created.
 */
async function readLedgerStatus(): Promise<{
  totals: WindowTotals;
  open: Reservation[];
}> {
  const file = dataFile('budget.db');
  if (!existsSync(file)) {
    return {
      totals: {
        dailyCommitted: 0,
        dailyLiability: 0,
        hourlyCommitted: 0,
        hourlyLiability: 0,
        monthlyCommitted: 0,
        monthlyLiability: 0,
      },
      open: [],
    };
  }
  const db = openDb(file);
  try {
    const ledger = new SqliteLedgerStore(db);
    const now = Date.now();
    return {
      totals: ledger.totals(dailyWindow(now), hourlyWindow(now)),
      open: await ledger.listOpen(),
    };
  } finally {
    db.close();
  }
}

/**
 * `aipp window-burn` (Task 72): relate each 1% rise of a subscription window
 * to the requests that caused it, by model, to learn whether the window is
 * cost-weighted. Streams history.jsonl from the first logged reading on.
 */
/**
 * `aipp mcp` (Task 74.3): a stdio MCP server whose `council` tool relays to
 * the running gateway's `POST /api/council`. Messages use stdout; anything
 * for the user goes to stderr.
 */
async function cmdMcp(io: CliIO, file: string, deps: CliDeps): Promise<number> {
  let config: Config;
  try {
    config = loadConfig(file).config;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
  const env = deps.mcp?.env ?? process.env;
  // A wildcard bind is reached on loopback, like a loopback bind.
  const bind = config.server.host;
  const host =
    isLoopbackHost(bind) || bind === '0.0.0.0' || bind === '::'
      ? '127.0.0.1'
      : bind;
  const token = resolveSecret(config.server.accessToken);
  const defaultProject = projectFromHeader(env.AIPP_PROJECT);
  await serveMcp(
    deps.mcp?.input ?? process.stdin,
    deps.mcp?.output ?? process.stdout,
    {
      council: gatewayCouncil({
        baseUrl: `http://${host.includes(':') ? `[${host}]` : host}:${config.server.port}`,
        ...(token ? { token } : {}),
        ...(deps.mcp?.fetchImpl ? { fetchImpl: deps.mcp.fetchImpl } : {}),
      }),
      version: PRODUCT_VERSION,
      ...(defaultProject ? { defaultProject } : {}),
    },
  );
  return 0;
}

/**
 * Prices for the evaluation commands (replay-eval, council-eval): the worst
 * case of a call and the cost of a usage record, from the price snapshot.
 */
function evalPricing(): {
  estimate: (
    model: string,
    input: number,
    output: number,
  ) => number | undefined;
  price: (
    model: string,
    usage: Record<string, number | undefined>,
  ) => number | undefined;
} {
  const store = new PriceSnapshotStore({
    path: dataFile('pricing-snapshot.json'),
  });
  store.load();
  const snapshot = store.current();
  const providerOf = (model: string): string =>
    resolveModel(model)?.provider ?? familyOf(model);
  return {
    estimate: (model, input, output) => {
      const rates = snapshot
        ? ratesFor(snapshot, providerOf(model), model)
        : undefined;
      return rates?.input === undefined || rates.output === undefined
        ? undefined
        : input * rates.input + output * rates.output;
    },
    price: (model, usage) =>
      priceUsage(snapshot, {
        provider: providerOf(model),
        model,
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteShortTokens: usage.cache_creation_input_tokens ?? 0,
      }),
  };
}

/**
 * POST JSON to the running gateway, with its access token and the named
 * project (for data-region rules); a network failure reads as status 0.
 */
function gatewayPoster(
  config: Config,
  projectFlag: string | undefined,
  deps: CliDeps,
): (
  path: string,
  body: Record<string, unknown>,
) => Promise<{ status: number; body: string; latencyMs: number }> {
  const bind = config.server.host;
  const host =
    isLoopbackHost(bind) || bind === '0.0.0.0' || bind === '::'
      ? '127.0.0.1'
      : bind;
  const hostPart = host.includes(':') ? `[${host}]` : host;
  const base = `http://${hostPart}:${config.server.port}`;
  const token = resolveSecret(config.server.accessToken);
  const project = projectFromHeader(projectFlag);
  const doFetch = deps.fetchImpl ?? fetch;
  return async (path, body) => {
    const started = Date.now();
    try {
      const res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'x-aipp-token': token } : {}),
          ...(project ? { 'x-aipp-project': project } : {}),
        },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        body: await res.text(),
        latencyMs: Date.now() - started,
      };
    } catch {
      return { status: 0, body: '', latencyMs: Date.now() - started };
    }
  };
}

const REPLAY_USAGE =
  'usage: aipp replay-eval --candidates m1,m2 --judge m [--turns 40] [--seed 1]\n' +
  '       [--project name] [--max-tokens 4096] [--judge-max-tokens 4096]\n' +
  '       [--calibrate] [--approve-usd n]';

/**
 * `aipp replay-eval` (Task 71): replay real turns from the content log
 * against candidate models through the running gateway, judged blind
 * against the original answers. Without `--approve-usd` it only selects the
 * turns and prices the worst case; nothing is sent. `--calibrate` adds the
 * candidate `original`, which judges each original answer against itself
 * (Task 90): a fair judge scores it about even.
 */
async function cmdReplayEval(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  const candidates = (flagValue(args, '--candidates') ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  if (args.includes('--calibrate')) {
    candidates.unshift(CALIBRATION_CANDIDATE);
  }
  const judge = flagValue(args, '--judge');
  const num = (flag: string, fallback: number): number => {
    const v = flagValue(args, flag);
    return v === undefined ? fallback : Number(v);
  };
  const limit = num('--turns', 40);
  const seed = num('--seed', 1);
  const maxTokens = num('--max-tokens', 4096);
  const judgeMaxTokens = num('--judge-max-tokens', DEFAULT_JUDGE_MAX_TOKENS);
  const approveRaw = flagValue(args, '--approve-usd');
  const approvedUsd = approveRaw === undefined ? undefined : Number(approveRaw);
  if (
    candidates.length === 0 ||
    !judge ||
    ![limit, seed, maxTokens, judgeMaxTokens].every(
      (n) => Number.isInteger(n) && n > 0,
    ) ||
    (approvedUsd !== undefined && !(approvedUsd > 0))
  ) {
    io.err(REPLAY_USAGE);
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(file).config;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
  const historyFile = dataFile('history.jsonl');
  if (!existsSync(historyFile)) {
    io.err(
      'No content log (history.jsonl) to replay; turn content logging on.',
    );
    return 1;
  }
  const { estimate, price } = evalPricing();
  const turns = await selectTurns(historyFile, { limit, seed });
  const settings = {
    candidates,
    judge,
    maxTokens,
    judgeMaxTokens,
    ...(approvedUsd !== undefined ? { approvedUsd } : {}),
  };
  let est;
  try {
    est = estimateRun(turns, settings, { estimate });
  } catch (err) {
    io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const sessions = new Set(turns.map((t) => t.sessionId ?? t.id)).size;
  io.out(
    `${turns.length} turns from ${sessions} sessions (seed ${seed}); ` +
      `${est.calls} calls, worst case $${est.worstCaseUsd.toFixed(2)}`,
  );
  if (est.unpriced.length > 0) {
    io.out(`no price for: ${est.unpriced.join(', ')}`);
  }
  if (approvedUsd === undefined) {
    io.out(
      'Dry run: nothing was sent. Real session content goes to the candidate ' +
        'providers; rerun with --approve-usd <amount> to spend up to that amount.',
    );
    return 0;
  }
  if (est.unpriced.length > 0) {
    io.err('error: every model needs a price to keep to the approved amount');
    return 1;
  }
  const post = gatewayPoster(config, flagValue(args, '--project'), deps);
  const { reports, spentUsd, stopped } = await runReplay(turns, settings, {
    estimate,
    price,
    send: (body) => post('/v1/messages', body),
    progress: (line) => io.err(line),
  });
  for (const line of replayReportLines(reports)) {
    io.out(line);
  }
  io.out(
    `spent $${spentUsd.toFixed(4)} of $${approvedUsd}` +
      (stopped ? '; stopped before the approved amount' : ''),
  );
  // The report keeps turn ids and scores only, never content.
  const stamp = new Date().toISOString().split(':').join('-');
  const reportFile = dataFile(`replay-eval-${stamp}.json`);
  writeFileSync(
    reportFile,
    JSON.stringify({ settings, seed, spentUsd, stopped, reports }, null, 2),
  );
  io.out(`report: ${reportFile}`);
  return 0;
}

const COUNCIL_EVAL_USAGE =
  'usage: aipp council-eval --judge m [--baselines claude-opus-5-5,claude-sonnet-5-5]\n' +
  '       [--questions 40] [--seed 1] [--max-tokens 4096] [--judge-max-tokens 4096]\n' +
  '       [--source transcripts|history] [--transcripts dir] [--per-session 3]\n' +
  '       [--cap-usd n] [--project name] [--approve-usd n]';

/**
 * `aipp council-eval` (Task 79, phase 1): hard questions typed in Claude
 * Code (its transcripts by default, or the content log), answered by each
 * baseline model and by the council through the
 * running gateway, judged blind. Without `--approve-usd` it only selects
 * the questions and prices the worst case; nothing is sent.
 */
async function cmdCouncilEval(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  const baselines = (
    flagValue(args, '--baselines') ?? 'claude-opus-5-5,claude-sonnet-5-5'
  )
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const judge = flagValue(args, '--judge');
  const num = (flag: string, fallback: number): number => {
    const v = flagValue(args, flag);
    return v === undefined ? fallback : Number(v);
  };
  const limit = num('--questions', 40);
  const seed = num('--seed', 1);
  const maxTokens = num('--max-tokens', 4096);
  const judgeMaxTokens = num('--judge-max-tokens', DEFAULT_JUDGE_MAX_TOKENS);
  const perSession = num('--per-session', DEFAULT_PER_SESSION);
  const source = flagValue(args, '--source') ?? 'transcripts';
  const approveRaw = flagValue(args, '--approve-usd');
  const approvedUsd = approveRaw === undefined ? undefined : Number(approveRaw);
  const capRaw = flagValue(args, '--cap-usd');
  if (
    baselines.length === 0 ||
    !judge ||
    (source !== 'transcripts' && source !== 'history') ||
    ![limit, seed, maxTokens, judgeMaxTokens, perSession].every(
      (n) => Number.isInteger(n) && n > 0,
    ) ||
    (approvedUsd !== undefined && !(approvedUsd > 0)) ||
    (capRaw !== undefined && !(Number(capRaw) > 0))
  ) {
    io.err(COUNCIL_EVAL_USAGE);
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(file).config;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
  const from =
    source === 'history'
      ? dataFile('history.jsonl')
      : (flagValue(args, '--transcripts') ??
        join(homedir(), '.claude', 'projects'));
  if (!existsSync(from)) {
    io.err(`No ${source} to take questions from: ${from}`);
    return 1;
  }
  // The council's own cap bounds each run; a lower --cap-usd tightens it.
  const councilCapUsd = Math.min(
    config.council.maxCostUsd,
    capRaw === undefined ? Infinity : Number(capRaw),
  );
  const { estimate, price } = evalPricing();
  const questions = await selectHardQuestions(
    source === 'history' ? historyQuestions(from) : transcriptQuestions(from),
    { limit, seed, perSession },
  );
  const settings: CouncilEvalSettings = {
    baselines,
    judge,
    maxTokens,
    judgeMaxTokens,
    councilCapUsd,
    councilModels: [...config.council.proposers, config.council.chairman],
    ...(approvedUsd !== undefined ? { approvedUsd } : {}),
  };
  let est;
  try {
    est = estimateCouncilEval(questions, settings, { estimate });
  } catch (err) {
    io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const sessions = new Set(questions.map((q) => q.sessionId ?? q.id)).size;
  io.out(
    `${questions.length} hard questions from ${sessions} sessions (seed ${seed}); ` +
      `${est.calls} calls, worst case $${est.worstCaseUsd.toFixed(2)} ` +
      `(council capped at $${councilCapUsd} a question)`,
  );
  if (est.unpriced.length > 0) {
    io.out(`no price for: ${est.unpriced.join(', ')}`);
  }
  if (!config.council.enabled) {
    io.out('The council is off (council.enabled); a real run needs it on.');
  }
  if (approvedUsd === undefined) {
    io.out(
      'Dry run: nothing was sent. Real session content goes to the council ' +
        'and baseline providers; rerun with --approve-usd <amount> to spend up to that amount.',
    );
    return 0;
  }
  if (!config.council.enabled) {
    io.err('error: turn the council on (council.enabled) before a real run');
    return 1;
  }
  if (est.unpriced.length > 0) {
    io.err('error: every model needs a price to keep to the approved amount');
    return 1;
  }
  const post = gatewayPoster(config, flagValue(args, '--project'), deps);
  const project = projectFromHeader(flagValue(args, '--project'));
  const { results, report } = await runCouncilEval(questions, settings, {
    estimate,
    price,
    send: (body) => post('/v1/messages', body),
    council: (body) =>
      post('/api/council', { ...body, ...(project ? { project } : {}) }),
    progress: (line) => io.err(line),
  });
  for (const line of councilEvalLines(report)) {
    io.out(line);
  }
  io.out(
    `spent $${report.spentUsd.toFixed(4)} of $${approvedUsd}` +
      (report.stopped ? '; stopped before the approved amount' : ''),
  );
  // The report keeps question ids and scores only, never content.
  const stamp = new Date().toISOString().split(':').join('-');
  const reportFile = dataFile(`council-eval-${stamp}.json`);
  writeFileSync(
    reportFile,
    JSON.stringify({ settings, seed, report, results }, null, 2),
  );
  io.out(`report: ${reportFile}`);
  return 0;
}

async function cmdWindowBurn(io: CliIO): Promise<number> {
  const burnFile = dataFile(BURN_FILE);
  if (!existsSync(burnFile)) {
    io.out(
      'No window-burn log yet: it starts with the next subscription response.',
    );
    return 0;
  }
  const intervals = burnIntervals(parseBurnLog(readFileSync(burnFile, 'utf8')));
  const since = Math.min(...intervals.map((i) => i.from), Infinity);
  const requests: BurnRequest[] = [];
  const historyFile = dataFile('history.jsonl');
  if (Number.isFinite(since) && existsSync(historyFile)) {
    const lines = createInterface({
      input: createReadStream(historyFile, 'utf8'),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      const r = parseHistoryLine(line);
      if (r && r.ts > since) {
        requests.push(r);
      }
    }
    requests.sort((a, b) => a.ts - b.ts);
  }
  const pricing = new PriceSnapshotStore({
    path: dataFile('pricing-snapshot.json'),
  });
  pricing.load();
  for (const line of burnReportLines(
    summarizeBurn(attribute(intervals, requests, pricing.current())),
  )) {
    io.out(line);
  }
  return 0;
}

async function cmdQuota(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  if (args[0] !== 'status') {
    io.err('usage: aipp quota status');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const { totals, open } = await readLedgerStatus();
    const code = printReport(
      io,
      quotaReport({ budget: config.budget, totals, open }),
    );
    // Task 67: the subscription plan's own windows, as last read from a
    // subscription response. Informational: they do not change the exit code.
    if (config.subscriptionWindows.enabled) {
      io.out('');
      for (const line of windowReportLines(
        readWindowSnapshots(dataFile(WINDOWS_FILE)),
        config.subscriptionWindows.thresholds,
        Date.now(),
      )) {
        io.out(line);
      }
    }
    return code;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/** Providers that never hold prepaid money: local runtimes. */
const NO_ACCOUNT_PROVIDERS = new Set(['ollama']);

/**
 * `aipp balance` (Task 81): money left on each provider account. Live where
 * the provider has a balance endpoint, otherwise estimated from
 * `providers.<id>.prepaid`. Reads only; spends nothing.
 */
async function cmdBalance(
  io: CliIO,
  file: string,
  fetchFn: BalanceFetch = (url, init) => fetch(url, init),
): Promise<number> {
  try {
    const { config } = loadConfig(file);
    const providers = config.providers as Record<
      string,
      | {
          enabled?: boolean;
          prepaid?: { amountUsd: number; asOf: string };
        }
      | undefined
    >;
    const env = envWithCredentials(process.env, providers, () => undefined);
    // Task 114: providers the configuration defines are accounts too. None
    // has a live balance reader, so their key is never sent from here.
    const keyEnvs = providerKeyEnv(config.providers);
    const ids = Object.keys(keyEnvs).filter((id) => {
      const entry = providers[id];
      if (NO_ACCOUNT_PROVIDERS.has(id) || entry?.enabled === false) {
        return false;
      }
      const keyEnv = keyEnvs[id];
      return Boolean((keyEnv && env[keyEnv]) || entry?.prepaid);
    });
    const ledgerFile = dataFile('budget.db');
    const db = existsSync(ledgerFile) ? openDb(ledgerFile) : undefined;
    try {
      const ledger = db ? new SqliteLedgerStore(db) : undefined;
      const now = new Date();
      const rows = await collectBalances({
        providers: ids,
        keyFor: (id) => {
          const keyEnv = keyEnvs[id];
          return keyEnv ? env[keyEnv] : undefined;
        },
        prepaidFor: (id) => providers[id]?.prepaid,
        spendSince: (since) => ledger?.spendByProvider(since) ?? {},
        monthStartMs: new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
        fetchFn,
      });
      for (const line of balanceReportLines(rows)) {
        io.out(line);
      }
      return 0;
    } finally {
      db?.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp proxy init [--rotate]` and `aipp proxy status` (Task 82): the Claude
 * Code proxy's authority and token. `connect claude` runs init itself; a
 * rotation needs `aipp connect claude` again so Claude Code gets the new
 * token, and a gateway restart so the proxy loads it.
 */
async function cmdProxy(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  const sub = args[0];
  if (
    !(sub === 'init' || sub === 'status') ||
    args.slice(1).some((a) => a !== '--rotate') ||
    (sub === 'status' && args.length > 1)
  ) {
    io.err('usage: aipp proxy init [--rotate] | aipp proxy status');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const files = proxyFiles(configHome());
    if (sub === 'init') {
      const r = initProxyState(configHome(), {
        rotate: args.includes('--rotate'),
      });
      for (const f of r.unsecured) {
        io.err(
          `warning: could not restrict ${f} to your user; check its permissions`,
        );
      }
      io.out(
        r.created
          ? `proxy: authority and token written to ${files.dir}`
          : `proxy: already initialized (${files.dir}); --rotate replaces both`,
      );
      if (r.created) {
        io.out(
          '  Run aipp connect claude again for each connected scope, then restart the gateway.',
        );
      }
      return 0;
    }
    const state = loadProxyState(configHome());
    const listening = await (deps.probePort ?? defaultPortProbe)(
      config.proxy.host,
      config.proxy.port,
    );
    io.out(
      `proxy: ${config.proxy.enabled ? 'enabled' : 'disabled'} in config, ` +
        `${state ? 'initialized' : 'not initialized'}, port ${config.proxy.port} ` +
        `${listening ? 'answering' : 'not answering'}`,
    );
    if (state) {
      const cert = new X509Certificate(state.authority.certPem);
      io.out(`  authority: ${cert.subject.replace(/^CN=/, '')}`);
      io.out(`  valid until ${cert.validTo}; certificate ${files.caCert}`);
      io.out(
        `  intercepts: ${INTERCEPT_HOSTS.join(', ')}; every other host is tunnelled unread`,
      );
    }
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

const CONNECT_USAGE =
  'usage: aipp connect claude [--project] [--base-url] | aipp connect codex | aipp connect --status\n' +
  '       aipp disconnect claude [--project] | aipp disconnect codex';

/** A host for a URL: IPv6 literals go in brackets. */
function urlHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

/** Whether something accepts TCP connections on host:port (2 s timeout). */
function defaultPortProbe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(2000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Probe the gateway's health endpoint (3 s timeout). */
async function defaultProbe(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function connectPaths(deps: CliDeps): ConnectPaths {
  return {
    home: deps.homeDir ?? homedir(),
    aippHome: configHome(),
    cwd: deps.cwd ?? process.cwd(),
  };
}

function printConnect(io: CliIO, r: ConnectResult): void {
  const verb = {
    connected: 'now uses the gateway',
    already: 'already uses the gateway',
    disconnected: 'restored',
    'not-connected': 'was not connected by aipp; nothing to undo',
    changed: 'was changed since aipp connected it; left as it is',
  }[r.outcome];
  io.out(`${r.tool}: ${verb} (${r.file})`);
  if (r.note) {
    io.out(`  ${r.note}`);
  }
}

/**
 * `aipp connect` / `aipp disconnect` (Task 66): point Claude Code or Codex at
 * the local gateway, or put back what was there. Connecting needs a loopback
 * bind (a LAN bind needs the gateway token, which aipp will not write into a
 * tool's plain-text config) and a gateway that answers its health check.
 */
async function cmdConnect(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
  connect: boolean,
): Promise<number> {
  const tool = args[0] as ConnectTool | '--status' | undefined;
  const project = args.includes('--project');
  const baseUrlMode = args.includes('--base-url');
  const extra = args
    .slice(1)
    .filter((a) => a !== '--project' && a !== '--base-url');
  if (
    (tool !== 'claude' &&
      tool !== 'codex' &&
      !(connect && tool === '--status')) ||
    extra.length > 0 ||
    (project && tool !== 'claude') ||
    (baseUrlMode && (tool !== 'claude' || !connect))
  ) {
    io.err(CONNECT_USAGE);
    return 2;
  }
  const paths = connectPaths(deps);
  try {
    const { config } = loadConfig(file);
    const url = `http://127.0.0.1:${config.server.port}`;
    if (tool === '--status') {
      const up = await (deps.probeHealth ?? defaultProbe)(url);
      io.out(`gateway ${url}: ${up ? 'answering' : 'not answering'}`);
      const describe = (projectScope: boolean): string => {
        const base = claudeSettingsFile(paths, projectScope);
        const local = claudeProxySettingsFile(paths, projectScope);
        const proxied = claudeProxyUrl(local);
        const baseUrl = claudeBaseUrl(base);
        if (proxied && baseUrl) {
          return `proxy ${proxied} AND base URL ${baseUrl} (Remote Control off)  ${local}`;
        }
        if (proxied) {
          return `proxy ${proxied} (Remote Control available)  ${local}`;
        }
        return baseUrl
          ? `${baseUrl} (base URL; Remote Control off)  ${base}`
          : `direct  ${base}`;
      };
      io.out(`claude (user):    ${describe(false)}`);
      if (claudeSettingsFile(paths, true) !== claudeSettingsFile(paths)) {
        io.out(`claude (project): ${describe(true)}`);
      }
      const mode = codexAuthMode(paths);
      io.out(
        `codex:            ${codexBaseUrl(codexConfigFile(paths)) ?? 'direct'}` +
          (mode ? `  (login: ${mode})` : ''),
      );
      return 0;
    }
    if (!connect) {
      if (tool === 'claude') {
        // Either mode may be active; undo whichever aipp recorded.
        const proxied = disconnectClaudeProxy(paths, project);
        const based = disconnectClaude(paths, project);
        const done = [proxied, based].filter(
          (r) => r.outcome !== 'not-connected',
        );
        for (const r of done.length > 0 ? done : [based]) {
          printConnect(io, r);
        }
      } else {
        printConnect(io, disconnectCodex(paths));
      }
      return 0;
    }
    if (tool === 'claude' && !baseUrlMode && config.proxy.enabled) {
      if (!(await (deps.probeHealth ?? defaultProbe)(url))) {
        io.err(
          `error: no gateway answers at ${url}. Start it first (aipp start, or ` +
            'aipp service install), so Claude Code is never pointed at a dead proxy.',
        );
        return 1;
      }
      const init = initProxyState(configHome());
      for (const f of init.unsecured) {
        io.err(
          `warning: could not restrict ${f} to your user; check its permissions`,
        );
      }
      const proxyUrl = `http://${PROXY_USER}:${init.state.token}@${urlHost(config.proxy.host)}:${config.proxy.port}`;
      printConnect(
        io,
        connectClaudeProxy(
          paths,
          { proxyUrl, caFile: init.state.files.caCert },
          project,
        ),
      );
      if (
        init.created ||
        !(await (deps.probePort ?? defaultPortProbe)(
          config.proxy.host,
          config.proxy.port,
        ))
      ) {
        io.out(
          '  The gateway starts the proxy when it starts: restart it now ' +
            '(stop and start aipp, or log off and on with the service).',
        );
      }
      return 0;
    }
    if (!isLoopbackHost(config.server.host)) {
      io.err(
        `error: the gateway binds ${config.server.host}, so clients must send ` +
          'its access token. aipp will not write the token into a plain-text ' +
          'tool config: set it yourself (Claude Code: ANTHROPIC_CUSTOM_HEADERS ' +
          '"x-aipp-token: <token>"; Codex: env_http_headers). See docs/connect.md.',
      );
      return 1;
    }
    if (!(await (deps.probeHealth ?? defaultProbe)(url))) {
      io.err(
        `error: no gateway answers at ${url}. Start it first (aipp start, or ` +
          'aipp service install), so the tool is never pointed at a dead port.',
      );
      return 1;
    }
    printConnect(
      io,
      tool === 'claude'
        ? connectClaude(paths, url, project)
        : connectCodex(paths, url),
    );
    return 0;
  } catch (err) {
    io.err(
      `error: ${err instanceof ConnectError ? err.message : redactError(err)}`,
    );
    return 1;
  }
}

/** The real service host: runs commands and launches detached processes. */
const defaultServiceHost: ServiceHost = {
  run: (command, args) =>
    spawnSync(command, args, { stdio: 'ignore' }).status ?? 1,
  spawnDetached: (command, args) => {
    spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  },
};

/** Shadow decisions from the log; unreadable lines are skipped. */
function readShadowDecisions(file: string): ShadowDecision[] {
  const out: ShadowDecision[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line) as Partial<ShadowDecision>;
      if (
        typeof d.sessionId === 'string' &&
        typeof d.ts === 'string' &&
        typeof d.requested === 'string' &&
        typeof d.choice === 'string'
      ) {
        out.push({
          ts: d.ts,
          sessionId: d.sessionId,
          requested: d.requested,
          choice: d.choice,
          stay: d.stay === true,
          subscription: d.subscription === true,
          ...(typeof d.downshift === 'string'
            ? { downshift: d.downshift }
            : {}),
        });
      }
    } catch {
      // A torn last line from a crash; the rest is still good.
    }
  }
  return out;
}

const SAVINGS_USAGE = 'usage: aipp savings [--days <n>] [--top <n>] [--json]';

/** A positive integer flag value, or undefined when invalid. */
function positiveInt(value: string | undefined): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * `aipp savings` (Task 65): price the history log's requests at the served
 * and at the requested model and report the naive routing saving, overall
 * and per session. Reads local files only; no egress.
 */
async function cmdSavings(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  let days = 30;
  let top = 10;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = a === '--days' || a === '--top' ? positiveInt(args[++i]) : 0;
    if (a === '--json') {
      json = true;
    } else if (a === '--days' && value) {
      days = value;
    } else if (a === '--top' && value) {
      top = value;
    } else {
      io.err(SAVINGS_USAGE);
      return 2;
    }
  }
  try {
    const { config } = loadConfig(file);
    const pricing = new PriceSnapshotStore({
      path: dataFile('pricing-snapshot.json'),
    });
    pricing.load();
    const snapshot = pricing.current();
    // Read once, without request content: the reports need metadata only and
    // the log can be gigabytes when content logging is on (Task 84).
    const history = await readHistory(
      dataFile(DATA_FILES.history),
      Number.POSITIVE_INFINITY,
      { dropContent: true },
    );
    const report = buildSavingsReport(history, snapshot, {
      since: new Date(Date.now() - days * 86_400_000),
      resolveRequested: (model) =>
        resolveModel(model, { overrides: config.models.overrides }) ??
        undefined,
    });
    // Task 68.3: dynamic routing's shadow decisions, when any were logged.
    const shadowFile = dataFile(SHADOW_FILE);
    const shadow = existsSync(shadowFile)
      ? buildShadowReport(readShadowDecisions(shadowFile), history, snapshot, {
          since: new Date(Date.now() - days * 86_400_000),
        })
      : undefined;
    if (json) {
      io.out(
        JSON.stringify({
          days,
          pricesAvailable: snapshot !== undefined,
          ...report,
          ...(shadow ? { shadow } : {}),
        }),
      );
      return 0;
    }
    const printed = savingsReport(report, {
      days,
      top,
      priced: snapshot !== undefined,
    });
    if (shadow) {
      printed.lines.push(...shadowLines(shadow));
    }
    return printReport(io, printed);
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

const OVERFLOW_USAGE = 'usage: aipp overflow [--json]';

/**
 * `aipp overflow` (Task 73.4): live overflow's sessions, requests and spend
 * this month against the overflow cap, for the canary review. Reads local
 * files only and never writes the gateway's.
 */
async function cmdOverflow(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  const json = args.length === 1 && args[0] === '--json';
  if (args.length > 0 && !json) {
    io.err(OVERFLOW_USAGE);
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const cfg = config.routing.dynamic;
    const decisions = new OverflowDecisionStore({
      file: dataFile(OVERFLOW_DECISIONS_FILE),
      readOnly: true,
    }).all();
    // Spend is read, never booked here: nothing is priced.
    const spentUsd = new OverflowSpend({
      file: dataFile(OVERFLOW_SPEND_FILE),
      price: () => undefined,
    }).spent();
    const report = buildOverflowReport({
      mode: cfg.mode,
      canaryPercent: cfg.canaryPercent,
      capUsd: cfg.overflowMonthlyUsd,
      spentUsd,
      month: monthKey(Date.now()),
      decisions,
      attempts: await readOverflowAttempts(dataFile(DATA_FILES.routingLog)),
    });
    if (json) {
      io.out(JSON.stringify(report));
      return 0;
    }
    for (const line of overflowLines(report)) {
      io.out(line);
    }
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

const EXPLAIN_USAGE =
  'usage: aipp policy explain <model> [--surface messages|responses|chat] ' +
  '[--prompt <text>] [--body <file.json>] [--header <name>=<value>]...';

/** A minimal request body for `policy explain`, per surface. */
function explainBody(
  surface: ContinuationSurface,
  model: string,
  prompt: string,
): Record<string, unknown> {
  if (surface === 'openai_responses') {
    return { model, input: prompt, max_output_tokens: 1024 };
  }
  return {
    model,
    max_tokens: 1024,
    messages: [{ role: 'user', content: prompt }],
  };
}

/**
 * `aipp policy explain` (Task 41): candidates in order, exclusion reasons,
 * transforms and admission math for one request, computed by the gateway's
 * own routing code without sending anything.
 */
async function cmdPolicyExplain(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  const surfaces: Record<string, ContinuationSurface> = {
    messages: 'anthropic_messages',
    responses: 'openai_responses',
    chat: 'openai_chat',
  };
  let model: string | undefined;
  let surface: ContinuationSurface = 'anthropic_messages';
  let prompt = 'hello';
  let bodyFile: string | undefined;
  const headers: Record<string, string> = {};
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--surface' && surfaces[args[i + 1] ?? '']) {
      surface = surfaces[args[++i]];
    } else if (a === '--prompt' && args[i + 1] !== undefined) {
      prompt = args[++i];
    } else if (a === '--body' && args[i + 1] !== undefined) {
      bodyFile = args[++i];
    } else if (a === '--header' && (args[i + 1] ?? '').includes('=')) {
      const [name, ...rest] = args[++i].split('=');
      headers[name.toLowerCase()] = rest.join('=');
    } else if (!a.startsWith('--') && model === undefined) {
      model = a;
    } else {
      io.err(EXPLAIN_USAGE);
      return 2;
    }
  }
  if (!model && !bodyFile) {
    io.err(EXPLAIN_USAGE);
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const body = bodyFile
      ? (JSON.parse(readFileSync(bodyFile, 'utf8')) as Record<string, unknown>)
      : explainBody(surface, model as string, prompt);
    if (model) {
      body.model = model;
    }
    const gateway = createGateway({
      config,
      registry: buildProviderRegistry({
        env: process.env,
        providers: config.providers as Record<string, ProviderEntryConfig>,
      }),
      transport: async () => {
        throw new Error('policy explain never dispatches');
      },
    });
    // Read-only: the ledger is not created when missing.
    let totals: WindowTotals | undefined;
    const ledgerFile = dataFile('budget.db');
    if (existsSync(ledgerFile)) {
      const db = openDb(ledgerFile);
      try {
        const now = Date.now();
        totals = new SqliteLedgerStore(db).totals(
          dailyWindow(now),
          hourlyWindow(now),
        );
      } finally {
        db.close();
      }
    }
    const explanation = gateway.explain({
      surface,
      body,
      headers,
      budget: explainBudgetState(config.budget, totals),
    });
    if (!explanation) {
      io.err(`error: unknown model "${String(body.model)}"`);
      return 1;
    }
    const pricing = new PriceSnapshotStore({
      path: dataFile('pricing-snapshot.json'),
    });
    pricing.load();
    const snapshot = pricing.current();
    const settings = config.budget.admission;
    const liability = explanation.hops.map((hop) =>
      estimateLiability(
        snapshot,
        { provider: hop.provider, model: hop.model, body },
        settings,
      ),
    );
    return printReport(
      io,
      explainReport(explanation, {
        budget: config.budget,
        liability,
        ...(totals ? { totals } : {}),
      }),
    );
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

async function cmdBudget(args: string[], io: CliIO): Promise<number> {
  const sub = args[0];
  if (sub !== 'status' && sub !== 'release') {
    io.err(BUDGET_USAGE);
    return 2;
  }
  let reason: string | undefined;
  let actual: number | undefined;
  const id = sub === 'release' ? args[1] : undefined;
  for (let i = sub === 'release' ? 2 : 1; i < args.length; i++) {
    if (args[i] === '--reason') {
      reason = args[++i];
    } else if (args[i] === '--actual') {
      actual = Number(args[++i]);
    } else {
      io.err(BUDGET_USAGE);
      return 2;
    }
  }
  if (
    sub === 'release' &&
    (!id ||
      !reason ||
      (actual !== undefined && !(Number.isFinite(actual) && actual >= 0)))
  ) {
    io.err(BUDGET_USAGE);
    return 2;
  }
  try {
    if (sub !== 'release') {
      const { totals: t, open } = await readLedgerStatus();
      io.out('Spend admission is best-effort, not a spend guarantee.');
      io.out(
        `today: booked ${usd(t.dailyCommitted)}  open liability ${usd(t.dailyLiability)}`,
      );
      io.out(
        `this hour: booked ${usd(t.hourlyCommitted)}  open liability ${usd(t.hourlyLiability)}`,
      );
      io.out(
        `this month: booked ${usd(t.monthlyCommitted)}  open liability ${usd(t.monthlyLiability)}`,
      );
      io.out(`open reservations: ${open.length}`);
      for (const r of open) {
        io.out(
          `  ${r.id}  ${r.state}  ${usd(r.liabilityUsd, 6)}  ${r.provider}/${r.model}  ${new Date(r.createdAt).toISOString()}`,
        );
      }
      return 0;
    }
    const db = openDb(dataFile('budget.db'));
    try {
      const ledger = new SqliteLedgerStore(db);
      const released = await ledger.manualRelease(
        id as string,
        {
          reason: reason as string,
          actor: cliActor(),
          ...(actual !== undefined ? { actualUsd: actual } : {}),
        },
        Date.now(),
      );
      io.out(
        `released ${released.id}: liability ${usd(released.liabilityUsd, 6)} cleared` +
          (actual !== undefined ? `, ${usd(actual, 6)} booked` : ''),
      );
      return 0;
    } finally {
      db.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp mesh status|on|off` -- toggle the LOCAL mesh learning store. The legacy
 * sync/contribute commands are gone with the remote-sync deletion; this command
 * only edits local config and performs no network egress.
 */
function cmdMesh(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub !== 'status' && sub !== 'on' && sub !== 'off') {
    io.err('usage: aipp mesh status|on|off');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    if (sub === 'status') {
      io.out(`mesh is ${config.mesh.enabled ? 'on' : 'off'} (local-only)`);
      return 0;
    }
    config.mesh.enabled = sub === 'on';
    saveConfig(config, file);
    io.out(`mesh is now ${sub}`);
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp service template [--platform systemd|launchd|windows]` -- print a
 * run-at-boot service definition for the host (FR-OPS-006). Installation needs
 * elevation and is a documented manual step, so this command only prints the
 * template and the exact install command; it performs no privileged action.
 */
const SERVICE_USAGE =
  'usage: aipp service install|uninstall|status | aipp service template [--platform systemd|launchd|windows]';

function cmdService(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): number {
  const sub = args[0];
  if (sub === 'install' || sub === 'uninstall' || sub === 'status') {
    try {
      const { config } = loadConfig(file);
      const input = {
        platform: detectPlatform(),
        nodePath: process.execPath,
        cliPath: join(__dirname, 'aipp.js'),
        aippHome: configHome(),
        home: deps.homeDir ?? homedir(),
        appData: deps.appData ?? process.env.APPDATA,
        port: config.server.port,
      };
      if (sub === 'status') {
        io.out(
          `service (${input.platform}): ${serviceInstalled(input) ? 'installed' : 'not installed'}`,
        );
        return 0;
      }
      const host = deps.serviceHost ?? defaultServiceHost;
      const result =
        sub === 'install'
          ? installService(input, host)
          : uninstallService(input, host);
      for (const f of result.files) {
        io.out(`${sub === 'install' ? 'wrote' : 'removed'} ${f}`);
      }
      for (const c of result.commands) {
        io.out(`ran ${c}`);
      }
      io.out(
        sub === 'install'
          ? 'The gateway now starts at logon and is started now.'
          : 'Removed. A running gateway keeps running until stopped or logoff.',
      );
      return 0;
    } catch (err) {
      io.err(`error: ${redactError(err)}`);
      return 1;
    }
  }
  if (sub !== 'template') {
    io.err(SERVICE_USAGE);
    return 2;
  }
  const requested = flagValue(args, '--platform');
  const valid: ServicePlatform[] = ['systemd', 'launchd', 'windows'];
  const platform: ServicePlatform =
    requested && (valid as string[]).includes(requested)
      ? (requested as ServicePlatform)
      : detectPlatform();
  const cliPath = join(__dirname, 'aipp.js');
  const template = serviceTemplate(platform, {
    nodePath: process.execPath,
    cliPath,
  });
  const fileHint =
    platform === 'windows'
      ? join(configHome(), 'aiproviderproxy-task.xml')
      : 'the location below';
  io.out(template);
  io.err(`# ${platform}: ${installHint(platform, fileHint)}`);
  return 0;
}

function cmdMigrate(args: string[], io: CliIO): number {
  try {
    const result = migrateFromRelayplane({ force: args.includes('--force') });
    io.out(formatMigrationResult(result));
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * Run the CLI. Returns a process exit code; never throws for ordinary command
 * errors (they are printed and mapped to a non-zero code).
 */
export async function runCli(
  argv: string[],
  deps: CliDeps = {},
): Promise<number> {
  const io = deps.io ?? defaultIO();
  const file = deps.configFile ?? configPath();

  const [command, ...args] = argv;

  if (
    command === undefined ||
    command === 'help' ||
    command === '--help' ||
    command === '-h'
  ) {
    io.out(helpText());
    return 0;
  }
  if (command === 'version' || command === '--version' || command === '-v') {
    return cmdVersion(io);
  }
  if ((REMOVED_COMMANDS as readonly string[]).includes(command)) {
    io.err(
      `"${command}" was removed: aiproviderproxy has no cloud account, ` +
        'telemetry, or auto-update. See docs/migration.md.',
    );
    return 2;
  }
  switch (command) {
    case 'start':
      return cmdStart(args, io, deps);
    case 'config':
      if (args[0] === 'show') {
        return cmdConfigShow(io, file);
      }
      if (args[0] === 'schema') {
        io.out(configJsonSchemaText().trimEnd());
        return 0;
      }
      io.err('usage: aipp config show|schema');
      return 2;
    case 'content-log':
      return cmdContentLog(args, io, file);
    case 'tokemetry':
      return cmdTokemetry(args, io, deps);
    case 'policy':
      return args[0] === 'explain'
        ? cmdPolicyExplain(args, io, file)
        : cmdPolicy(args, io);
    case 'quota':
      return cmdQuota(args, io, file);
    case 'balance':
      return cmdBalance(io, file);
    case 'proxy':
      return cmdProxy(args, io, file, deps);
    case 'savings':
      return cmdSavings(args, io, file);
    case 'overflow':
      return cmdOverflow(args, io, file);
    case 'window-burn':
      return cmdWindowBurn(io);
    case 'mcp':
      return cmdMcp(io, file, deps);
    case 'replay-eval':
      return cmdReplayEval(args, io, file, deps);
    case 'council-eval':
      return cmdCouncilEval(args, io, file, deps);
    case 'doctor':
      return cmdDoctor(io, file);
    case 'models':
      return cmdModels(args, io, file, deps);
    case 'classifier-eval':
      return cmdClassifierEval(args, io, file);
    case 'alerts':
      return cmdAlerts(args, io, file);
    case 'cache':
      return cmdCache(args, io, file);
    case 'budget':
      return cmdBudget(args, io);
    case 'mesh':
      return cmdMesh(args, io, file);
    case 'service':
      return cmdService(args, io, file, deps);
    case 'connect':
      return cmdConnect(args, io, file, deps, true);
    case 'disconnect':
      return cmdConnect(args, io, file, deps, false);
    case 'migrate-from-relayplane':
      return cmdMigrate(args, io);
    default:
      io.err(`unknown command "${command}". Run "aipp help".`);
      return 2;
  }
}
