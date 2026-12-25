/**
 * `aipp codex` (Task 140): several ChatGPT logins, chosen by the user.
 * Codex itself is never started here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { runCli } from '../../src/cli/cli.js';
import { codexAccount } from '../../src/gateway/codex-passthrough.js';
import { findCodex } from '../../src/ops/connect/codex-logins.js';

const NOW = Date.parse('2026-12-24T18:00:00.000Z');
const TOKEN = 'secret-login-token';
const URL = 'http://127.0.0.1:4100';
const THROUGH = `openai_base_url = "${URL}/backend-api/codex"`;

let root: string;
let home: string;
let aipp: string;
let bin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aipp-codex-'));
  home = join(root, 'user');
  aipp = join(root, 'aipp');
  bin = join(root, 'bin');
  for (const dir of [join(home, '.codex'), aipp, bin]) {
    mkdirSync(dir, { recursive: true });
  }
  // Codex as the platform finds it.
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'codex.exe'), '');
  } else {
    writeFileSync(join(bin, 'codex'), '');
  }
  vi.stubEnv('AIPP_HOME', aipp);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const signIn = (dir: string, account: string) =>
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: TOKEN, account_id: account },
    }),
  );
const config = (dir: string) => join(dir, 'config.toml');

function setup(gatewayUp = true) {
  const out: string[] = [];
  const err: string[] = [];
  const started: Array<{ args: string[]; home?: string; other?: string }> = [];
  const run = async (...args: string[]) => {
    out.length = 0;
    err.length = 0;
    return runCli(args, {
      io: { out: (l) => out.push(l), err: (l) => err.push(l) },
      configFile: join(aipp, 'config.json'),
      homeDir: home,
      cwd: root,
      now: () => new Date(NOW),
      env: { PATH: `${join(root, 'nothing')}${delimiter}${bin}`, OTHER: 'x' },
      probeHealth: async () => gatewayUp,
      runProgram: async (_command, a, env) => {
        started.push({ args: a, home: env.CODEX_HOME, other: env.OTHER });
        return 7;
      },
    });
  };
  return { run, out, err, started };
}

describe('aipp codex', () => {
  it('shows how full each plan is and leaves the choice to the user', async () => {
    const { run, out, started } = setup();
    signIn(join(home, '.codex'), 'acc-1');
    await run('codex', 'add', 'work');
    await run('codex', 'add', 'third');
    await run('codex', 'add', 'spare');
    signIn(join(home, '.codex-work'), 'acc-2');
    signIn(join(home, '.codex-third'), 'acc-1');
    writeFileSync(
      join(aipp, 'subscription-windows.json'),
      JSON.stringify({
        fired: [],
        snapshots: [
          {
            account: codexAccount('acc-1'),
            provider: 'openai',
            observedAt: NOW - 2 * 3_600_000,
            windows: [
              { window: '5h', utilization: 0.9, resetsAt: NOW - 1 },
              {
                window: '7d',
                utilization: 0.24,
                resetsAt: NOW + 26 * 3_600_000,
              },
            ],
          },
          // Not a ChatGPT plan, whatever its fingerprint.
          {
            account: codexAccount('acc-2'),
            observedAt: NOW,
            windows: [{ window: '7d', utilization: 0.5 }],
          },
        ],
      }),
    );
    expect(await run('codex')).toBe(0);
    expect(out).toEqual([
      'Codex logins',
      '  main   5h reset since the last reading, 7d 24% used (resets in 1d 2h); read 2h 0m ago',
      '  work   no reading yet: it comes with the first request through aipp',
      '  third  the same ChatGPT account as "main": they share one plan',
      '  spare  not signed in: aipp codex spare login',
      '',
      'Start one with: aipp codex NAME',
    ]);
    expect(started).toEqual([]);
  });

  it('starts Codex in the home of the login, with the arguments given', async () => {
    const { run, started } = setup();
    signIn(join(home, '.codex'), 'acc-1');
    await run('codex', 'add', 'work');
    signIn(join(home, '.codex-work'), 'acc-2');
    expect(await run('codex', 'work', 'exec', '--json', 'a b')).toBe(7);
    expect(await run('codex', 'main')).toBe(7);
    expect(started.map((s) => ({ ...s, args: s.args }))).toEqual([
      {
        args: ['exec', '--json', 'a b'],
        home: join(home, '.codex-work'),
        other: 'x',
      },
      { args: [], home: join(home, '.codex'), other: 'x' },
    ]);
  });

  it('starts nothing for a name it does not know or a login without sign-in', async () => {
    const { run, err, started } = setup();
    expect(await run('codex', 'wrk')).toBe(2);
    expect(err.join()).toContain('there is no login "wrk"; there are: main');
    await run('codex', 'add', 'work');
    expect(await run('codex', 'work')).toBe(1);
    expect(err.join()).toContain('run: aipp codex work login');
    expect(started).toEqual([]);
    // Signing in is the one thing it is started for.
    expect(await run('codex', 'work', 'login')).toBe(7);
    expect(started[0]).toMatchObject({ args: ['login'] });
  });

  it('gives a new login the settings of the main one, without its sign-in', async () => {
    const { run, out } = setup();
    const main = join(home, '.codex');
    signIn(main, 'acc-1');
    const settings = 'model = "gpt-6.2-sol"\n\n[tui]\ntheme = "dark"\n';
    writeFileSync(config(main), settings);
    await run('connect', 'codex');
    expect(readFileSync(config(main), 'utf8')).toContain(THROUGH);
    expect(await run('codex', 'add', 'work')).toBe(0);
    expect(out.join('\n')).toContain('copy of your Codex settings');
    const work = join(home, '.codex-work');
    expect(readFileSync(config(work), 'utf8')).toBe(settings);
    expect(readdirSync(work)).toEqual(['config.toml']);
    // What aipp keeps: names and folders.
    const kept = readFileSync(join(aipp, 'codex-logins.json'), 'utf8');
    expect(JSON.parse(kept)).toEqual({
      version: 1,
      logins: [{ label: 'work', home: work }],
    });
  });

  it('starts Codex without aipp when it cannot edit its settings (Task 147)', async () => {
    const { run, err, started } = setup();
    const main = join(home, '.codex');
    const work = join(home, '.codex-work');
    signIn(main, 'acc-1');
    await run('codex', 'add', 'work');
    signIn(work, 'acc-2');
    await run('connect', 'codex');
    const own = '"openai_base_url" = "http://mine"\n';
    writeFileSync(config(work), own);
    expect(await run('codex', 'work')).toBe(7);
    expect(err.join()).toContain('Codex starts without aipp');
    expect(started).toHaveLength(1);
    expect(readFileSync(config(work), 'utf8')).toBe(own);
  });

  it('sends a further login through aipp when the main one goes there, and undoes both', async () => {
    const { run, err } = setup();
    const main = join(home, '.codex');
    const work = join(home, '.codex-work');
    signIn(main, 'acc-1');
    writeFileSync(config(main), 'model = "m"\n');
    await run('codex', 'add', 'work');
    signIn(work, 'acc-2');
    // The main one is direct: so is this one.
    await run('codex', 'work');
    expect(readFileSync(config(work), 'utf8')).not.toContain(THROUGH);
    await run('connect', 'codex');
    // Not while signing in.
    await run('codex', 'work', 'login');
    expect(readFileSync(config(work), 'utf8')).not.toContain(THROUGH);
    await run('codex', 'work');
    expect(readFileSync(config(work), 'utf8')).toContain(THROUGH);
    expect(err.join()).toContain('now goes through aipp');
    // Said once: the next start changes nothing.
    await run('codex', 'work');
    expect(err).toEqual([]);
    await run('disconnect', 'codex');
    expect(readFileSync(config(work), 'utf8')).toBe('model = "m"\n');
    expect(readFileSync(config(main), 'utf8')).toBe('model = "m"\n');
  });

  it('does not point a login at a gateway that does not answer', async () => {
    const main = join(home, '.codex');
    signIn(main, 'acc-1');
    writeFileSync(config(main), 'model = "m"\n');
    const up = setup();
    await up.run('connect', 'codex');
    await up.run('codex', 'add', 'work');
    signIn(join(home, '.codex-work'), 'acc-2');
    const down = setup(false);
    expect(await down.run('codex', 'work')).toBe(7);
    expect(down.err.join()).toContain('aipp does not answer');
    expect(
      readFileSync(config(join(home, '.codex-work')), 'utf8'),
    ).not.toContain(THROUGH);
  });

  it('names an existing home, also the main one, and forgets it without deleting', async () => {
    const { run, out } = setup();
    signIn(join(home, '.codex'), 'acc-1');
    expect(
      await run('codex', 'add', 'private', '--home', join(home, '.codex')),
    ).toBe(0);
    expect(out.join()).not.toContain('copy of');
    await run('codex');
    expect(out[1]).toMatch(/^ {2}private {2}no reading yet/);
    expect(out.join()).not.toContain('main');
    expect(await run('codex', 'remove', 'private')).toBe(0);
    expect(existsSync(join(home, '.codex', 'auth.json'))).toBe(true);
    await run('codex');
    expect(out[1]).toContain('main');
  });

  it('refuses names and folders that cannot work', async () => {
    const { run, err } = setup();
    await run('codex', 'add', 'work');
    for (const args of [
      ['add', 'work'],
      ['add', 'main'],
      ['add', 'remove'],
      ['add', 'Work'],
      ['add', 'other', '--home', join(home, '.codex-work')],
      ['remove', 'nobody'],
    ]) {
      expect(await run('codex', ...args), args.join(' ')).toBe(1);
      expect(err).toHaveLength(1);
    }
    for (const args of [['add'], ['add', 'a', 'b'], ['remove']]) {
      expect(await run('codex', ...args), args.join(' ')).toBe(2);
    }
  });

  it('never prints or keeps a login token', async () => {
    const { run, out, err } = setup();
    signIn(join(home, '.codex'), 'acc-1');
    const said: string[] = [];
    for (const args of [['add', 'work'], [], ['main'], ['nobody']]) {
      await run('codex', ...args);
      said.push(...out, ...err);
    }
    for (const f of readdirSync(aipp)) {
      said.push(readFileSync(join(aipp, f), 'utf8'));
    }
    expect(said.join('\n')).not.toContain(TOKEN);
    expect(said.join('\n')).not.toContain('acc-1');
  });

  it('is shown by connect --status when it goes through aipp', async () => {
    const { run, out } = setup();
    signIn(join(home, '.codex'), 'acc-1');
    await run('connect', 'codex');
    await run('connect', '--status');
    expect(out.join('\n')).toMatch(
      /codex: +http:\/\/127\.0\.0\.1:4100 {2}\(login: chatgpt\)/,
    );
  });
});

describe('findCodex', () => {
  const at =
    (...files: string[]) =>
    (p: string) =>
      files.includes(p);
  const PATH = ['/a', '/b'].join(delimiter);

  it('finds the program, in the order of PATH', () => {
    expect(findCodex({ PATH }, 'linux', at(join('/b', 'codex')))).toEqual({
      command: join('/b', 'codex'),
      args: [],
    });
    expect(findCodex({ PATH }, 'linux', at())).toBeUndefined();
    expect(findCodex({}, 'linux', at(join('/b', 'codex')))).toBeUndefined();
  });

  it('starts the script behind an npm install on Windows, without a shell', () => {
    const script = join(
      '/b',
      'node_modules',
      '@openai',
      'codex',
      'bin',
      'codex.js',
    );
    const npm = at(join('/b', 'codex.cmd'), script);
    expect(findCodex({ Path: PATH }, 'win32', npm)).toEqual({
      command: process.execPath,
      args: [script],
    });
    expect(
      findCodex({ PATH }, 'win32', at(join('/a', 'codex.exe'), script)),
    ).toEqual({ command: join('/a', 'codex.exe'), args: [] });
    expect(
      findCodex({ PATH }, 'win32', at(join('/b', 'codex.cmd'))),
    ).toBeUndefined();
  });
});
