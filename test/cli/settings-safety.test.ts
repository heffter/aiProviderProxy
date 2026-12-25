/**
 * Task 147: commands that write files of the owner change only what they were
 * asked to, and put back what was there. Everything runs in temporary homes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCli } from '../../src/cli/cli.js';
import type { CliDeps } from '../../src/cli/shared.js';
import { setConfigValue } from '../../src/config/loader.js';
import { migrateFromRelayplane } from '../../src/config/migrate-relayplane.js';
import {
  redactString,
  redactSettings,
  redactValue,
} from '../../src/config/redact.js';
import { gatewayCouncil } from '../../src/council/mcp.js';
import {
  createLocalFetch,
  LOCAL_FETCH_LIMIT_MS,
} from '../../src/net/local-fetch.js';
import { probeProxy } from '../../src/proxy/probe.js';
import { createClaudeProxy } from '../../src/proxy/server.js';
import { INTERCEPT_HOSTS, initProxyState } from '../../src/proxy/state.js';
import {
  codexConfigFile,
  codexConfigWithoutAipp,
  connectClaude,
  connectClaudeProxy,
  connectCodex,
  disconnectClaude,
  disconnectClaudeProxy,
  disconnectCodex,
  type ConnectPaths,
} from '../../src/ops/connect/index.js';
import {
  installService,
  windowsLauncher,
  windowsSupervisor,
} from '../../src/ops/service/install.js';
import { launchdPlist, systemdUnit } from '../../src/ops/service/templates.js';
import { acquireInstanceLock } from '../../src/runtime/instance-lock.js';

let root: string;
let home: string;
let paths: ConnectPaths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aipp-safety-'));
  home = join(root, 'aipp');
  paths = { home: join(root, 'home'), aippHome: home, cwd: join(root, 'repo') };
  vi.stubEnv('AIPP_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const put = (file: string, content: unknown): string => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return file;
};
const text = (file: string): string => readFileSync(file, 'utf8');
const json = (file: string): Record<string, unknown> =>
  JSON.parse(text(file)) as Record<string, unknown>;
const run = async (args: string[], deps: Partial<CliDeps> = {}) => {
  const lines: string[] = [];
  const code = await runCli(args, {
    homeDir: paths.home,
    cwd: paths.cwd,
    configFile: join(home, 'config.json'),
    io: { out: (l) => lines.push(l), err: (l) => lines.push(l) },
    ...deps,
  });
  return { code, said: lines.join('\n') };
};

describe('a command that changes one setting', () => {
  const written = {
    version: 1,
    server: { port: 4555 },
    myNote: 'keep me',
    routing: { presets: { small: { mode: 'cascade' } } },
  };

  it.each([
    [['content-log', 'off'], { contentLog: { enabled: false } }],
    [['mesh', 'on'], { mesh: { enabled: true } }],
    [
      ['preset', 'use', 'small'],
      { routing: { ...written.routing, preset: 'small' } },
    ],
  ])('%j writes that one, and no value of this shell', async (args, change) => {
    const file = put(join(home, 'config.json'), written);
    vi.stubEnv('AIPP_PORT', '9999');
    vi.stubEnv('AIPP_ROUTING_MODE', 'complexity');
    expect((await run(args)).code).toBe(0);
    expect(json(file)).toEqual({ ...written, ...change });
    expect(json(`${file}.bak`)).toEqual(written);
  });

  it('makes the file when there is none', async () => {
    expect((await run(['content-log', 'off'])).code).toBe(0);
    expect(json(join(home, 'config.json'))).toEqual({
      contentLog: { enabled: false },
    });
  });

  it('leaves the file alone when the result would not load', () => {
    const file = put(join(home, 'config.json'), written);
    expect(() => setConfigValue(['server', 'port'], 'many', file)).toThrow(
      'Refusing to save',
    );
    expect(json(file)).toEqual(written);
  });
});

describe('migrate-from-relayplane', () => {
  const migrate = (force = false, replaceConfig = false) =>
    migrateFromRelayplane({
      relayplaneHome: join(root, 'old'),
      targetHome: home,
      force,
      replaceConfig,
    });

  it('never writes over what aipp has', () => {
    put(join(root, 'old', 'config.json'), { budget: { enabled: true } });
    put(join(root, 'old', 'history.jsonl'), 'old');
    put(join(root, 'old', 'budget.db'), 'old');
    put(join(root, 'old', 'agents.json'), 'old');
    put(join(home, 'config.json'), { server: { port: 4555 } });
    put(join(home, 'history.jsonl'), 'mine');
    put(join(home, 'budget.db'), 'mine');

    for (const force of [false, true]) {
      const r = migrate(force);
      expect(text(join(home, 'history.jsonl'))).toBe('mine');
      expect(text(join(home, 'budget.db'))).toBe('mine');
      expect(r.warnings.join('\n')).toContain('Kept your');
    }
    expect(text(join(home, 'agents.json'))).toBe('old');
    // --force is for the data: the config stays, however often it runs.
    const mine = { server: { port: 4555 } };
    expect(json(join(home, 'config.json'))).toEqual(mine);
    // Replaced only when that is asked for, and never without a copy left.
    migrate(false, true);
    migrate(false, true);
    expect(json(join(home, 'config.json')).budget).toMatchObject({
      enabled: true,
    });
    const copies = readdirSync(home)
      .filter((n) => n.startsWith('config.json.before-migration-'))
      .map((n) => json(join(home, n)));
    expect(copies).toContainEqual(mine);
  });

  it('turns no cache on, and puts the mesh where aipp reads it', () => {
    put(join(root, 'old', 'config.json'), {});
    put(join(root, 'old', 'mesh.db'), 'mesh');
    put(join(root, 'old', 'mesh.db-wal'), 'newest');
    expect(migrate().copiedFiles).toEqual(['mesh.db']);
    expect(json(join(home, 'config.json')).cache).toMatchObject({
      enabled: false,
    });
    expect(text(join(home, 'mesh', 'mesh.db'))).toBe('mesh');
    expect(text(join(home, 'mesh', 'mesh.db-wal'))).toBe('newest');
  });

  it('puts no database next to the log of another', () => {
    put(join(root, 'old', 'budget.db'), 'old');
    put(join(root, 'old', 'budget.db-wal'), 'old');
    put(join(home, 'budget.db-wal'), 'mine');
    expect(migrate().warnings.join()).toContain('budget.db-wal');
    expect(text(join(home, 'budget.db-wal'))).toBe('mine');
    expect(existsSync(join(home, 'budget.db'))).toBe(false);
  });

  it('stops at a config it cannot read, and can be run again', () => {
    put(join(root, 'old', 'config.json'), '{ "budget": ');
    expect(() => migrate()).toThrow('not valid JSON');
    expect(existsSync(home)).toBe(false);
    put(join(root, 'old', 'config.json'), { cache: { enabled: true } });
    expect(migrate().alreadyMigrated).toBe(false);
  });

  it('does not run beside a gateway', async () => {
    vi.stubEnv('RELAYPLANE_HOME_OVERRIDE', root);
    const release = await acquireInstanceLock(home, 0);
    try {
      const r = await run(['migrate-from-relayplane']);
      expect(r.code).toBe(1);
      expect(r.said).toContain('the gateway is running');
      expect(existsSync(join(home, 'config.json'))).toBe(false);
    } finally {
      release?.();
    }
    await vi.waitFor(async () =>
      expect((await run(['migrate-from-relayplane'])).code).toBe(0),
    );
  });
});

describe('connect, a change by hand, connect again, disconnect', () => {
  const user = () => join(paths.home, '.claude', 'settings.json');
  const env = () => (json(user()).env ?? {}) as Record<string, string>;
  const change = (name: string, value: string | undefined) => {
    const settings = json(user());
    const next = { ...(settings.env as Record<string, string>) };
    if (value === undefined) delete next[name];
    else next[name] = value;
    put(user(), { ...settings, env: next });
  };
  const target = (token: string) => ({
    proxyUrl: `http://aipp:${token}@127.0.0.1:4101`,
    caFile: '/ca.pem',
  });

  it('gives back the value of the change: base URL', () => {
    put(user(), { env: { ANTHROPIC_BASE_URL: 'http://first' } });
    connectClaude(paths, 'http://127.0.0.1:4100');
    change('ANTHROPIC_BASE_URL', 'http://mine');
    connectClaude(paths, 'http://127.0.0.1:4100');
    disconnectClaude(paths);
    expect(env()).toEqual({ ANTHROPIC_BASE_URL: 'http://mine' });
  });

  it('gives back the value of the change: proxy', () => {
    put(user(), { env: { NO_PROXY: 'first', HTTPS_PROXY: 'http://corp' } });
    connectClaudeProxy(paths, target('a'));
    change('NO_PROXY', 'mine');
    change('NODE_EXTRA_CA_CERTS', undefined);
    connectClaudeProxy(paths, target('b'));
    expect(env().NO_PROXY).not.toBe('mine');
    disconnectClaudeProxy(paths);
    // The untouched one goes back to before the first connect.
    expect(env()).toEqual({ NO_PROXY: 'mine', HTTPS_PROXY: 'http://corp' });
  });

  it('keeps a header added since, without the project line of aipp', () => {
    const local = join(paths.cwd, '.claude', 'settings.local.json');
    connectClaudeProxy(paths, target('a'), true);
    const settings = json(local);
    const vars = settings.env as Record<string, string>;
    vars.ANTHROPIC_CUSTOM_HEADERS += '\nx-mine: 1';
    put(local, settings);
    connectClaudeProxy(paths, target('b'), true);
    disconnectClaudeProxy(paths, true);
    expect(json(local).env).toEqual({ ANTHROPIC_CUSTOM_HEADERS: 'x-mine: 1' });
  });

  it('gives back the value of the change: Codex, both logins', () => {
    const config = codexConfigFile(paths);
    put(config, 'model_provider = "first"\n');
    connectCodex(paths, 'http://127.0.0.1:4100');
    put(config, text(config).replace('"aipp"', '"mine"'));
    connectCodex(paths, 'http://127.0.0.1:4100');
    disconnectCodex(paths);
    expect(text(config)).toBe('model_provider = "mine"\n');

    put(join(dirname(config), 'auth.json'), { auth_mode: 'chatgpt' });
    put(config, 'openai_base_url = "http://first"\n');
    connectCodex(paths, 'http://127.0.0.1:4100');
    put(config, 'openai_base_url = "http://mine"\n');
    connectCodex(paths, 'http://127.0.0.1:4100');
    disconnectCodex(paths);
    expect(text(config)).toBe('openai_base_url = "http://mine"\n');
  });
});

describe('connect codex and a config.toml with texts of several lines', () => {
  const TOML = [
    'instructions = """',
    '[not a table]',
    'model_provider = "not a setting"',
    'a \\""" quote, and # no comment',
    '"""',
    "literal = '''",
    '[model_providers.aipp]',
    "'''",
    'list = [ # with "a bracket ]"',
    '  ["a", "b"],',
    ']',
    'name = "it\'s [x" # """',
    '',
    '[real]',
    'key = 1',
    '',
  ].join('\n');

  it.each(['apikey', 'chatgpt'])(
    'writes its line between settings and takes it out again (%s)',
    (auth_mode) => {
      const file = put(codexConfigFile(paths), TOML);
      put(join(dirname(file), 'auth.json'), { auth_mode });
      connectCodex(paths, 'http://127.0.0.1:4100');
      const lines = text(file).split('\n');
      const at = lines.findIndex((l) =>
        /^(model_provider|openai_base_url) = "(aipp|http)/.test(l),
      );
      // Right before the first real table; everything above is untouched.
      expect(lines[at + 1]).toBe('[real]');
      expect(lines.slice(0, at)).toEqual(TOML.split('\n').slice(0, 13));
      disconnectCodex(paths);
      expect(text(file)).toBe(TOML);
    },
  );
});

describe('connect codex and other legal forms of config.toml', () => {
  const url = 'http://127.0.0.1:4100';
  const config = (content: string, auth_mode = 'apikey') => {
    const file = put(codexConfigFile(paths), content);
    put(join(dirname(file), 'auth.json'), { auth_mode });
    return file;
  };

  it.each([
    [
      'a # in the value',
      'openai_base_url = "https://h/x#frag" # mine\n',
      'chatgpt',
    ],
    ['single quotes', "openai_base_url = 'https://h/x#frag'\n", 'chatgpt'],
    ['a # in the provider', 'model_provider = "a#b"\n', 'apikey'],
    ['a byte order mark', '\ufeff[real]\nkey = 1\n', 'apikey'],
    ['comments after', 'a = 1\n\n# about b\n[b]\nc = 1\n', 'apikey'],
  ])('puts back %s', (_name, content, auth_mode) => {
    const file = config(content, auth_mode);
    connectCodex(paths, url);
    expect(text(file).lastIndexOf('\ufeff')).toBeLessThan(1);
    connectCodex(paths, 'http://127.0.0.1:4200');
    disconnectCodex(paths);
    expect(text(file)).toBe(content.replace(' # mine', ''));
  });

  it.each([
    '"model_provider" = "x"\n',
    'model_provider = """\nx"""\n',
    'model_provider = "a"\nmodel_provider = "b"\n',
    'model_providers = { x = { name = "x" } }\n',
    'model_providers.x.name = "x"\n',
  ])('refuses one it cannot edit, and leaves it alone: %j', (content) => {
    const file = config(content);
    expect(() => connectCodex(paths, url)).toThrow('in a way aipp');
    expect(text(file)).toBe(content);
  });

  it('with a ChatGPT login minds only the setting it writes', () => {
    const content = 'model_providers.x.name = "x"\n"model_provider" = "x"\n';
    const file = config(content, 'chatgpt');
    expect(connectCodex(paths, url).outcome).toBe('connected');
    disconnectCodex(paths);
    expect(text(file)).toBe(content);
    put(file, '"openai_base_url" = "http://x"\n');
    expect(() => connectCodex(paths, url)).toThrow('in a way aipp');
  });

  it('undoes nothing when it then has to refuse', () => {
    const file = config('model_providers.x.name = "x"\n', 'chatgpt');
    connectCodex(paths, url);
    const connected = text(file);
    put(join(dirname(file), 'auth.json'), { auth_mode: 'apikey' });
    expect(() => connectCodex(paths, url)).toThrow('in a way aipp');
    expect(text(file)).toBe(connected);
  });

  it('writes no file for a login whose folder is gone', () => {
    const file = config('');
    connectCodex(paths, url);
    rmSync(dirname(file), { recursive: true });
    disconnectCodex(paths);
    expect(existsSync(dirname(file))).toBe(false);
  });

  it('knows its table again with a comment, and removes what is in it', () => {
    const file = config('a = 1\n');
    connectCodex(paths, url);
    put(
      file,
      text(file).replace(
        '[model_providers.aipp]',
        '[ model_providers."aipp" ] # mine',
      ) +
        '\n[model_providers.aipp.http_headers]\nx = "1"\n\n# about last\n[last]\nb = 1\n',
    );
    connectCodex(paths, 'http://127.0.0.1:4200');
    expect(text(file).match(/base_url/g)).toHaveLength(1);
    disconnectCodex(paths);
    expect(text(file)).not.toContain('aipp');
    expect(text(file)).toContain('# about last\n[last]\nb = 1\n');
  });

  it('leaves no table behind when the user chose another provider', () => {
    const file = config('model_provider = "x"\n');
    connectCodex(paths, url);
    put(file, text(file).replace('"aipp"', '"mine"'));
    expect(disconnectCodex(paths).outcome).toBe('changed');
    expect(text(file)).toBe('model_provider = "mine"\n');
    expect(connectCodex(paths, url).outcome).toBe('connected');
  });

  it('starts a further login with the address the user chose', () => {
    const file = config('openai_base_url = "http://first"\n', 'chatgpt');
    connectCodex(paths, url);
    put(file, 'openai_base_url = "http://mine"\n');
    expect(codexConfigWithoutAipp(paths)).toBe(
      'openai_base_url = "http://mine"\n',
    );
  });
});

describe('connect claude and what the user wrote', () => {
  it("gives back the user's own project line, and follows a port set by hand", () => {
    const file = join(paths.cwd, '.claude', 'settings.json');
    const before = {
      ANTHROPIC_CUSTOM_HEADERS: 'x-mine: 1\nx-aipp-project: other',
    };
    put(file, { env: before });
    connectClaude(paths, 'http://127.0.0.1:4100', true);
    put(file, text(file).replace(':4100', ':4200'));
    expect(connectClaude(paths, 'http://127.0.0.1:4200', true).outcome).toBe(
      'already',
    );
    expect(disconnectClaude(paths, true).outcome).toBe('disconnected');
    expect(json(file).env).toEqual(before);
  });
});

describe('the project line of the user', () => {
  const headers = (file: string) =>
    (json(file).env as Record<string, string>).ANTHROPIC_CUSTOM_HEADERS;
  const set = (file: string, value: string) => {
    const settings = json(file);
    put(file, {
      ...settings,
      env: {
        ...(settings.env as object),
        ANTHROPIC_CUSTOM_HEADERS: value,
      },
    });
  };
  const own = 'x-aipp-project: other';

  it('that replaced the one of aipp is left alone', () => {
    const file = join(paths.cwd, '.claude', 'settings.json');
    put(file, { env: { ANTHROPIC_CUSTOM_HEADERS: 'x-aipp-project: first' } });
    connectClaude(paths, 'http://127.0.0.1:4100', true);
    set(file, own);
    disconnectClaude(paths, true);
    expect(headers(file)).toBe(own);
  });

  it('comes back in proxy mode too, with a header added since', () => {
    const file = join(paths.cwd, '.claude', 'settings.local.json');
    const target = (t: string) => ({
      proxyUrl: `http://aipp:${t}@127.0.0.1:4101`,
      caFile: '/c',
    });
    put(file, { env: { ANTHROPIC_CUSTOM_HEADERS: own } });
    connectClaudeProxy(paths, target('a'), true);
    set(file, `${headers(file)}\nx-mine: 1`);
    connectClaudeProxy(paths, target('b'), true);
    disconnectClaudeProxy(paths, true);
    expect(headers(file)).toBe(`x-mine: 1\n${own}`);
  });
});

describe('the copy of a file aipp changes', () => {
  it('of a project is kept where git does not look', () => {
    const local = put(join(paths.cwd, '.claude', 'settings.local.json'), {
      env: { KEY: 'secret-of-mine' },
    });
    const target = { proxyUrl: 'http://aipp:t@127.0.0.1:4101', caFile: '/c' };
    connectClaudeProxy(paths, target, true);
    connectClaude(paths, 'http://127.0.0.1:4100', true);
    for (const name of readdirSync(dirname(local))) {
      expect(name).not.toContain('backup');
    }
    const [copy] = readdirSync(join(home, 'connect-backups'));
    expect(text(join(home, 'connect-backups', copy))).toContain(
      'secret-of-mine',
    );
    // One from before is named, not deleted.
    put(`${local}.aipp-backup`, '{}');
    expect(connectClaudeProxy(paths, target, true).note).toContain(
      'git can see it',
    );
    // Also when there is nothing to connect.
    const again = connectClaudeProxy(paths, target, true);
    expect([again.outcome, again.note]).toEqual([
      'already',
      expect.stringContaining('git can see it'),
    ]);
    expect(existsSync(`${local}.aipp-backup`)).toBe(true);
  });
});

describe('connect claude', () => {
  it('changes nothing while the proxy does not answer', async () => {
    const settings = put(join(paths.home, '.claude', 'settings.json'), '{}');
    const deps = {
      probeHealth: async () => true,
      probeProxy: async () => true,
    };
    // The first time: the running gateway has no proxy, whatever answers.
    const first = await run(['connect', 'claude'], deps);
    expect(first.code).toBe(1);
    expect(first.said).toContain('restart aipp');
    const dead = await run(['connect', 'claude'], {
      ...deps,
      probeProxy: async () => false,
    });
    expect(dead.code).toBe(1);
    expect(text(settings)).toBe('{}');
    expect((await run(['connect', 'claude'], deps)).code).toBe(0);
    expect(text(settings)).toContain('HTTPS_PROXY');
  });

  it('sends the token to no other machine', async () => {
    put(join(home, 'config.json'), { proxy: { host: '192.0.2.1' } });
    let asked = 0;
    const r = await run(['connect', 'claude'], {
      probeHealth: async () => true,
      probeProxy: async () => {
        asked += 1;
        return true;
      },
    });
    expect([r.code, asked]).toEqual([1, 0]);
  });

  it('knows a proxy that still runs with the token before', async () => {
    const { state } = initProxyState(home);
    const proxy = createClaudeProxy({
      host: '127.0.0.1',
      port: 0,
      token: state.token,
      gatewayUrl: 'http://127.0.0.1:9',
      authority: state.authority,
      interceptHosts: INTERCEPT_HOSTS,
    });
    const { port } = await proxy.listen();
    const probe = (s: typeof state) =>
      probeProxy({
        host: '127.0.0.1',
        port,
        token: s.token,
        caPem: s.authority.certPem,
      });
    const plain = createServer((_req, res) => res.end());
    await new Promise<void>((done) => plain.listen(0, '127.0.0.1', done));
    try {
      expect(await probe(state)).toBe(true);
      const next = initProxyState(home, { rotate: true }).state;
      expect(await probe(next)).toBe(false);
      // The right token with another authority is not enough either.
      expect(await probe({ ...next, token: state.token })).toBe(false);
      const other = (plain.address() as AddressInfo).port;
      expect(
        await probeProxy({
          host: '127.0.0.1',
          port: other,
          token: 't',
          caPem: state.authority.certPem,
        }),
      ).toBe(false);
    } finally {
      plain.closeAllConnections();
      plain.close();
      await proxy.close();
    }
    expect(await probe(state)).toBe(false);
  });
});

describe('aipp codex remove', () => {
  it('takes the login off aipp, and leaves the main one connected', async () => {
    const own = join(root, 'work');
    for (const dir of [own, join(paths.home, '.codex')]) {
      put(join(dir, 'auth.json'), { auth_mode: 'chatgpt' });
      put(join(dir, 'config.toml'), 'model = "x"\n');
      connectCodex({ ...paths, codexHome: dir }, 'http://127.0.0.1:4100');
    }
    await run(['codex', 'add', 'work', '--home', own]);
    expect(text(join(own, 'config.toml'))).toContain('openai_base_url');
    const r = await run(['codex', 'remove', 'work']);
    expect(r.code).toBe(0);
    expect(r.said).toContain('no longer goes through aipp');
    expect(text(join(own, 'config.toml'))).toBe('model = "x"\n');
    expect(existsSync(join(own, 'auth.json'))).toBe(true);
    // A name for Codex's own home can go; the home stays connected.
    await run(['codex', 'add', 'mine', '--home', join(paths.home, '.codex')]);
    await run(['codex', 'remove', 'mine']);
    expect(text(join(paths.home, '.codex', 'config.toml'))).toContain(
      'openai_base_url',
    );
  });
});

describe('config show', () => {
  it('prints no local key and no webhook secret', () => {
    const config = {
      proxy: { clientKey: 'a-key-of-any-shape', enabled: true },
      alerts: {
        webhookUrl: 'https://hooks.example.com/services/T0/B0/s3cr3t?k=s3cr3t',
        webhookAllowPrivateNetwork: false,
      },
      notes: 'with aippk_0123456789abcdef in it, http://me:s3cr3t@host:80/x',
      url: 'http://127.0.0.1:4100/v1/a@b',
    };
    const shown = JSON.stringify(redactSettings(config));
    expect(shown).not.toMatch(/s3cr3t|a-key-of-any-shape|0123456789/);
    expect(redactSettings(config)).toMatchObject({
      proxy: { enabled: true },
      alerts: {
        webhookUrl: 'https://hooks.example.com/<redacted>',
        webhookAllowPrivateNetwork: false,
      },
      url: 'http://127.0.0.1:4100/v1/a@b',
    });
    expect(redactSettings(redactSettings(config))).toEqual(
      redactSettings(config),
    );
  });

  it('leaves text with a port and an address as it is', () => {
    for (const plain of [
      '{"baseUrl":"http://localhost:3000","email":"me@example.com","x":1}',
      '{"error":{"url":"http://h:80","c":{"m":"x@y"}}}',
      'see http://localhost:3000?mail=a@b and http://h:80;a@b',
      'http://127.0.0.1:4100, then ask me@example.com',
    ]) {
      expect(redactString(plain)).toBe(plain);
    }
    for (const secret of ['12345', '1234-abc', '42!foo', '2024.x', 'a(b,c)']) {
      expect(redactString(`at http://me:${secret}@host/x`)).toBe(
        'at http://me:<redacted:secret>@host/x',
      );
    }
  });

  it('keeps addresses in prompts and answers, and is quick about them', () => {
    const prompt = {
      a: 'https://jira.example.com/x?key=PROJ-12&code=7',
      b: 'ssh://git@github.com/x',
      webhookUrl: 'https://hooks.example.com/a/b',
      headers: { accept: 'text/plain' },
    };
    expect(redactValue(prompt)).toEqual(prompt);
    const odd = `http://a/${'?'.repeat(200_000)}`;
    const from = performance.now();
    redactValue({ odd });
    redactSettings({ odd });
    // Quadratic work took over a minute for this.
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it('hides every way to put a secret into an address, and header values', async () => {
    const providers = {
      b: { baseUrl: 'https://h.example.com/v1?key=s3cr3t&region=eu' },
      c: { headers: { 'x-neutral': 's3cr3t' }, credentialMode: 'configured' },
    };
    put(join(home, 'config.json'), { providers });
    const { said } = await run(['config', 'show']);
    expect(said).not.toContain('s3cr3t');
    expect(said).toContain('region=eu');
    expect(said).toMatch(/"credentialMode": "configured"/);
    const urls = {
      c: 'https://s3cr3t@h.example.com/v1',
      a: 'redis://:s3cr3t@host:6379/0',
      b: 'https://me:s3/cr3t@host/x',
      d: 'redis://u:12/s3cr3t@host',
    };
    expect(JSON.stringify(redactSettings(urls))).not.toMatch(/s3cr3t|cr3t/);
    expect(redactSettings(redactSettings(urls))).toEqual(redactSettings(urls));
  });
});

describe('calls of commands to the gateway', () => {
  it('wait as long as it takes, and send the local key', async () => {
    // Node's own fetch gives up after five minutes; no command may use it.
    vi.stubGlobal('fetch', () => Promise.reject(new Error('plain fetch')));
    expect(LOCAL_FETCH_LIMIT_MS).toBe(0);
    const seen: unknown[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers['x-aipp-key']);
      setTimeout(() => res.end('{"answer":"late"}'), 2_500);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const late = gatewayCouncil({ baseUrl, localKey: 'k' })({
        question: 'q',
      });
      // With a limit the same answer comes too late, so the limit is what
      // counts; the default has none.
      const cut = createLocalFetch(1_000)(baseUrl).catch(
        (e: Error & { cause?: { code?: string } }) => e.cause?.code,
      );
      expect(await cut).toBe('UND_ERR_HEADERS_TIMEOUT');
      expect(await late).toEqual({ answer: 'late' });
      expect(seen).toContain('k');
    } finally {
      vi.unstubAllGlobals();
      server.closeAllConnections();
      server.close();
    }
  }, 15_000);
});

describe('what a service is told', () => {
  const env = { AIPP_HOME: '/srv/50% "a" b' };
  const input = { nodePath: '/opt/$my node', cliPath: '/srv/$x/aipp.js', env };

  it('has quoted paths and the home of aipp', () => {
    const unit = systemdUnit(input);
    expect(unit).toContain(
      'ExecStart="/opt/$my node" "/srv/$$x/aipp.js" start',
    );
    expect(unit).toContain('Environment="AIPP_HOME=/srv/50%% \\"a\\" b"');
    expect(launchdPlist(input)).toMatch(
      /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>AIPP_HOME<\/key>\s*<string>\/srv\/50% "a" b<\/string>/,
    );
    expect(launchdPlist({ ...input, env: {} })).not.toContain('Environment');
  });

  it('gives the supervisor before time for three looks at a held script', () => {
    const ps = windowsSupervisor({ nodePath: 'n', cliPath: 'c', port: 9 });
    const wait = Number(/WaitOne\((\d+)\)/.exec(ps)?.[1]);
    const round = Number(/Start-Sleep -Seconds (\d\d+)/.exec(ps)?.[1]);
    const tries = Number(/foreach \(\$try in 1\.\.(\d+)\)/.exec(ps)?.[1]);
    // A round: the sleep, two requests of 5 s at most, and the tries.
    expect(wait).toBeGreaterThan(3 * (round + 5 + tries) * 1000);
  });

  it('names an old supervisor that would not make room', () => {
    const input = {
      platform: 'windows' as const,
      nodePath: 'node',
      cliPath: 'aipp.js',
      aippHome: home,
      home: paths.home,
      appData: join(root, 'appdata'),
      port: 9,
    };
    const host = { run: () => 0, spawnDetached: () => undefined };
    expect(installService(input, host).note).toBeUndefined();
    expect(installService(input, host).note).toBeUndefined();
    put(join(home, 'aiproviderproxy-supervisor.ps1'), 'while (Test-Path x) {}');
    expect(installService(input, host).note).toContain('service uninstall');
  });

  it('is what this shell has', async () => {
    vi.stubEnv('AIPP_CONFIG_PATH', join(root, 'other.json'));
    const r = await run(['service', 'template', '--platform', 'launchd']);
    expect(r.said).toContain('<key>AIPP_HOME</key>');
    expect(r.said).toContain(join(root, 'other.json'));
  });
});

// The real programs, with a mutex, a port and a "gateway" of their own: the
// one of this machine is never touched.
describe.runIf(process.platform === 'win32')('on Windows itself', () => {
  const until = (what: () => boolean) =>
    vi.waitFor(() => expect(what()).toBe(true), {
      timeout: 40_000,
      interval: 250,
    });

  it('runs a script below a folder with accented letters', async () => {
    const dir = join(root, 'József O’Brien 50% ř');
    const script = put(
      join(dir, 'x.ps1'),
      "﻿[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'ran.txt'), 'jó')",
    );
    const launcher = put(join(root, 'go.cmd'), windowsLauncher(script));
    spawnSync('cmd.exe', ['/d', '/c', launcher], { stdio: 'ignore' });
    await until(() => existsSync(join(dir, 'ran.txt')));
    await until(() => text(join(dir, 'ran.txt')) === 'jó');
  }, 60_000);

  it('a new supervisor takes over from the one before', async () => {
    const dir = join(root, 'József O’Brien');
    const cli = put(
      join(dir, 'gateway.cjs'),
      "require('fs').appendFileSync(require('path').join(__dirname, 'started.txt'), process.env.AIPP_HOME + '\\n');",
    );
    const script = join(dir, 'supervisor.ps1');
    const install = (name: string) => {
      let own = windowsSupervisor({
        nodePath: process.execPath,
        cliPath: cli,
        // The discard port: nothing answers there.
        port: 9,
        env: { AIPP_HOME: name },
      });
      for (const [live, test] of [
        [
          'Local\\aiproviderproxy-supervisor',
          `Local\\aipp-test-${process.pid}-${root.slice(-6)}`,
        ],
        ['-Seconds 60', '-Seconds 1'],
      ]) {
        // Without this the test would use the mutex of the live service.
        expect(own.split(live)).toHaveLength(2);
        own = own.replace(live, test);
      }
      put(script, `\ufeff${own}`);
    };
    const start = () =>
      spawn(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
        { stdio: 'ignore', windowsHide: true },
      );
    const started = () =>
      existsSync(join(dir, 'started.txt'))
        ? text(join(dir, 'started.txt'))
        : '';
    const ended = (p: ReturnType<typeof spawn>) => p.exitCode !== null;

    install('első');
    const first = start();
    let second: ReturnType<typeof spawn> | undefined;
    try {
      await until(() => started().includes('első'));
      // A backup or a virus scan holds the script for some rounds.
      const held = spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `$f = [IO.File]::Open('${script.replace(/['\u2019]/g, '$&$&')}', 'Open', 'ReadWrite', 'None'); Start-Sleep 4; $f.Close(); 'held'`,
        ],
        { encoding: 'utf8' },
      );
      expect(held.stdout.trim()).toBe('held');
      const before = started().length;
      await until(() => started().length > before);
      expect(ended(first)).toBe(false);
      install('második');
      second = start();
      await until(() => ended(first));
      await until(() => started().includes('második'));
      expect(ended(second)).toBe(false);
      rmSync(script);
      await until(() => ended(second as ReturnType<typeof spawn>));
    } finally {
      rmSync(script, { force: true });
      first.kill();
      second?.kill();
    }
  }, 120_000);
});
