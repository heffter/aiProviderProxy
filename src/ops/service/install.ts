/**
 * Install the gateway as a per-user service that starts at logon (Task 66).
 *
 * - Windows: Scheduled Task registration needs elevation on many machines, so
 *   the gateway is started from the user's Startup folder instead. A small
 *   PowerShell supervisor in the aipp home probes `/health` every minute and
 *   starts the gateway when it is down; a `.cmd` launcher in the Startup
 *   folder runs the supervisor hidden at logon. Uninstalling deletes both;
 *   the supervisor notices its script is gone and exits within a minute.
 * - Linux: a systemd user unit, enabled with `systemctl --user`.
 * - macOS: a launchd agent in ~/Library/LaunchAgents.
 *
 * File writes and process launches go through injected functions, so tests
 * never touch the real Startup folder or service manager.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  launchdPlist,
  systemdUnit,
  type ServicePlatform,
  type ServiceTemplateInput,
} from './templates.js';

/** Side effects the installer needs. */
export interface ServiceHost {
  /** Run a command and wait; returns its exit code. */
  run: (command: string, args: string[]) => number;
  /** Start a long-running process detached from this one. */
  spawnDetached: (command: string, args: string[]) => void;
}

/** What the installer needs to know. */
export interface ServiceInstallInput {
  platform: ServicePlatform;
  nodePath: string;
  /** Absolute path to dist/cli/aipp.js. */
  cliPath: string;
  /** The aipp home (supervisor script and logs on Windows). */
  aippHome: string;
  /** The user's home directory. */
  home: string;
  /** Windows: %APPDATA%, the parent of the Startup folder. */
  appData?: string;
  /** The gateway port, for the supervisor's health probe. */
  port: number;
  /** Variables to hand on (see {@link ServiceTemplateInput}). */
  env?: ServiceTemplateInput['env'];
}

/** One installed file. */
export interface ServiceFiles {
  /** Files written (install) or removed (uninstall). */
  files: string[];
  /** Commands run, for the report. */
  commands: string[];
  /** What the user must know, if anything. */
  note?: string;
}

const NAME = 'aiproviderproxy';

/** The Windows Startup folder under %APPDATA%. */
export function startupFolder(appData: string): string {
  return join(
    appData,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
  );
}

/** Quote a value for a PowerShell single-quoted string. */
// PowerShell ends the string at a typographic apostrophe as well.
const psQuote = (s: string): string =>
  `'${s.replace(/['\u2018-\u201b]/g, '$&$&')}'`;

/**
 * How long a new supervisor waits for the one it replaces, ms. That one looks
 * once a minute, and may find the script held by another program: time for three
 * rounds, or it could end after the new one gave up.
 */
const SUPERVISOR_HANDOVER_MS = 240_000;

/** The PowerShell supervisor that keeps the gateway running. */
export function windowsSupervisor(input: {
  nodePath: string;
  cliPath: string;
  port: number;
  env?: ServiceTemplateInput['env'];
}): string {
  return [
    '# aiproviderproxy supervisor, written by `aipp service install`.',
    '# Probes the gateway every minute and starts it when it is down.',
    '# `aipp service uninstall` deletes this file, and the loop then exits;',
    '# `aipp service install` rewrites it, and a new supervisor takes over.',
    "$ErrorActionPreference = 'Continue'",
    '',
    '# This script as it was when it started.',
    '$self = $null',
    'while ($null -eq $self) {',
    '  try { $self = [IO.File]::ReadAllText($PSCommandPath) } catch {',
    '    if (-not (Test-Path -LiteralPath $PSCommandPath)) { exit 0 }',
    '    Start-Sleep -Seconds 1',
    '  }',
    '}',
    '',
    '# One supervisor per user session. One that this replaces sees the new',
    '# script within a minute and a probe, and ends.',
    "$mutex = New-Object System.Threading.Mutex($false, 'Local\\aiproviderproxy-supervisor')",
    `try { $mine = $mutex.WaitOne(${SUPERVISOR_HANDOVER_MS}) } catch { $mine = $true } # its holder was ended`,
    'if (-not $mine) {',
    '  # It runs the same script, or one from before Task 147.',
    "  Add-Content -LiteralPath (Join-Path $PSScriptRoot 'supervisor.log') -Encoding utf8 `",
    "    -Value ('{0}  another supervisor stays; this one ends' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))",
    '  exit 0',
    '}',
    // While it waited a further install may have written another script.
    '# A script that cannot be read is held by a backup or a virus scan, not',
    '# replaced; one that is gone was uninstalled.',
    'function Test-Current {',
    '  foreach ($try in 1..5) {',
    '    try { return [IO.File]::ReadAllText($PSCommandPath) -ceq $self } catch { }',
    '    if (-not (Test-Path -LiteralPath $PSCommandPath)) { return $false }',
    '    Start-Sleep -Seconds 1',
    '  }',
    '  $true',
    '}',
    ...Object.entries(input.env ?? {}).map(
      ([name, value]) => `$env:${name} = ${psQuote(value)}`,
    ),
    '',
    `$health = 'http://127.0.0.1:${input.port}/health'`,
    `$node = ${psQuote(input.nodePath)}`,
    `$cli = ${psQuote(input.cliPath)}`,
    "$log = Join-Path $PSScriptRoot 'supervisor.log'",
    "$out = Join-Path $PSScriptRoot 'gateway.log'",
    "$err = Join-Path $PSScriptRoot 'gateway.err.log'",
    "$control = Join-Path $PSScriptRoot 'gateway-control.token'",
    '',
    'function Write-Log([string]$message) {',
    "  $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message",
    '  Add-Content -Path $log -Value $line -Encoding utf8',
    '}',
    '',
    '# Keep the output of the run before: it says why the gateway ended.',
    'function Save-Log([string]$path) {',
    '  if ((Test-Path -LiteralPath $path) -and (Get-Item -LiteralPath $path).Length -gt 0) {',
    "    try { Move-Item -LiteralPath $path -Destination ($path + '.previous') -Force } catch { }",
    '  }',
    '}',
    '',
    '$started = $null',
    'while (Test-Current) {',
    '  $up = $false',
    '  # The port the running gateway wrote down; server.port may have changed.',
    '  $probe = $health',
    '  try {',
    '    $port = (Get-Content -LiteralPath $control -Raw -ErrorAction Stop | ConvertFrom-Json).port',
    "    if ($port -is [int]) { $probe = 'http://127.0.0.1:{0}/health' -f $port }",
    '  } catch { }',
    '  try { Invoke-RestMethod -Uri $probe -TimeoutSec 5 | Out-Null; $up = $true } catch { }',
    '  # One started before may still wait for the gateway that is stopping.',
    '  if (-not $up -and ($null -eq $started -or $started.HasExited)) {',
    '    Save-Log $out',
    '    Save-Log $err',
    "    Write-Log 'gateway not answering; starting it'",
    "    $started = Start-Process -PassThru -FilePath $node -ArgumentList @('\"' + $cli + '\"', 'start') `",
    '      -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err',
    '  }',
    '  Start-Sleep -Seconds 60',
    '}',
    "Write-Log 'supervisor script removed or replaced; exiting'",
    '',
  ].join('\r\n');
}

/** The Startup-folder launcher that runs the supervisor hidden. */
export function windowsLauncher(supervisorPath: string): string {
  // `%` starts a variable in a batch file.
  const path = supervisorPath.replace(/%/g, '%%');
  return [
    '@echo off',
    // Without this cmd reads the file in the code page of the system, and a
    // path with an accented letter names no file (Task 147).
    ...(/[^\x20-\x7e]/.test(path) ? ['chcp 65001 >nul'] : []),
    'rem aiproviderproxy: starts the gateway supervisor at logon (aipp service install).',
    `start "" /min powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${path}"`,
    '',
  ].join('\r\n');
}

interface Layout {
  files: Array<{ path: string; content: string }>;
}

function windowsLayout(input: ServiceInstallInput): Layout & {
  supervisor: string;
} {
  if (!input.appData) {
    throw new Error('APPDATA is not set; cannot find the Startup folder');
  }
  const supervisor = join(input.aippHome, `${NAME}-supervisor.ps1`);
  return {
    supervisor,
    files: [
      // With a byte order mark: Windows PowerShell reads a file without one in
      // the code page of the system.
      { path: supervisor, content: `\ufeff${windowsSupervisor(input)}` },
      {
        path: join(startupFolder(input.appData), `${NAME}.cmd`),
        content: windowsLauncher(supervisor),
      },
    ],
  };
}

const systemdFile = (home: string) =>
  join(home, '.config', 'systemd', 'user', `${NAME}.service`);
const launchdFile = (home: string) =>
  join(home, 'Library', 'LaunchAgents', `dev.${NAME}.plist`);

function check(code: number, command: string): void {
  if (code !== 0) {
    throw new Error(`${command} exited with ${code}`);
  }
}

/**
 * Install and start the service. Re-running it rewrites the files with the
 * current paths, which is how an upgrade or a moved install is picked up.
 */
export function installService(
  input: ServiceInstallInput,
  host: ServiceHost,
): ServiceFiles {
  const commands: string[] = [];
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const run = (command: string, args: string[]) => {
    const line = [command, ...args].join(' ');
    commands.push(line);
    check(host.run(command, args), line);
  };
  switch (input.platform) {
    case 'windows': {
      const layout = windowsLayout(input);
      // One from before Task 147 does not look whether it was replaced.
      const deaf =
        existsSync(layout.supervisor) &&
        !readFileSync(layout.supervisor, 'utf8').includes('Test-Current');
      layout.files.forEach((f) => write(f.path, f.content));
      // Start it the way logon does: through the launcher. Launching
      // powershell.exe detached directly gives it no console, and it then
      // exits at once with code 0; `start` in the launcher gives it its own.
      const launcher = layout.files[1].path;
      const args = ['/d', '/c', launcher];
      commands.push(['cmd.exe', ...args].join(' '));
      host.spawnDetached('cmd.exe', args);
      return {
        files: layout.files.map((f) => f.path),
        commands,
        ...(deaf
          ? {
              note:
                'The supervisor that may still be running is of an older version and ' +
                'does not make room for this one. Run aipp service uninstall, wait ' +
                'until supervisor.log says that it has ended (about a minute), and ' +
                'install again; or log off and on.',
            }
          : {}),
      };
    }
    case 'systemd': {
      const file = systemdFile(input.home);
      write(file, systemdUnit(input));
      run('systemctl', ['--user', 'daemon-reload']);
      run('systemctl', ['--user', 'enable', `${NAME}.service`]);
      // Starts it, or replaces one that runs from the files before.
      run('systemctl', ['--user', 'restart', `${NAME}.service`]);
      return { files: [file], commands };
    }
    case 'launchd': {
      const file = launchdFile(input.home);
      const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      write(file, launchdPlist(input));
      run('launchctl', ['load', '-w', file]);
      return {
        files: [file],
        commands,
        ...(before !== undefined && before !== launchdPlist(input)
          ? {
              note:
                'launchd keeps the definition it loaded before until you log off. To ' +
                'change over now, run aipp service uninstall and install again.',
            }
          : {}),
      };
    }
  }
}

/**
 * Remove the service. A gateway that is running keeps running until it is
 * stopped or the user logs off; on Windows the supervisor exits by itself.
 */
export function uninstallService(
  input: ServiceInstallInput,
  host: ServiceHost,
): ServiceFiles {
  const commands: string[] = [];
  const removed: string[] = [];
  const remove = (path: string) => {
    if (existsSync(path)) {
      rmSync(path);
      removed.push(path);
    }
  };
  const run = (command: string, args: string[]) => {
    commands.push([command, ...args].join(' '));
    // Best effort: the unit may already be stopped or unknown.
    host.run(command, args);
  };
  switch (input.platform) {
    case 'windows':
      windowsLayout(input).files.forEach((f) => remove(f.path));
      break;
    case 'systemd': {
      const file = systemdFile(input.home);
      if (existsSync(file)) {
        run('systemctl', ['--user', 'disable', '--now', `${NAME}.service`]);
      }
      remove(file);
      run('systemctl', ['--user', 'daemon-reload']);
      break;
    }
    case 'launchd': {
      const file = launchdFile(input.home);
      if (existsSync(file)) {
        run('launchctl', ['unload', '-w', file]);
      }
      remove(file);
      break;
    }
  }
  return { files: removed, commands };
}

/** Whether the service files are present. */
export function serviceInstalled(input: ServiceInstallInput): boolean {
  switch (input.platform) {
    case 'windows':
      return windowsLayout(input).files.every((f) => existsSync(f.path));
    case 'systemd':
      return existsSync(systemdFile(input.home));
    case 'launchd':
      return existsSync(launchdFile(input.home));
  }
}
