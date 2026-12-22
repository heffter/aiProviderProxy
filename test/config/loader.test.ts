/**
 * Unit tests for the single config loader (epic AIPP-2, subtask 2.3).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigError,
  configPath,
  isLoopbackHost,
  loadConfig,
  saveConfig,
} from '../../src/config/loader.js';
import { defaultConfig } from '../../src/config/schema.js';

const ENV_KEYS = [
  'AIPP_CONFIG_PATH',
  'AIPP_HOME',
  'AIPP_PORT',
  'AIPP_HOST',
  'AIPP_ROUTING_MODE',
];
const saved: Record<string, string | undefined> = {};

let dir: string;
let path: string;

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), 'aipp-config-'));
  path = join(dir, 'config.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k] as string;
  }
});

describe('path resolution', () => {
  it('honours AIPP_CONFIG_PATH then AIPP_HOME', () => {
    process.env.AIPP_CONFIG_PATH = '/explicit/config.json';
    expect(configPath()).toBe('/explicit/config.json');
    delete process.env.AIPP_CONFIG_PATH;
    process.env.AIPP_HOME = '/home/x';
    expect(configPath()).toBe(join('/home/x', 'config.json'));
  });
});

describe('Z.ai Coding Plan gate (AIPP-9, 9.5)', () => {
  it('rejects enabling providers.zai.codingPlan.enabled with a clear message', () => {
    writeFileSync(
      path,
      JSON.stringify({ providers: { zai: { codingPlan: { enabled: true } } } }),
      'utf8',
    );
    expect(() => loadConfig(path)).toThrow(ConfigError);
    expect(() => loadConfig(path)).toThrow(
      /Coding Plan support is not implemented/,
    );
  });

  it('loads normally when the flag is absent or false', () => {
    writeFileSync(
      path,
      JSON.stringify({ providers: { zai: { enabled: true } } }),
      'utf8',
    );
    const { config } = loadConfig(path);
    // The flag defaults to false and does not block startup.
    expect(
      (config.providers.zai as { codingPlan: { enabled: boolean } }).codingPlan
        .enabled,
    ).toBe(false);
  });
});

describe('ignored routing flags (Task 83)', () => {
  it('warns that routing.complexity.enabled and routing.cascade.enabled do nothing, naming the mode', () => {
    writeFileSync(
      path,
      JSON.stringify({
        routing: {
          mode: 'complexity',
          complexity: { enabled: false, complex: 'glm-5.2' },
          cascade: { enabled: true, models: ['glm-5.2'] },
        },
      }),
      'utf8',
    );
    const { config, warnings } = loadConfig(path);
    expect(warnings).toContain(
      'routing.complexity.enabled has no effect and can be removed; ' +
        'routing.mode selects the routing mode (now "complexity").',
    );
    expect(warnings).toContain(
      'routing.cascade.enabled has no effect and can be removed; ' +
        'routing.mode selects the routing mode (now "complexity").',
    );
    // The file still loads, and the settings that do work are kept.
    expect(config.routing.mode).toBe('complexity');
    expect((config.routing.complexity as { complex?: string }).complex).toBe(
      'glm-5.2',
    );
    expect((config.routing.cascade as { models?: string[] }).models).toEqual([
      'glm-5.2',
    ]);
  });

  it('names the mode an environment override put in effect', () => {
    process.env.AIPP_ROUTING_MODE = 'cascade';
    writeFileSync(
      path,
      JSON.stringify({ routing: { cascade: { enabled: true } } }),
      'utf8',
    );
    const { warnings } = loadConfig(path);
    expect(warnings).toEqual([
      'routing.cascade.enabled has no effect and can be removed; ' +
        'routing.mode selects the routing mode (now "cascade").',
    ]);
  });

  it('stays quiet without the flags, including after a save of the defaults', () => {
    writeFileSync(
      path,
      JSON.stringify({ routing: { mode: 'complexity', complexity: {} } }),
      'utf8',
    );
    expect(loadConfig(path).warnings).toEqual([]);
    saveConfig(defaultConfig(), path);
    expect(loadConfig(path).warnings).toEqual([]);
  });
});

describe('loadConfig', () => {
  it('returns defaults with no warnings when no file exists', () => {
    const { config, warnings } = loadConfig(path);
    expect(config).toEqual(defaultConfig());
    expect(warnings).toEqual([]);
  });

  it('refuses a file that is not valid JSON, and says where (Task 95)', () => {
    // A trailing comma on line 3: the usual hand-edit slip.
    writeFileSync(
      path,
      '{\n  "budget": { "enabled": true },\n  "server": { "port": 4200, },\n}',
      'utf8',
    );
    expect(() => loadConfig(path)).toThrow(ConfigError);
    expect(() => loadConfig(path)).toThrow(
      /not valid JSON \(line 3, column \d+\)/,
    );
  });

  it('never quotes the file in a JSON error: it may hold a token', () => {
    writeFileSync(
      path,
      '{ "server": { "accessToken": "sk-secret-value-123" oops } }',
      'utf8',
    );
    let message = '';
    try {
      loadConfig(path);
    } catch (err) {
      message = String(err);
    }
    expect(message).toContain('not valid JSON');
    expect(message).not.toContain('sk-secret-value-123');
    expect(message).not.toContain('oops');
  });

  it('warns about and preserves unknown top-level keys', () => {
    writeFileSync(
      path,
      JSON.stringify({ experimental: { flag: true } }),
      'utf8',
    );
    const { config, warnings } = loadConfig(path);
    expect(warnings.some((w) => w.includes('experimental'))).toBe(true);
    expect((config as Record<string, unknown>).experimental).toEqual({
      flag: true,
    });
  });

  it('throws an actionable error on a schema-invalid config', () => {
    writeFileSync(path, JSON.stringify({ server: { port: 99999 } }), 'utf8');
    expect(() => loadConfig(path)).toThrow(ConfigError);
  });

  it('applies non-secret env overrides and warns on invalid ones', () => {
    process.env.AIPP_PORT = '8080';
    process.env.AIPP_ROUTING_MODE = 'cascade';
    expect(loadConfig(path).config.server.port).toBe(8080);
    expect(loadConfig(path).config.routing.mode).toBe('cascade');

    process.env.AIPP_PORT = 'notaport';
    const { config, warnings } = loadConfig(path);
    expect(config.server.port).toBe(4100);
    expect(warnings.some((w) => w.includes('AIPP_PORT'))).toBe(true);
  });
});

describe('FR-AUTH-012 host/token invariant', () => {
  it('recognises loopback hosts', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
  });

  it('refuses a non-loopback host without an access token', () => {
    writeFileSync(
      path,
      JSON.stringify({ server: { host: '0.0.0.0' } }),
      'utf8',
    );
    expect(() => loadConfig(path)).toThrow(
      /non-loopback|not loopback|FR-AUTH-012/,
    );
  });

  it('allows a non-loopback host with an access token', () => {
    writeFileSync(
      path,
      JSON.stringify({ server: { host: '0.0.0.0', accessToken: 't0ken' } }),
      'utf8',
    );
    expect(loadConfig(path).config.server.host).toBe('0.0.0.0');
  });

  it('warns when content logging is on beyond loopback (D-015, Task 26.1)', () => {
    process.env.AIPP_TEST_CL_TOKEN = 'tok';
    try {
      writeFileSync(
        path,
        JSON.stringify({
          server: {
            host: '0.0.0.0',
            accessToken: { type: 'env', name: 'AIPP_TEST_CL_TOKEN' },
          },
        }),
        'utf8',
      );
      expect(loadConfig(path).warnings.join('\n')).toMatch(
        /content logging is on and server\.host "0\.0\.0\.0" is not loopback/,
      );
    } finally {
      delete process.env.AIPP_TEST_CL_TOKEN;
    }
  });

  it('does not warn about content logging on loopback or when it is off', () => {
    process.env.AIPP_TEST_CL_TOKEN = 'tok';
    try {
      writeFileSync(path, JSON.stringify({}), 'utf8');
      expect(loadConfig(path).warnings.join('\n')).not.toMatch(
        /content logging/,
      );
      writeFileSync(
        path,
        JSON.stringify({
          server: {
            host: '0.0.0.0',
            accessToken: { type: 'env', name: 'AIPP_TEST_CL_TOKEN' },
          },
          contentLog: { enabled: false },
        }),
        'utf8',
      );
      expect(loadConfig(path).warnings.join('\n')).not.toMatch(
        /content logging/,
      );
    } finally {
      delete process.env.AIPP_TEST_CL_TOKEN;
    }
  });

  it('warns that an inline access token is deprecated (Task 26)', () => {
    writeFileSync(
      path,
      JSON.stringify({ server: { host: '0.0.0.0', accessToken: 't0ken' } }),
      'utf8',
    );
    expect(loadConfig(path).warnings.join('\n')).toMatch(
      /accessToken is set inline; this is deprecated/,
    );
  });

  it('accepts an env credential reference for the access token', () => {
    const name = 'AIPP_TEST_LOADER_TOKEN';
    process.env[name] = 'from-env';
    try {
      writeFileSync(
        path,
        JSON.stringify({
          server: { host: '0.0.0.0', accessToken: { type: 'env', name } },
        }),
        'utf8',
      );
      const { config, warnings } = loadConfig(path);
      expect(config.server.accessToken).toEqual({ type: 'env', name });
      expect(warnings.join('\n')).not.toMatch(/deprecated/);
    } finally {
      delete process.env[name];
    }
  });

  it('refuses a non-loopback host whose token reference resolves to nothing', () => {
    writeFileSync(
      path,
      JSON.stringify({
        server: {
          host: '0.0.0.0',
          accessToken: { type: 'env', name: 'AIPP_TEST_UNSET_TOKEN_VAR' },
        },
      }),
      'utf8',
    );
    expect(() => loadConfig(path)).toThrow(/resolves to an empty value/);
  });

  it('reports an unreadable token file as a config error', () => {
    writeFileSync(
      path,
      JSON.stringify({
        server: {
          host: '127.0.0.1',
          accessToken: { type: 'file', path: join(dir, 'missing-token') },
        },
      }),
      'utf8',
    );
    expect(() => loadConfig(path)).toThrow(ConfigError);
  });
});

describe('saveConfig atomic write with backup', () => {
  it('round-trips and backs up the prior file on rewrite', () => {
    const first = defaultConfig();
    saveConfig(first, path);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}.tmp`)).toBe(false); // temp cleaned up (rename)
    expect(loadConfig(path).config).toEqual(first);

    const second = { ...first, server: { ...first.server, port: 5000 } };
    saveConfig(second, path);
    expect(existsSync(`${path}.bak`)).toBe(true); // previous version backed up
    expect(JSON.parse(readFileSync(`${path}.bak`, 'utf8')).server.port).toBe(
      4100,
    );
    expect(loadConfig(path).config.server.port).toBe(5000);
  });

  it('refuses to write an invalid config', () => {
    const bad = {
      ...defaultConfig(),
      server: { port: -1, host: '127.0.0.1', accessToken: null },
    };
    expect(() => saveConfig(bad as never, path)).toThrow(ConfigError);
    expect(existsSync(path)).toBe(false);
  });
});
