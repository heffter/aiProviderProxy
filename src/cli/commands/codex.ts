/**
 * `aipp codex` (Task 140): several ChatGPT logins for Codex. Without a name
 * it shows how full each plan is; with one it starts Codex on that login.
 * The user always names the login. aipp does not choose one.
 */

import { spawn } from 'node:child_process';

import { loadConfig, redactError } from '../../config/index.js';
import {
  codexAuthMode,
  codexConfigFile,
  codexPassthroughOf,
  connectCodex,
  ConnectError,
  disconnectCodex,
} from '../../ops/connect/index.js';
import {
  addCodexLogin,
  codexLoginLines,
  codexLogins,
  findCodex,
  loginPaths,
  removeCodexLogin,
} from '../../ops/connect/codex-logins.js';
import {
  readWindowSnapshots,
  WINDOWS_FILE,
} from '../../ops/subscription/windows.js';
import { dataFile } from '../../ops/trackers/paths.js';
import { lastValue, parseOptions, present } from '../args.js';
import { type CliDeps, type CliIO } from '../shared.js';
import { connectPaths, defaultProbe } from './connect.js';

const USAGE =
  'usage: aipp codex                       how full each plan is\n' +
  '       aipp codex NAME [ARGS...]        start Codex with that login\n' +
  '       aipp codex add NAME [--home DIR]\n' +
  '       aipp codex remove NAME';

/** Start a program in this terminal and wait for its exit code. */
const runInTerminal: NonNullable<CliDeps['runProgram']> = (
  command,
  args,
  env,
) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: 'inherit' });
    // Ctrl+C reaches Codex itself; aipp stays until Codex has ended.
    const ignore = (): void => undefined;
    process.on('SIGINT', ignore);
    child.on('error', reject);
    child.on('close', (code) => {
      process.off('SIGINT', ignore);
      resolve(code ?? 1);
    });
  });

export async function cmdCodex(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps = {},
): Promise<number> {
  const paths = connectPaths(deps);
  const [name, ...rest] = args;
  try {
    if (name === undefined) {
      const now = (deps.now?.() ?? new Date()).getTime();
      io.out('Codex logins');
      codexLoginLines(
        codexLogins(paths),
        readWindowSnapshots(dataFile(WINDOWS_FILE)),
        now,
      ).forEach((line) => io.out(line));
      io.out('');
      io.out('Start one with: aipp codex NAME');
      return 0;
    }
    if (name === 'add') {
      const options = parseOptions(rest, {
        values: { '--home': present },
        positionals: 1,
      });
      if (options?.positionals.length !== 1) {
        io.err(USAGE);
        return 2;
      }
      const { login, copiedConfig } = addCodexLogin(
        paths,
        options.positionals[0],
        lastValue(options, '--home'),
      );
      io.out(`added the login "${login.label}" in ${login.home}`);
      if (copiedConfig) {
        io.out('  it starts with a copy of your Codex settings (config.toml)');
      }
      if (codexAuthMode(loginPaths(paths, login)) === undefined) {
        io.out(`  sign in once: aipp codex ${login.label} login`);
      }
      return 0;
    }
    if (name === 'remove') {
      if (rest.length !== 1) {
        io.err(USAGE);
        return 2;
      }
      // Its settings no longer go through aipp: nothing would undo that once
      // the login is forgotten (Task 147). Codex's own home stays a login.
      const leaving = codexLogins(paths).find((l) => l.label === rest[0]);
      const isMain =
        leaving !== undefined &&
        codexConfigFile(loginPaths(paths, leaving)) === codexConfigFile(paths);
      const undone =
        leaving && !isMain
          ? disconnectCodex(loginPaths(paths, leaving))
          : undefined;
      const login = removeCodexLogin(paths, rest[0]);
      if (undone?.outcome === 'disconnected') {
        io.out(`${undone.file} no longer goes through aipp`);
      }
      io.out(
        `forgot the login "${login.label}"; its folder ${login.home} is left as it is, signed in or not`,
      );
      return 0;
    }
    const login = codexLogins(paths).find((l) => l.label === name);
    if (!login) {
      io.err(
        `error: there is no login "${name}"; there are: ${codexLogins(paths)
          .map((l) => l.label)
          .join(', ')} (aipp codex add NAME makes one)`,
      );
      return 2;
    }
    const env = deps.env ?? process.env;
    const program = findCodex(env);
    if (!program) {
      io.err('error: codex was not found in PATH; is Codex CLI installed?');
      return 1;
    }
    const own = loginPaths(paths, login);
    const signingIn = rest[0] === 'login' || rest[0] === 'logout';
    if (!signingIn && codexAuthMode(own) === undefined) {
      io.err(
        `error: the login "${name}" is not signed in; run: aipp codex ${name} login`,
      );
      return 1;
    }
    // A further login goes through aipp when the main one does, so that its
    // plan is read too. Not while signing in, and never towards a gateway
    // that does not answer.
    const { config } = loadConfig(file);
    const url = `http://127.0.0.1:${config.server.port}`;
    if (
      !signingIn &&
      codexAuthMode(own) === 'chatgpt' &&
      codexPassthroughOf(codexConfigFile(paths)) === url &&
      codexPassthroughOf(codexConfigFile(own)) !== url
    ) {
      if (await (deps.probeHealth ?? defaultProbe)(url)) {
        try {
          connectCodex(own, url);
          io.err(
            `the login "${name}" now goes through aipp, like the main one`,
          );
        } catch (err) {
          if (!(err instanceof ConnectError)) {
            throw err;
          }
          io.err(
            `warning: ${err.message} Codex starts without aipp and the plan is not read`,
          );
        }
      } else {
        io.err(
          `warning: aipp does not answer at ${url}; Codex starts without it and the plan is not read`,
        );
      }
    }
    return await (deps.runProgram ?? runInTerminal)(
      program.command,
      [...program.args, ...rest],
      { ...env, CODEX_HOME: login.home },
    );
  } catch (err) {
    io.err(
      `error: ${err instanceof ConnectError ? err.message : redactError(err)}`,
    );
    return 1;
  }
}
