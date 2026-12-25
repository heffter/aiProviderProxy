/**
 * `aipp connect|disconnect` and `aipp service install|uninstall|status` CLI
 * tests (Task 66). Temp homes, a stub health probe and a recording service
 * host: no real tool config, Startup folder or network is touched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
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
  it('connects Claude Code to the configured loopback port and back (--base-url)', async () => {
    const { io, out } = capture();
    expect(
      await runCli(['connect', 'claude', '--base-url'], { ...deps, io }),
    ).toBe(0);
    expect(deps.probed).toEqual(['http://127.0.0.1:4100']);
    expect(claudeBaseUrl(settings())).toBe('http://127.0.0.1:4100');
    expect(out[0]).toContain('claude: now uses the gateway');

    const status = capture();
    expect(
      await runCli(['connect', '--status'], { ...deps, io: status.io }),
    ).toBe(0);
    expect(status.out.join('\n')).toContain(
      'claude (user):    http://127.0.0.1:4100 (base URL; Remote Control off)',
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
    const code = await runCli(['connect', 'claude', '--base-url'], {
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

describe('aipp connect claude, proxy mode (Task 82)', () => {
  const userSettings = () =>
    JSON.parse(readFileSync(settings(), 'utf8')) as {
      env?: Record<string, string>;
    };
  const token = () =>
    readFileSync(join(root, 'aipp', 'proxy', 'token'), 'utf8').trim();

  // The gateway was started with a proxy.
  beforeEach(() => runCli(['proxy', 'init'], { ...deps, io: capture().io }));

  it('is the default: writes the proxy, its authority and NO_PROXY, and undoes them', async () => {
    const { io, out } = capture();
    const code = await runCli(['connect', 'claude'], {
      ...deps,
      io,
      probeProxy: async () => true,
    });
    expect(code).toBe(0);
    const env = userSettings().env ?? {};
    expect(env.HTTPS_PROXY).toBe(`http://aipp:${token()}@127.0.0.1:4101`);
    expect(env.NODE_EXTRA_CA_CERTS).toBe(join(root, 'aipp', 'proxy', 'ca.pem'));
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(out.join('\n')).toContain('Remote Control available');
    // The token never reaches aipp's own connect state.
    const state = readFileSync(
      join(root, 'aipp', 'connect-state.json'),
      'utf8',
    );
    expect(state).not.toContain(token());

    const status = capture();
    await runCli(['connect', '--status'], { ...deps, io: status.io });
    const line = status.out.find((l) => l.startsWith('claude (user)')) ?? '';
    expect(line).toContain('proxy http://aipp:***@127.0.0.1:4101');
    expect(line).not.toContain(token());

    expect(await runCli(['disconnect', 'claude'], { ...deps, io })).toBe(0);
    expect(userSettings().env).toBeUndefined();
  });

  it('writes project scope to settings.local.json, never settings.json', async () => {
    const { io } = capture();
    await runCli(['connect', 'claude', '--project'], {
      ...deps,
      io,
      probeProxy: async () => true,
    });
    const local = join(root, 'repo', '.claude', 'settings.local.json');
    expect(readFileSync(local, 'utf8')).toContain('HTTPS_PROXY');
    // The per-project data-region header rides along (Task 69).
    expect(readFileSync(local, 'utf8')).toContain('x-aipp-project: repo');
    expect(existsSync(join(root, 'repo', '.claude', 'settings.json'))).toBe(
      false,
    );
  });

  it('replaces a base-URL connection, which would switch Remote Control off', async () => {
    const { io, out } = capture();
    await runCli(['connect', 'claude', '--base-url'], { ...deps, io });
    expect(claudeBaseUrl(settings())).toBe('http://127.0.0.1:4100');
    await runCli(['connect', 'claude'], {
      ...deps,
      io,
      probeProxy: async () => true,
    });
    expect(claudeBaseUrl(settings())).toBeUndefined();
    expect(userSettings().env?.HTTPS_PROXY).toContain('@127.0.0.1:4101');
    expect(out.join('\n')).toContain(
      'Removed the ANTHROPIC_BASE_URL connection',
    );
    // And back: base-URL mode removes the proxy keys.
    await runCli(['connect', 'claude', '--base-url'], { ...deps, io });
    expect(userSettings().env?.HTTPS_PROXY).toBeUndefined();
    expect(claudeBaseUrl(settings())).toBe('http://127.0.0.1:4100');
  });

  it('works with a LAN-bound gateway without writing its token anywhere', async () => {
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
    const { io } = capture();
    const code = await runCli(['connect', 'claude'], {
      ...deps,
      io,
      configFile,
      probeProxy: async () => true,
    });
    expect(code).toBe(0);
    expect(readFileSync(settings(), 'utf8')).not.toContain('tok-123456789012');
  });

  it('aipp proxy init and status', async () => {
    rmSync(join(root, 'aipp', 'proxy'), { recursive: true });
    const init = capture();
    expect(await runCli(['proxy', 'init'], { ...deps, io: init.io })).toBe(0);
    expect(init.out[0]).toContain('authority and token written');
    const first = token();
    const again = capture();
    await runCli(['proxy', 'init'], { ...deps, io: again.io });
    expect(again.out[0]).toContain('already initialized');
    expect(token()).toBe(first);
    await runCli(['proxy', 'init', '--rotate'], { ...deps, io: again.io });
    expect(token()).not.toBe(first);

    const status = capture();
    expect(
      await runCli(['proxy', 'status'], {
        ...deps,
        io: status.io,
        probePort: async () => true,
      }),
    ).toBe(0);
    expect(status.out.join('\n')).toContain('initialized, port 4101 answering');
    expect(status.out.join('\n')).toContain('intercepts: api.anthropic.com');
    expect(status.out.join('\n')).not.toContain(token());
    expect(await runCli(['proxy', 'bogus'], { ...deps, io: status.io })).toBe(
      2,
    );
  });
});
