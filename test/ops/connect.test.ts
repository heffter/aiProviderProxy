/**
 * `aipp connect` / `disconnect` file edits (Task 66). Every test runs in a
 * temporary home; the real tool configs are never touched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConnectError,
  claudeBaseUrl,
  claudeSettingsFile,
  codexBaseUrl,
  codexConfigFile,
  connectClaude,
  connectClaudeProxy,
  connectCodex,
  disconnectClaude,
  disconnectClaudeProxy,
  disconnectCodex,
  redactProxyUrl,
  type ConnectPaths,
} from '../../src/ops/connect/index.js';

const URL = 'http://127.0.0.1:4100';
let root: string;
let paths: ConnectPaths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aipp-connect-'));
  paths = {
    home: join(root, 'home'),
    aippHome: join(root, 'aipp'),
    cwd: join(root, 'repo'),
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
}

describe('settings files are replaced in one step (Task 95)', () => {
  it('leaves no temp file behind, for Claude Code and for Codex', () => {
    const claude = claudeSettingsFile(paths);
    write(claude, JSON.stringify({ model: 'opus' }));
    connectClaude(paths, URL);
    const codex = codexConfigFile(paths);
    write(codex, 'model = "gpt"\n');
    connectCodex(paths, URL);
    for (const file of [claude, codex]) {
      const siblings = readdirSync(join(file, '..'));
      expect(siblings.filter((n) => n.includes('aipp-tmp'))).toEqual([]);
    }
    expect(JSON.parse(readFileSync(claude, 'utf8')).model).toBe('opus');
  });

  it('writes through a symbolic link instead of replacing it', (context) => {
    const real = join(root, 'dotfiles', 'settings.json');
    write(real, JSON.stringify({ model: 'opus' }));
    const link = claudeSettingsFile(paths);
    mkdirSync(join(link, '..'), { recursive: true });
    try {
      symlinkSync(real, link);
    } catch {
      // Windows without the symlink privilege: nothing to test here.
      context.skip();
    }
    connectClaude(paths, URL);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(claudeBaseUrl(link)).toBe(URL);
    expect(JSON.parse(readFileSync(real, 'utf8')).model).toBe('opus');
  });
});

describe('connect claude', () => {
  it('adds the base URL and keeps every other setting', () => {
    const file = claudeSettingsFile(paths);
    write(
      file,
      JSON.stringify({ model: 'opus', env: { FOO: '1' }, hooks: { a: [] } }),
    );
    expect(connectClaude(paths, URL).outcome).toBe('connected');
    const s = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(s).toEqual({
      model: 'opus',
      env: { FOO: '1', ANTHROPIC_BASE_URL: URL },
      hooks: { a: [] },
    });
    expect(existsSync(`${file}.aipp-backup`)).toBe(true);
  });

  it('restores exactly what was there on disconnect', () => {
    const file = claudeSettingsFile(paths);
    const before = { env: { ANTHROPIC_BASE_URL: 'https://other.example' } };
    write(file, JSON.stringify(before));
    connectClaude(paths, URL);
    expect(claudeBaseUrl(file)).toBe(URL);
    expect(disconnectClaude(paths).outcome).toBe('disconnected');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(before);
  });

  it('removes the env object it created', () => {
    const file = claudeSettingsFile(paths);
    write(file, JSON.stringify({ model: 'opus' }));
    connectClaude(paths, URL);
    disconnectClaude(paths);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ model: 'opus' });
  });

  it('creates a missing settings file and is idempotent', () => {
    expect(connectClaude(paths, URL).outcome).toBe('connected');
    expect(connectClaude(paths, URL).outcome).toBe('already');
    disconnectClaude(paths);
    expect(JSON.parse(readFileSync(claudeSettingsFile(paths), 'utf8'))).toEqual(
      {},
    );
  });

  it('writes project scope under the working directory', () => {
    connectClaude(paths, URL, true);
    expect(claudeBaseUrl(join(paths.cwd, '.claude', 'settings.json'))).toBe(
      URL,
    );
    expect(existsSync(claudeSettingsFile(paths))).toBe(false);
  });

  it('leaves a value the user changed afterwards alone', () => {
    const file = claudeSettingsFile(paths);
    connectClaude(paths, URL);
    write(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://x' } }));
    expect(disconnectClaude(paths).outcome).toBe('changed');
    expect(claudeBaseUrl(file)).toBe('https://x');
    expect(disconnectClaude(paths).outcome).toBe('not-connected');
  });

  it('refuses to rewrite an invalid settings file', () => {
    const file = claudeSettingsFile(paths);
    write(file, '{ not json');
    expect(() => connectClaude(paths, URL)).toThrow(ConnectError);
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('keeps the original value across a reconnect to a new URL', () => {
    const file = claudeSettingsFile(paths);
    write(
      file,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://orig' } }),
    );
    connectClaude(paths, URL);
    connectClaude(paths, 'http://127.0.0.1:4200');
    disconnectClaude(paths);
    expect(claudeBaseUrl(file)).toBe('https://orig');
  });
});

describe('connect claude: project header (Task 69)', () => {
  const settingsOf = (file: string) =>
    JSON.parse(readFileSync(file, 'utf8')) as {
      env?: Record<string, string>;
    };
  const projectFile = () => join(paths.cwd, '.claude', 'settings.json');

  it('names the project in x-aipp-project for project scope', () => {
    connectClaude(paths, URL, true);
    expect(settingsOf(projectFile()).env?.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'x-aipp-project: repo',
    );
  });

  it('keeps other custom headers and puts the project line back on disconnect', () => {
    write(
      projectFile(),
      JSON.stringify({
        env: { ANTHROPIC_CUSTOM_HEADERS: 'x-team: blue\nx-aipp-project: old' },
      }),
    );
    connectClaude(paths, URL, true);
    expect(settingsOf(projectFile()).env?.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'x-team: blue\nx-aipp-project: repo',
    );
    disconnectClaude(paths, true);
    expect(settingsOf(projectFile()).env?.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'x-team: blue\nx-aipp-project: old',
    );
  });

  it('drops the variable on disconnect when it holds only the project', () => {
    connectClaude(paths, URL, true);
    disconnectClaude(paths, true);
    expect(settingsOf(projectFile()).env).toBeUndefined();
  });

  it('adds the header to a project connected before Task 69', () => {
    write(projectFile(), JSON.stringify({ env: { ANTHROPIC_BASE_URL: URL } }));
    const result = connectClaude(paths, URL, true);
    expect(result.outcome).toBe('connected');
    expect(settingsOf(projectFile()).env?.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'x-aipp-project: repo',
    );
    expect(connectClaude(paths, URL, true).outcome).toBe('already');
  });

  it('writes no header for a folder name that is not a plain name', () => {
    paths = { ...paths, cwd: join(root, 'my repo') };
    const result = connectClaude(paths, URL, true);
    expect(result.note).toContain('not a plain project name');
    expect(
      settingsOf(join(paths.cwd, '.claude', 'settings.json')).env
        ?.ANTHROPIC_CUSTOM_HEADERS,
    ).toBeUndefined();
  });

  it('writes no project header for user scope', () => {
    connectClaude(paths, URL);
    expect(
      settingsOf(claudeSettingsFile(paths)).env?.ANTHROPIC_CUSTOM_HEADERS,
    ).toBeUndefined();
  });
});

describe('connect codex', () => {
  const config = [
    'model = "gpt-5.5"',
    'model_provider = "openai"',
    '',
    "[projects.'C:\\devel']",
    'trust_level = "trusted"',
    '',
  ].join('\n');

  it('selects the aipp provider and restores the config on disconnect', () => {
    const file = codexConfigFile(paths);
    write(file, config);
    expect(connectCodex(paths, URL).outcome).toBe('connected');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('model_provider = "aipp"');
    expect(text).toContain('[model_providers.aipp]');
    expect(text).toContain('wire_api = "responses"');
    // The selection stays a top-level key, before the first table.
    expect(text.indexOf('model_provider = "aipp"')).toBeLessThan(
      text.indexOf('[projects.'),
    );
    expect(codexBaseUrl(file)).toBe(`${URL}/v1`);
    expect(connectCodex(paths, URL).outcome).toBe('already');
    expect(disconnectCodex(paths).outcome).toBe('disconnected');
    expect(readFileSync(file, 'utf8')).toBe(config);
  });

  it('has Codex read its local key from a named variable (Task 135)', () => {
    const file = codexConfigFile(paths);
    write(file, config);
    const line = (name: string) =>
      `env_http_headers = { "x-aipp-key" = "${name}" }`;
    const first = connectCodex(paths, URL, 'AIPP_KEY');
    expect(first.outcome).toBe('connected');
    expect(first.note).toContain('AIPP_KEY');
    expect(readFileSync(file, 'utf8')).toContain(line('AIPP_KEY'));
    expect(connectCodex(paths, URL, 'AIPP_KEY').outcome).toBe('already');
    // Without a name the one that is there stays, also at a new address.
    expect(connectCodex(paths, URL).outcome).toBe('already');
    const moved = 'http://127.0.0.1:4200';
    expect(connectCodex(paths, moved).outcome).toBe('connected');
    expect(readFileSync(file, 'utf8')).toContain(line('AIPP_KEY'));
    // Another name replaces it.
    expect(connectCodex(paths, moved, 'OTHER').outcome).toBe('connected');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain(line('OTHER'));
    expect(text).not.toContain('AIPP_KEY');
    expect(disconnectCodex(paths).outcome).toBe('disconnected');
    expect(readFileSync(file, 'utf8')).toBe(config);
  });

  it('takes no local key with a ChatGPT login (Task 135)', () => {
    write(join(paths.home, '.codex', 'auth.json'), '{"auth_mode":"chatgpt"}');
    const file = codexConfigFile(paths);
    write(file, config);
    expect(() => connectCodex(paths, URL, 'AIPP_KEY')).toThrow(
      'take no local key',
    );
    expect(readFileSync(file, 'utf8')).toBe(config);
  });

  it('adds and then removes a model_provider line that was not there', () => {
    const file = codexConfigFile(paths);
    const plain = 'model = "gpt-5.5"\n';
    write(file, plain);
    connectCodex(paths, URL);
    expect(
      readFileSync(file, 'utf8').startsWith(
        'model = "gpt-5.5"\nmodel_provider = "aipp"',
      ),
    ).toBe(true);
    disconnectCodex(paths);
    expect(readFileSync(file, 'utf8')).toBe(plain);
  });

  it('restores the original after a reconnect to a new address (Task 143)', () => {
    const file = codexConfigFile(paths);
    const plain = 'model = "gpt-5.5"\n';
    write(file, plain);
    connectCodex(paths, URL);
    connectCodex(paths, 'http://127.0.0.1:4200');
    disconnectCodex(paths);
    expect(readFileSync(file, 'utf8')).toBe(plain);
  });

  it('undoes what the other login wrote before it connects (Task 143)', () => {
    const auth = join(paths.home, '.codex', 'auth.json');
    const file = codexConfigFile(paths);
    write(file, config);
    connectCodex(paths, URL);
    write(auth, '{"auth_mode":"chatgpt"}');
    connectCodex(paths, URL);
    expect(readFileSync(file, 'utf8')).not.toContain('"aipp"');
    write(auth, '{"auth_mode":"apikey"}');
    connectCodex(paths, URL);
    expect(readFileSync(file, 'utf8')).not.toContain('openai_base_url');
    disconnectCodex(paths);
    expect(readFileSync(file, 'utf8')).toBe(config);
  });

  it('keeps Windows line endings', () => {
    const file = codexConfigFile(paths);
    write(file, 'model = "gpt-5.5"\r\n');
    connectCodex(paths, URL);
    expect(readFileSync(file, 'utf8')).not.toMatch(/[^\r]\n/);
    disconnectCodex(paths);
    expect(readFileSync(file, 'utf8')).toBe('model = "gpt-5.5"\r\n');
  });

  it('points a ChatGPT-login Codex at the pass-through and back (Task 47)', () => {
    const auth = join(paths.home, '.codex', 'auth.json');
    write(auth, '{"auth_mode":"chatgpt"}');
    const file = codexConfigFile(paths);
    write(file, config);
    const result = connectCodex(paths, URL);
    expect(result.outcome).toBe('connected');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain(
      'openai_base_url = "http://127.0.0.1:4100/backend-api/codex"',
    );
    // The aipp provider is not selected in ChatGPT mode.
    expect(text).not.toContain('model_provider = "aipp"');
    expect(text).not.toContain('[model_providers.aipp]');
    // The base URL is a top-level key, before the first table.
    expect(text.indexOf('openai_base_url')).toBeLessThan(text.indexOf('['));
    expect(connectCodex(paths, URL).outcome).toBe('already');
    expect(disconnectCodex(paths).outcome).toBe('disconnected');
    expect(readFileSync(file, 'utf8')).toBe(config);
    // auth.json is never written.
    expect(readFileSync(auth, 'utf8')).toBe('{"auth_mode":"chatgpt"}');
  });

  it('restores an openai_base_url the user had before', () => {
    write(join(paths.home, '.codex', 'auth.json'), '{"auth_mode":"chatgpt"}');
    const file = codexConfigFile(paths);
    const mine = 'openai_base_url = "http://my-router/v1"\n' + config;
    write(file, mine);
    connectCodex(paths, URL);
    expect(readFileSync(file, 'utf8')).not.toContain('my-router');
    disconnectCodex(paths);
    expect(readFileSync(file, 'utf8')).toBe(mine);
  });

  it('leaves an openai_base_url the user changed afterwards alone', () => {
    write(join(paths.home, '.codex', 'auth.json'), '{"auth_mode":"chatgpt"}');
    const file = codexConfigFile(paths);
    write(file, config);
    connectCodex(paths, URL);
    const changed = readFileSync(file, 'utf8').replace(
      'http://127.0.0.1:4100/backend-api/codex',
      'http://elsewhere/v1',
    );
    write(file, changed);
    expect(disconnectCodex(paths).outcome).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe(changed);
    expect(disconnectCodex(paths).outcome).toBe('not-connected');
  });

  it('refuses to overwrite an aipp table it did not write', () => {
    write(
      codexConfigFile(paths),
      '[model_providers.aipp]\nbase_url = "http://elsewhere/v1"\n',
    );
    expect(() => connectCodex(paths, URL)).toThrow(/did not write/);
  });

  it('leaves a provider the user switched afterwards alone', () => {
    const file = codexConfigFile(paths);
    write(file, config);
    connectCodex(paths, URL);
    write(
      file,
      readFileSync(file, 'utf8').replace(
        'model_provider = "aipp"',
        'model_provider = "openai"',
      ),
    );
    expect(disconnectCodex(paths).outcome).toBe('changed');
    expect(readFileSync(file, 'utf8')).toContain('model_provider = "openai"');
  });
});

describe('Claude Code proxy mode (Task 82)', () => {
  const target = {
    proxyUrl: 'http://aipp:secret-token@127.0.0.1:4101',
    caFile: 'C:/aipp/proxy/ca.pem',
  };
  const read = (f: string) =>
    JSON.parse(readFileSync(f, 'utf8')) as { env?: Record<string, string> };

  it('restores the values that were there before', () => {
    const file = claudeSettingsFile(paths);
    mkdirSync(join(paths.home, '.claude'), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ env: { NO_PROXY: 'corp.local', KEEP: '1' } }),
    );
    expect(connectClaudeProxy(paths, target).outcome).toBe('connected');
    expect(read(file).env?.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(connectClaudeProxy(paths, target).outcome).toBe('already');
    expect(disconnectClaudeProxy(paths).outcome).toBe('disconnected');
    expect(read(file).env).toEqual({ NO_PROXY: 'corp.local', KEEP: '1' });
  });

  it('a reconnect with a new token still restores the pre-aipp state', () => {
    const file = claudeSettingsFile(paths);
    connectClaudeProxy(paths, target);
    // Token rotation: same keys, new value.
    connectClaudeProxy(paths, {
      ...target,
      proxyUrl: 'http://aipp:rotated-token@127.0.0.1:4101',
    });
    expect(read(file).env?.HTTPS_PROXY).toContain('rotated-token');
    expect(disconnectClaudeProxy(paths).outcome).toBe('disconnected');
    // Nothing was there before aipp, so nothing is left, not the old token.
    expect(read(file).env).toBeUndefined();
  });

  it('leaves a value the user changed since, and says so', () => {
    const file = claudeSettingsFile(paths);
    connectClaudeProxy(paths, target);
    const s = read(file);
    s.env = { ...s.env, HTTPS_PROXY: 'http://corp-proxy:8080' };
    writeFileSync(file, JSON.stringify(s));
    const r = disconnectClaudeProxy(paths);
    expect(r.outcome).toBe('changed');
    expect(r.note).toContain('HTTPS_PROXY');
    expect(read(file).env?.HTTPS_PROXY).toBe('http://corp-proxy:8080');
    expect(read(file).env?.NODE_EXTRA_CA_CERTS).toBeUndefined();
  });

  it('warns about an ANTHROPIC_BASE_URL it did not write', () => {
    const file = claudeSettingsFile(paths);
    mkdirSync(join(paths.home, '.claude'), { recursive: true });
    writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: URL } }));
    const r = connectClaudeProxy(paths, target);
    expect(r.note).toContain('Remote Control stays off');
  });

  it('base-URL mode: a reconnect to a new port does not restore aipp itself', () => {
    expect(connectClaude(paths, URL).outcome).toBe('connected');
    expect(connectClaude(paths, 'http://127.0.0.1:4200').outcome).toBe(
      'connected',
    );
    expect(disconnectClaude(paths).outcome).toBe('disconnected');
    expect(claudeBaseUrl(claudeSettingsFile(paths))).toBeUndefined();
  });

  it('hides the token in messages', () => {
    expect(redactProxyUrl(target.proxyUrl)).toBe(
      'http://aipp:***@127.0.0.1:4101',
    );
    expect(connectClaude(paths, URL).outcome).toBe('connected');
    expect(disconnectClaude(paths).outcome).toBe('disconnected');
  });
});
