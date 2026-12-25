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
 *
 * Layout (Task 114): this module holds the command list, the help text and
 * the dispatch. Each group of commands is a module under `commands/`
 * (start, config, tokemetry, policy, stores, budget, diagnostics, evals,
 * reports, connect). `shared.ts` has the output seam and the injectable
 * dependencies, and `args.ts` is the one place options are read. A new
 * command goes into the module of its group, or a new one, and gets a case
 * in {@link runCli} and a line in the help text.
 */

import { configJsonSchemaText } from '../config/json-schema.js';
import { BIN_NAME, DISPLAY_NAME, PRODUCT_NAME } from '../identity.js';
import { configPath } from '../config/index.js';
import { type CliDeps, defaultIO } from './shared.js';
import { cmdVersion, cmdStart } from './commands/start.js';
import { cmdStop } from './commands/stop.js';
import { cmdKey } from './commands/key.js';
import { cmdCodex } from './commands/codex.js';
import { cmdConformance } from './commands/conformance.js';
import { cmdConfigShow, cmdContentLog, cmdMigrate } from './commands/config.js';
import { cmdPreset } from './commands/preset.js';
import { cmdTokemetry } from './commands/tokemetry.js';
import {
  cmdPolicyClasses,
  cmdPolicySecrets,
  cmdPolicyExplain,
  cmdPolicy,
} from './commands/policy.js';
import { cmdQuota, cmdBalance, cmdBudget } from './commands/budget.js';
import { cmdProxy, cmdService, cmdConnect } from './commands/connect.js';
import { cmdSavings, cmdOverflow, cmdWindowBurn } from './commands/reports.js';
import { cmdStatusline } from './commands/statusline.js';
import { cmdMcp, cmdReplayEval, cmdCouncilEval } from './commands/evals.js';
import {
  cmdDoctor,
  cmdModels,
  cmdClassifierEval,
} from './commands/diagnostics.js';
import { cmdAlerts, cmdCache, cmdMesh } from './commands/stores.js';

// The names below were exported from this module before it was split
// (Task 114); they stay importable from here.
export { type CliIO, type CliDeps } from './shared.js';
export {
  contentLogStartup,
  STOP_SIGNALS,
  stopOnSignal,
} from './commands/start.js';

/** Commands available on the new CLI surface. */
export const COMMANDS = [
  'start',
  'stop',
  'config',
  'content-log',
  'tokemetry',
  'policy',
  'preset',
  'key',
  'conformance',
  'codex',
  'alerts',
  'cache',
  'budget',
  'quota',
  'statusline',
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

function helpText(): string {
  return [
    `${DISPLAY_NAME} (${PRODUCT_NAME}) — ${BIN_NAME}`,
    '',
    'Usage: aipp <command> [options]',
    '',
    'Commands:',
    '  start                     Start the gateway',
    '  stop [--force]            Stop the running gateway in an orderly way',
    '  config show               Print the effective config with secrets redacted',
    '  config schema             Print the JSON Schema of config.json for editors',
    '  content-log on|off|status Toggle or show request/response content logging',
    '  content-log key          Print the key that opens logged prompts on the dashboard',
    '  tokemetry status|dlq      Show exporter health or dead-lettered events',
    '  tokemetry redrive [--apply]',
    '                            Queue dead-lettered events again (dry run without --apply)',
    '  tokemetry backfill [--since ISO] [--until ISO] [--apply]',
    '                            Queue history requests Tokemetry never received (dry run without --apply)',
    '  policy replay|explain     Simulate a policy over the routing log, or explain one route',
    '  policy classes [--days N] What the session-class shadow log recorded',
    '  policy secrets [--days N] What the outbound secret scan found (counts only)',
    '  key create|list|revoke    Local keys: an identity and limits per client',
    '  codex [NAME] [ARGS]       Codex with one of several ChatGPT logins; how full each plan is',
    '  conformance status|run    Live probe of the configured providers for API drift',
    '  preset list|show|use|clear',
    '                            List the routing presets, switch to one, or go back',
    '  alerts recent|counts      Show recent alerts or counts by type',
    '  cache stats|clear         Show cache stats or clear the cache',
    '  budget status|release     Show spend and open reservations, or release one',
    '  quota status              Budget headroom, liability, subscription windows',
    '  balance                   Money left on each provider account (live or estimated)',
    '  window-burn               Subscription window use per 1%, by model (Task 72);',
    '                            --forecast-check compares the window forecast with what happened',
    '  mcp                       Serve the council tool over MCP stdio (Task 74)',
    '  replay-eval               Replay real turns against candidates (dry run unless --approve-usd)',
    '  classifier-eval           Compare the two difficulty classifier modes on the content log (free, local)',
    '  council-eval              Council vs single models on hard questions (dry run unless --approve-usd)',
    '  savings [--days n]        Naive routing savings, overall and per session',
    '  overflow [--json]         Live overflow: sessions moved, requests, spend vs cap',
    '  statusline                One line for a status line: windows, last model, overflow spend',
    '  doctor [--check-providers]  Check versions, exposure, durability and credentials;',
    '                            with the flag, also ask each provider whether its key works',
    '  models status|refresh     The model catalogue: what is known, or fetch it anew (--dry-run)',
    '  mesh status|on|off        Toggle the local mesh learning store',
    '  connect claude|codex      Point Claude Code or Codex at aipp (--status, --project, --base-url)',
    '  disconnect claude|codex   Put back what the tool used before connect',
    '  proxy init|status         The Claude Code proxy: create its authority and token, or show it',
    '  service install|uninstall Start the gateway at logon, or stop doing so',
    '  service status|template   Show whether it is installed, or print a definition',
    '  migrate-from-relayplane [--force] [--replace-config]',
    '                            Import an existing ~/.relayplane install',
    '  version                   Print the version',
    '  help                      Show this help',
  ].join('\n');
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
    case 'stop':
      return cmdStop(args, io, deps.configFile, deps.stop);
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
    case 'preset':
      return cmdPreset(args, io, file);
    case 'key':
      return cmdKey(args, io, { configFile: file, ...deps.key });
    case 'conformance':
      return cmdConformance(args, io, file, deps);
    case 'tokemetry':
      return cmdTokemetry(args, io, deps, file);
    case 'policy':
      return args[0] === 'explain'
        ? cmdPolicyExplain(args, io, file)
        : args[0] === 'classes'
          ? cmdPolicyClasses(args, io)
          : args[0] === 'secrets'
            ? cmdPolicySecrets(args, io)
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
      return cmdWindowBurn(io, args);
    case 'statusline':
      return cmdStatusline(args, io, file, deps);
    case 'mcp':
      return cmdMcp(io, file, deps);
    case 'replay-eval':
      return cmdReplayEval(args, io, file, deps);
    case 'council-eval':
      return cmdCouncilEval(args, io, file, deps);
    case 'doctor':
      return cmdDoctor(args, io, file, deps);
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
    case 'codex':
      return cmdCodex(args, io, file, deps);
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
