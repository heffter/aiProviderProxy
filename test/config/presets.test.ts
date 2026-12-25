/** Named routing presets (Task 119). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PRESET_KEYS,
  PRESET_NAME,
  mergePreset,
} from '../../src/config/preset-merge.js';
import { applyRoutingPreset, presetSummary } from '../../src/config/presets.js';
import { configSchema, defaultConfig } from '../../src/config/schema.js';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { isHotSetting, planReload } from '../../src/config/reload.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { runCli } from '../../src/cli/cli.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

const parse = (routing: unknown) => configSchema.safeParse({ routing });
const messageOf = (routing: unknown) => {
  const result = parse(routing);
  return result.success
    ? undefined
    : `${result.error.issues[0].path.join('.')}: ${result.error.issues[0].message}`;
};

describe('mergePreset', () => {
  const routing = {
    mode: 'standard',
    retry: { maxRetries: 3, backoffMs: 100 },
    cascade: { models: ['a', 'b'], keep: true },
    dynamic: { mode: 'shadow' },
  };

  it('merges objects key by key and replaces everything else', () => {
    const merged = mergePreset(routing, {
      mode: 'cascade',
      retry: { maxRetries: 0 },
      cascade: { models: ['c'] },
    });
    expect(merged).toEqual({
      mode: 'cascade',
      retry: { maxRetries: 0, backoffMs: 100 },
      // A list is replaced, not appended to.
      cascade: { models: ['c'], keep: true },
      dynamic: { mode: 'shadow' },
    });
  });

  it('changes neither argument', () => {
    const before = structuredClone(routing);
    const preset = { cascade: { models: ['c'] } };
    const merged = mergePreset(routing, preset);
    (merged.cascade.models as string[]).push('d');
    expect(routing).toEqual(before);
    expect(preset).toEqual({ cascade: { models: ['c'] } });
  });

  it('sets only the routing settings a preset may set', () => {
    const merged = mergePreset(routing, {
      dynamic: { mode: 'live' },
      eligibility: { rules: [] },
      description: 'x',
    });
    expect(merged).toEqual(routing);
  });
});

describe('the preset settings a preset may set', () => {
  it('are all applied without a restart, as are the preset keys themselves', () => {
    for (const key of PRESET_KEYS) {
      expect(isHotSetting(`routing.${key}`), key).toBe(true);
    }
    expect(isHotSetting('routing.preset')).toBe(true);
    expect(isHotSetting('routing.presets')).toBe(true);
  });

  it('leave out the rules that protect data and money', () => {
    for (const key of [
      'dynamic',
      'eligibility',
      'contentUse',
      'dataRegion',
      'continuation',
      'requestOverrides',
      'session',
      'policy',
    ]) {
      expect(PRESET_KEYS as readonly string[], key).not.toContain(key);
    }
  });
});

describe('routing.presets in the configuration', () => {
  it('has none by default', () => {
    const routing = defaultConfig().routing;
    expect(routing.presets).toEqual({});
    expect(routing.preset).toBeUndefined();
  });

  it('accepts presets and an active one', () => {
    expect(
      parse({
        preset: 'cheap',
        presets: {
          cheap: {
            description: 'everything to the small model',
            mode: 'cascade',
            cascade: { models: ['claude-haiku-4-5'] },
          },
          careful: { retry: { maxRetries: 0 } },
        },
      }).success,
    ).toBe(true);
  });

  it('refuses an active preset that is not defined', () => {
    expect(messageOf({ preset: 'gone', presets: { here: {} } })).toBe(
      'routing.preset: no preset named "gone" in routing.presets',
    );
  });

  it('refuses a preset that sets what a preset may not set', () => {
    for (const key of ['dynamic', 'eligibility', 'contentUse', 'dataRegion']) {
      const result = parse({ presets: { p: { [key]: {} } } });
      expect(result.success, key).toBe(false);
    }
  });

  it('refuses a preset whose settings are not valid, also when it is not active', () => {
    expect(messageOf({ presets: { p: { mode: 'fastest' } } })).toContain(
      'routing.presets.p.mode',
    );
    const message = messageOf({
      presets: { p: { retry: { maxRetries: 'many' } } },
    });
    expect(message).toContain('routing.presets.p.retry.maxRetries');
    expect(message).toContain('with this preset applied');
  });

  it('refuses a name that is not a plain word', () => {
    expect(PRESET_NAME.test('night-shift_2')).toBe(true);
    expect(parse({ presets: { 'has space': {} } }).success).toBe(false);
    expect(parse({ presets: { '': {} } }).success).toBe(false);
    expect(parse({ presets: { ['x'.repeat(41)]: {} } }).success).toBe(false);
    expect(parse({ presets: { ['x'.repeat(40)]: {} } }).success).toBe(true);
  });
});

describe('applyRoutingPreset', () => {
  const withPresets = () => {
    const config = defaultConfig();
    config.routing.retry.maxRetries = 3;
    config.routing.presets = {
      single: { mode: 'passthrough', retry: { maxRetries: 0 } },
    };
    return config;
  };

  it('returns the configuration itself when no preset is in force', () => {
    const config = withPresets();
    expect(applyRoutingPreset(config)).toBe(config);
  });

  it('gives a copy with the preset applied, and leaves the original', () => {
    const config = withPresets();
    config.routing.preset = 'single';
    const effective = applyRoutingPreset(config);
    expect(effective.routing.mode).toBe('passthrough');
    expect(effective.routing.retry.maxRetries).toBe(0);
    expect(effective.routing.preset).toBe('single');
    expect(config.routing.mode).toBe('standard');
    expect(config.routing.retry.maxRetries).toBe(3);
    // The rest of the configuration is the same.
    expect(effective.budget).toBe(config.budget);
  });

  it('gives the same result when applied twice', () => {
    const config = withPresets();
    config.routing.preset = 'single';
    const once = applyRoutingPreset(config);
    expect(applyRoutingPreset(once).routing).toEqual(once.routing);
  });

  it('refuses a configuration built by hand with an unknown or broken preset', () => {
    const config = withPresets();
    config.routing.preset = 'gone';
    expect(() => applyRoutingPreset(config)).toThrow(
      'routing.preset names no preset: "gone"',
    );
    config.routing.presets.bad = { retry: { maxRetries: 'many' } };
    config.routing.preset = 'bad';
    expect(() => applyRoutingPreset(config)).toThrow(
      'routing preset "bad" is not valid',
    );
  });

  it('describes a preset in a line', () => {
    expect(presetSummary({ mode: 'cascade', cascade: {}, retry: {} })).toBe(
      'mode cascade; sets cascade, retry',
    );
    expect(presetSummary({ retry: {} })).toBe('sets retry');
    expect(presetSummary({ description: 'x' })).toBe('changes nothing');
  });
});

describe('presets on disk, in the gateway and in the CLI', () => {
  let home: string;
  let file: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aipp-presets-'));
    file = join(home, 'config.json');
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = home;
    process.env.AIPP_TEST_PRESET_KEY = 'sk-test';
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    delete process.env.AIPP_TEST_PRESET_KEY;
    rmSync(home, { recursive: true, force: true });
  });

  const written = (preset?: string) => ({
    providers: {
      anthropic: {
        credential: { type: 'env', name: 'AIPP_TEST_PRESET_KEY' },
      },
    },
    routing: {
      ...(preset ? { preset } : {}),
      presets: {
        small: {
          description: 'small model for everything',
          mode: 'cascade',
          cascade: { models: ['claude-haiku-4-5'] },
        },
        once: { retry: { maxRetries: 0 } },
      },
    },
  });
  const write = (preset?: string) =>
    writeFileSync(file, JSON.stringify(written(preset)));
  const cli = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, {
      io: { out: (l) => out.push(l), err: (l) => err.push(l) },
      configFile: file,
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const onDisk = () =>
    JSON.parse(readFileSync(file, 'utf8')) as {
      routing: {
        preset?: string;
        mode: string;
        cascade: { models?: string[] };
      };
    };

  it('saving a configuration does not write the preset into the base settings', () => {
    write('small');
    const { config } = loadConfig(file);
    expect(config.routing.mode).toBe('standard');
    saveConfig(config, file);
    expect(onDisk().routing.mode).toBe('standard');
    expect(onDisk().routing.preset).toBe('small');
    expect(onDisk().routing.cascade.models ?? []).toEqual([]);
  });

  function upstream() {
    const sent: TransportRequest[] = [];
    const transport: Transport = async (req) => {
      sent.push(req);
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'm',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 1 },
        }),
      };
    };
    const model = () =>
      (JSON.parse(sent.at(-1)?.body ?? '{}') as { model?: string }).model;
    return { transport, model };
  }
  const ask = {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };

  it('the gateway routes with the preset in force, and follows a switch', async () => {
    write('small');
    const { transport, model } = upstream();
    const runtime = createGatewayRuntime(loadConfig(file).config, {
      home,
      transport,
      startProxy: false,
      warn: () => undefined,
    });
    try {
      await runtime.gateway.handle(ask);
      expect(model()).toBe('claude-haiku-4-5');

      // Back to the settings as written.
      write();
      const cleared = runtime.reload(loadConfig(file).config);
      expect(cleared.pending).toEqual([]);
      expect(cleared.applied).toEqual(
        expect.arrayContaining([
          'routing.preset',
          'routing.mode',
          'routing.cascade',
        ]),
      );
      await runtime.gateway.handle(ask);
      expect(model()).toBe('claude-sonnet-4-5');

      // And to a preset again.
      write('small');
      runtime.reload(loadConfig(file).config);
      await runtime.gateway.handle(ask);
      expect(model()).toBe('claude-haiku-4-5');
    } finally {
      await runtime.stop();
    }
  });

  it('a switch re-routes a session that was pinned under the old settings', async () => {
    const pinning = (preset?: string) =>
      writeFileSync(
        file,
        JSON.stringify({
          providers: written().providers,
          routing: {
            mode: 'complexity',
            complexity: {
              simple: 'claude-sonnet-4-5',
              complex: 'claude-opus-4-6',
            },
            ...(preset ? { preset } : {}),
            presets: {
              small: { complexity: { simple: 'claude-haiku-4-5' } },
            },
          },
        }),
      );
    pinning();
    const { transport, model } = upstream();
    const runtime = createGatewayRuntime(loadConfig(file).config, {
      home,
      transport,
      startProxy: false,
      warn: () => undefined,
    });
    const inSession = {
      ...ask,
      headers: { ...ask.headers, 'x-claude-code-session-id': 'pinned-1' },
    };
    try {
      await runtime.gateway.handle(inSession);
      expect(model()).toBe('claude-sonnet-4-5');
      pinning('small');
      expect(runtime.reload(loadConfig(file).config).applied).toContain(
        'routing.complexity',
      );
      // The pin was taken under the old settings: it does not live on.
      await runtime.gateway.handle(inSession);
      expect(model()).toBe('claude-haiku-4-5');
    } finally {
      await runtime.stop();
    }
  });

  it('a switch between presets changes only what they set', () => {
    write('small');
    const small = applyRoutingPreset(loadConfig(file).config);
    write('once');
    const once = applyRoutingPreset(loadConfig(file).config);
    const plan = planReload(small, once);
    expect(plan.pending).toEqual([]);
    expect([...plan.applied].sort()).toEqual([
      'routing.cascade',
      'routing.mode',
      'routing.preset',
      'routing.retry',
    ]);
    expect(plan.effective.routing.mode).toBe('standard');
    expect(plan.effective.routing.retry.maxRetries).toBe(0);
  });

  it('aipp preset list shows the presets and the one in force', async () => {
    write('small');
    const { code, out } = await cli('preset', 'list');
    expect(code).toBe(0);
    expect(out.split('\n')).toEqual([
      '  once  sets retry',
      '* small  mode cascade; sets cascade  (small model for everything)',
      'In force: small.',
    ]);
    write();
    expect((await cli('preset', 'list')).out).toContain(
      'No preset in force: routing is as written.',
    );
    writeFileSync(file, '{}');
    expect((await cli('preset', 'list')).out).toBe(
      'No routing presets. Define them under routing.presets.',
    );
  });

  it('aipp preset use switches, and says how the gateway follows', async () => {
    write();
    const used = await cli('preset', 'use', 'small');
    expect(used.code).toBe(0);
    expect(used.out).toBe(
      'Preset small is now in force (mode cascade; sets cascade). ' +
        'A running gateway applies it within about 10 seconds.',
    );
    expect(onDisk().routing.preset).toBe('small');
    // Nothing else was touched.
    expect(onDisk().routing).toEqual({
      ...(written() as { routing: object }).routing,
      preset: 'small',
    });
    expect((await cli('preset', 'use', 'small')).out).toBe(
      'Preset small is already in force.',
    );

    const cleared = await cli('preset', 'clear');
    expect(cleared.out).toContain('Preset small is no longer in force');
    expect(onDisk().routing.preset).toBeUndefined();
    expect((await cli('preset', 'clear')).out).toBe('No preset was in force.');
  });

  it('aipp preset use says so when the gateway must be restarted', async () => {
    writeFileSync(
      file,
      JSON.stringify({
        ...written(),
        server: { configReload: { enabled: false } },
      }),
    );
    expect((await cli('preset', 'use', 'once')).out).toContain(
      'Restart the gateway to apply it (server.configReload is off).',
    );
  });

  it('aipp preset show prints what a preset sets', async () => {
    write();
    const { code, out } = await cli('preset', 'show', 'small');
    expect(code).toBe(0);
    expect(out.split('\n')).toEqual([
      'small: mode cascade; sets cascade',
      '  mode: cascade',
      '  cascade: {"models":["claude-haiku-4-5"]}',
    ]);
    // A preset without a mode keeps the written one.
    expect((await cli('preset', 'show', 'once')).out).toContain(
      '  mode: standard',
    );
  });

  it('aipp preset refuses an unknown name and a wrong call', async () => {
    write();
    const unknown = await cli('preset', 'use', 'gone');
    expect(unknown.code).toBe(1);
    expect(unknown.err).toBe(
      'error: no preset named "gone". Known: once, small.',
    );
    expect(onDisk().routing.preset).toBeUndefined();
    writeFileSync(file, '{}');
    expect((await cli('preset', 'show', 'x')).err).toContain(
      'None are defined under routing.presets.',
    );
    for (const args of [
      ['preset'],
      ['preset', 'use'],
      ['preset', 'show'],
      ['preset', 'apply', 'small'],
      ['preset', 'list', 'extra'],
      ['preset', 'use', 'small', 'extra'],
    ]) {
      const res = await cli(...args);
      expect(res.code, args.join(' ')).toBe(2);
      expect(res.err).toContain('usage: aipp preset');
    }
  });

  it('aipp policy explain names the preset and routes with it', async () => {
    write('small');
    const explained = await cli('policy', 'explain', 'claude-sonnet-4-5');
    expect(explained.code).toBe(0);
    expect(explained.out).toContain('routing preset: small');
    expect(explained.out).toContain('claude-haiku-4-5');
    write();
    const plain = await cli('policy', 'explain', 'claude-sonnet-4-5');
    expect(plain.out).not.toContain('routing preset');
    expect(plain.out).not.toContain('claude-haiku-4-5');
  });
});
