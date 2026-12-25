/**
 * `aipp service install|uninstall` (Task 66). Runs against temp directories
 * with a recording host, so the real Startup folder and service managers are
 * never touched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installService,
  serviceInstalled,
  startupFolder,
  uninstallService,
  windowsSupervisor,
  type ServiceHost,
  type ServiceInstallInput,
} from '../../src/ops/service/install.js';
import type { ServicePlatform } from '../../src/ops/service/templates.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aipp-service-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function input(platform: ServicePlatform): ServiceInstallInput {
  return {
    platform,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    cliPath: "C:\\Users\\o'neil\\aipp\\dist\\cli\\aipp.js",
    aippHome: join(root, 'aipp'),
    home: join(root, 'home'),
    appData: join(root, 'appdata'),
    port: 4100,
  };
}

function recorder(code = 0): ServiceHost & {
  runs: string[];
  spawns: string[];
} {
  const runs: string[] = [];
  const spawns: string[] = [];
  return {
    runs,
    spawns,
    run: (c, a) => {
      runs.push([c, ...a].join(' '));
      return code;
    },
    spawnDetached: (c, a) => {
      spawns.push([c, ...a].join(' '));
    },
  };
}

describe('windows service (Startup folder)', () => {
  it('writes the supervisor and launcher and starts the supervisor', () => {
    const host = recorder();
    const result = installService(input('windows'), host);
    const supervisor = join(root, 'aipp', 'aiproviderproxy-supervisor.ps1');
    const launcher = join(
      startupFolder(join(root, 'appdata')),
      'aiproviderproxy.cmd',
    );
    expect(result.files).toEqual([supervisor, launcher]);
    expect(readFileSync(launcher, 'utf8')).toContain(`-File "${supervisor}"`);
    // Started through the launcher, as at logon (a detached powershell.exe
    // without a console exits at once).
    expect(host.spawns).toEqual([`cmd.exe /d /c ${launcher}`]);
    expect(serviceInstalled(input('windows'))).toBe(true);
  });

  it('removes both files on uninstall, so the supervisor exits', () => {
    installService(input('windows'), recorder());
    const result = uninstallService(input('windows'), recorder());
    expect(result.files).toHaveLength(2);
    expect(serviceInstalled(input('windows'))).toBe(false);
    expect(existsSync(join(root, 'aipp'))).toBe(true); // the home itself stays
  });

  it('quotes paths safely and loops only while its script exists', () => {
    const ps = windowsSupervisor({
      nodePath: 'C:\\node.exe',
      cliPath: "C:\\o'neil\\aipp.js",
      port: 4321,
    });
    expect(ps).toContain("$cli = 'C:\\o''neil\\aipp.js'");
    expect(ps).toContain('http://127.0.0.1:4321/health');
    expect(ps).toContain('while (Test-Current)');
    expect(ps).toContain('Mutex');
  });

  it('needs APPDATA', () => {
    expect(() =>
      installService({ ...input('windows'), appData: undefined }, recorder()),
    ).toThrow(/APPDATA/);
  });
});

describe('systemd and launchd', () => {
  it('writes and enables a systemd user unit, then disables it', () => {
    const host = recorder();
    const result = installService(input('systemd'), host);
    expect(result.files[0]).toBe(
      join(
        root,
        'home',
        '.config',
        'systemd',
        'user',
        'aiproviderproxy.service',
      ),
    );
    expect(host.runs).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable aiproviderproxy.service',
      'systemctl --user restart aiproviderproxy.service',
    ]);
    const off = recorder();
    uninstallService(input('systemd'), off);
    expect(off.runs[0]).toBe(
      'systemctl --user disable --now aiproviderproxy.service',
    );
    expect(serviceInstalled(input('systemd'))).toBe(false);
  });

  it('fails loudly when the service manager refuses', () => {
    expect(() => installService(input('systemd'), recorder(1))).toThrow(
      /exited with 1/,
    );
  });

  it('loads and unloads a launchd agent', () => {
    const host = recorder();
    const { files } = installService(input('launchd'), host);
    expect(host.runs).toEqual([`launchctl load -w ${files[0]}`]);
    // launchd keeps what it loaded before: say so when that changed.
    const again = (cliPath?: string) =>
      installService(
        { ...input('launchd'), ...(cliPath ? { cliPath } : {}) },
        recorder(),
      ).note;
    expect(again()).toBeUndefined();
    expect(again('/new/aipp.js')).toContain('until you log off');
    const off = recorder();
    uninstallService(input('launchd'), off);
    expect(off.runs).toEqual([`launchctl unload -w ${files[0]}`]);
  });
});

describe.runIf(process.platform === 'win32')('generated PowerShell', () => {
  it('parses without errors in PowerShell itself', () => {
    installService(input('windows'), recorder());
    const supervisor = join(root, 'aipp', 'aiproviderproxy-supervisor.ps1');
    const check = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        '$e = $null; [System.Management.Automation.Language.Parser]::ParseFile(' +
          `'${supervisor.replace(/'/g, "''")}', [ref]$null, [ref]$e) | Out-Null; ` +
          '$e.Count',
      ],
      { encoding: 'utf8' },
    );
    expect(check.status).toBe(0);
    expect(check.stdout.trim()).toBe('0');
    // PowerShell alone can take seconds to start on a busy machine.
  }, 30_000);
});
