/**
 * `aipp connect`, `aipp disconnect`, `aipp proxy` and `aipp service`:
 * pointing client tools at the gateway and running it as a service.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { join, resolve as resolvePath } from 'node:path';
import { configHome, loadConfig, redactError } from '../../config/index.js';
import {
  detectPlatform,
  serviceTemplate,
  installHint,
  type ServicePlatform,
} from '../../ops/index.js';
import {
  ConnectError,
  ENV_NAME,
  claudeBaseUrl,
  claudeProxySettingsFile,
  claudeProxyUrl,
  claudeSettingsFile,
  codexAuthMode,
  codexBaseUrl,
  codexConfigFile,
  codexPassthroughOf,
  connectClaude,
  connectClaudeProxy,
  connectCodex,
  disconnectClaude,
  disconnectClaudeProxy,
  disconnectCodex,
  type ConnectPaths,
  type ConnectResult,
  type ConnectTool,
} from '../../ops/connect/index.js';
import {
  installService,
  serviceInstalled,
  uninstallService,
  type ServiceHost,
} from '../../ops/service/install.js';
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { connect as netConnect } from 'node:net';
import { probeProxy } from '../../proxy/probe.js';
import { PROXY_USER } from '../../proxy/server.js';
import {
  INTERCEPT_HOSTS,
  initProxyState,
  loadProxyState,
  proxyFiles,
} from '../../proxy/state.js';
import { homedir } from 'node:os';
import { isLoopbackHost } from '../../config/loader.js';
import { type CliIO, type CliDeps } from '../shared.js';
import { codexLogins, loginPaths } from '../../ops/connect/codex-logins.js';
import { flagValue, lastValue, parseOptions } from '../args.js';

/** The command-line entry a service starts: `dist/cli/aipp.js`. */
export const CLI_ENTRY = join(__dirname, '..', 'aipp.js');

/**
 * `aipp proxy init [--rotate]` and `aipp proxy status` (Task 82): the Claude
 * Code proxy's authority and token. `connect claude` runs init itself; a
 * rotation needs `aipp connect claude` again so Claude Code gets the new
 * token, and a gateway restart so the proxy loads it.
 */
export async function cmdProxy(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  const sub = args[0];
  const options = parseOptions(args.slice(1), { flags: ['--rotate'] });
  if (
    !(sub === 'init' || sub === 'status') ||
    !options ||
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
        rotate: options.flags.has('--rotate'),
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
          '  Restart the gateway, then run aipp connect claude again for each connected scope.',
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
  'usage: aipp connect claude [--project] [--base-url] | aipp connect codex [--key-env NAME] | aipp connect --status\n' +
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
export async function defaultProbe(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function connectPaths(deps: CliDeps): ConnectPaths {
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
export async function cmdConnect(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
  connect: boolean,
): Promise<number> {
  const tool = args[0] as ConnectTool | '--status' | undefined;
  const options = parseOptions(args.slice(1), {
    flags: ['--project', '--base-url'],
    values: { '--key-env': (raw) => ENV_NAME.test(raw ?? '') },
  });
  const keyEnv = options ? lastValue(options, '--key-env') : undefined;
  const project = options?.flags.has('--project') === true;
  const baseUrlMode = options?.flags.has('--base-url') === true;
  if (
    (tool !== 'claude' &&
      tool !== 'codex' &&
      !(connect && tool === '--status')) ||
    !options ||
    (project && tool !== 'claude') ||
    (keyEnv !== undefined && (tool !== 'codex' || !connect)) ||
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
        `codex:            ${codexBaseUrl(codexConfigFile(paths)) ?? codexPassthroughOf(codexConfigFile(paths)) ?? 'direct'}` +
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
        // Task 140: further logins were connected along with this one.
        for (const login of codexLogins(paths)) {
          const r = disconnectCodex(loginPaths(paths, login));
          if (r.outcome !== 'not-connected') {
            printConnect(io, r);
          }
        }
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
      if (!isLoopbackHost(config.proxy.host)) {
        io.err(
          `error: proxy.host is ${config.proxy.host}; the proxy listens on this machine only. ` +
            'Set it to 127.0.0.1 and restart aipp, or use aipp connect claude --base-url.',
        );
        return 1;
      }
      const init = initProxyState(configHome());
      for (const f of init.unsecured) {
        io.err(
          `warning: could not restrict ${f} to your user; check its permissions`,
        );
      }
      // The proxy starts with the gateway and reads its files then. Pointed at
      // one that is not there, Claude Code could reach nothing (Task 147).
      if (
        init.created ||
        !(await (deps.probeProxy ?? probeProxy)({
          host: config.proxy.host,
          port: config.proxy.port,
          token: init.state.token,
          caPem: init.state.authority.certPem,
        }))
      ) {
        io.err(
          `error: no proxy with the current token answers on port ${config.proxy.port}. The gateway ` +
            'starts the proxy when it starts: restart aipp (stop and start it, or ' +
            'log off and on with the service), then run this command again. ' +
            'Claude Code was not changed. Without the proxy: aipp connect claude ' +
            '--base-url (Remote Control is then off).',
        );
        return 1;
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
        : connectCodex(paths, url, keyEnv),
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

/**
 * `aipp service template [--platform systemd|launchd|windows]` -- print a
 * run-at-boot service definition for the host (FR-OPS-006). Installation needs
 * elevation and is a documented manual step, so this command only prints the
 * template and the exact install command; it performs no privileged action.
 */
const SERVICE_USAGE =
  'usage: aipp service install|uninstall|status | aipp service template [--platform systemd|launchd|windows]';

/** Where aipp's files are, when this shell says so and a service would not. */
function serviceEnv(): Record<string, string> {
  return Object.fromEntries(
    ['AIPP_HOME', 'AIPP_CONFIG_PATH'].flatMap((name) => {
      const value = process.env[name];
      return value ? [[name, resolvePath(value)]] : [];
    }),
  );
}

export function cmdService(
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
        cliPath: CLI_ENTRY,
        aippHome: configHome(),
        home: deps.homeDir ?? homedir(),
        appData: deps.appData ?? process.env.APPDATA,
        port: config.server.port,
        env: serviceEnv(),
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
          : 'Removed. A running gateway keeps running until logoff; aipp stop ends it in an orderly way.',
      );
      if (result.note) {
        io.out(result.note);
      }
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
  const cliPath = CLI_ENTRY;
  const template = serviceTemplate(platform, {
    nodePath: process.execPath,
    cliPath,
    env: serviceEnv(),
  });
  const fileHint =
    platform === 'windows'
      ? join(configHome(), 'aiproviderproxy-task.xml')
      : 'the location below';
  io.out(template);
  io.err(`# ${platform}: ${installHint(platform, fileHint)}`);
  if (platform === 'windows' && Object.keys(serviceEnv()).length > 0) {
    io.err(
      `# A scheduled task does not get ${Object.keys(serviceEnv()).join(' and ')} from here: set it for your user, or use aipp service install.`,
    );
  }
  return 0;
}
