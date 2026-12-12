/**
 * `aipp connect|disconnect` and `aipp service install|uninstall|status` CLI
 * tests (Task 66). Temp homes, a stub health probe and a recording service
 * host: no real tool config, Startup folder or network is touched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliDeps, type CliIO } from '../../src/cli/cli.js';
import { claudeBaseUrl } from '../../src/ops/connect/index.js';

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

let root: string;
let savedHome: string | undefined;
let deps: CliDeps & { probed: string[]; spawned: string[] };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aipp-connectcli-'));
  savedHome = process.env.AIPP_HOME;
  process.env.AIPP_HOME = join(root, 'aipp');
  const probed: string[] = [];
  const spawned: string[] = [];
  deps = {
    probed,
    spawned,
    homeDir: join(root, 'home'),
    cwd: join(root, 'repo'),
    appData: join(root, 'appdata'),
    probeHealth: async (url) => {
      probed.push(url);
      return true;
    },
    serviceHost: {
      run: () => 0,
      spawnDetached: (c, a) => {
        spawned.push([c, ...a].join(' '));
      },
    },
  };
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.AIPP_HOME;
  else process.env.AIPP_HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
});

const settings = () => join(root, 'home', '.claude', 'settings.json');

describe('aipp connect', () => {
  it('connects Claude Code to the configured loopback port and back', async () => {
    const { io, out } = capture();
    expect(await runCli(['connect', 'claude'], { ...deps, io })).toBe(0);
    expect(deps.probed).toEqual(['http://127.0.0.1:4100']);
    expect(claudeBaseUrl(settings())).toBe('http://127.0.0.1:4100');
    expect(out[0]).toContain('claude: now uses the gateway');

    const status = capture();
    expect(
      await runCli(['connect', '--status'], { ...deps, io: status.io }),
    ).toBe(0);
    expect(status.out.join('\n')).toContain(
      'claude (user):    http://127.0.0.1:4100',
    );

    expect(await runCli(['disconnect', 'claude'], { ...deps, io })).toBe(0);
    expect(claudeBaseUrl(settings())).toBeUndefined();
  });

  it('refuses when the gateway does not answer', async () => {
    const { io, err } = capture();
    const code = await runCli(['connect', 'claude'], {
      ...deps,
      io,
      probeHealth: async () => false,
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('no gateway answers');
    expect(claudeBaseUrl(settings())).toBeUndefined();
  });

  it('refuses a LAN bind instead of writing the token into a tool config', async () => {
    mkdirSync(join(root, 'aipp'), { recursive: true });
    const configFile = join(root, 'aipp', 'config.json');
    writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        server: {
          host: '0.0.0.0',
          port: 4100,
          accessToken: 'tok-123456789012',
        },
      }),
    );
    const { io, err } = capture();
    const code = await runCli(['connect', 'claude'], {
      ...deps,
      io,
      configFile,
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('will not write the token');
    expect(err.join('\n')).not.toContain('tok-123456789012');
  });

  it('connects a ChatGPT-login Codex through the pass-through (Task 47)', async () => {
    mkdirSync(join(root, 'home', '.codex'), { recursive: true });
    writeFileSync(
      join(root, 'home', '.codex', 'auth.json'),
      '{"auth_mode":"chatgpt"}',
    );
    const { io, out } = capture();
    expect(await runCli(['connect', 'codex'], { ...deps, io })).toBe(0);
    expect(out.join('\n')).toContain('ChatGPT login');
    expect(
      readFileSync(join(root, 'home', '.codex', 'config.toml'), 'utf8'),
    ).toContain('openai_base_url = "http://127.0.0.1:4100/backend-api/codex"');
  });

  it('rejects bad arguments', async () => {
    const { io, err } = capture();
    expect(await runCli(['connect', 'cursor'], { ...deps, io })).toBe(2);
    expect(
      await runCli(['connect', 'codex', '--project'], { ...deps, io }),
    ).toBe(2);
    expect(await runCli(['disconnect', '--status'], { ...deps, io })).toBe(2);
    expect(err[0]).toContain('usage: aipp connect');
  });
});

describe('aipp service', () => {
  it('installs, reports and uninstalls through the injected host', async () => {
    const { io, out } = capture();
    expect(await runCli(['service', 'install'], { ...deps, io })).toBe(0);
    expect(out.join('\n')).toContain('starts at logon');
    expect(deps.spawned).toHaveLength(process.platform === 'win32' ? 1 : 0);

    const status = capture();
    await runCli(['service', 'status'], { ...deps, io: status.io });
    expect(status.out[0]).toContain(': installed');

    expect(await runCli(['service', 'uninstall'], { ...deps, io })).toBe(0);
    const after = capture();
    await runCli(['service', 'status'], { ...deps, io: after.io });
    expect(after.out[0]).toContain('not installed');
  });

  it('rejects an unknown subcommand', async () => {
    const { io, err } = capture();
    expect(await runCli(['service', 'bogus'], { ...deps, io })).toBe(2);
    expect(err[0]).toContain('usage: aipp service install');
  });
});
