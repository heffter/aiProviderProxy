/** The checks `aipp doctor` gained in Task 115. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCli } from '../../src/cli/cli.js';
import {
  doctorReport,
  versionAtLeast,
  type DoctorContext,
} from '../../src/cli/operator.js';
import { checkProviders } from '../../src/cli/provider-check.js';
import { defaultConfig } from '../../src/config/schema.js';
import { createAuthority } from '../../src/proxy/certs.js';
import { proxyFiles } from '../../src/proxy/state.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type {
  ProviderAdapter,
  Transport,
  TransportRequest,
} from '../../src/providers/types.js';

const NOW = new Date('2026-12-23T12:00:00Z');
const DAY = 86_400_000;
const HOSTS = ['api.anthropic.com'];

function ctx(over: Partial<DoctorContext> = {}): DoctorContext {
  return {
    version: '9.9.9',
    nodeVersion: 'v22.0.0',
    platform: 'linux/x64',
    env: {},
    providers: [{ id: 'openai', disabled: false }],
    keyEnv: { openai: 'OPENAI_API_KEY' },
    pricing: {
      knownModels: 3,
      fetchedAt: '2026-12-23T06:00:00Z',
      stale: false,
    },
    policyLoaded: false,
    now: NOW,
    ...over,
  };
}

const text = (over: Partial<DoctorContext> = {}, config = defaultConfig()) => {
  const r = doctorReport(config, ctx(over));
  return { out: r.lines.join('\n'), warnings: r.warnings };
};

describe('versionAtLeast', () => {
  it('compares major, minor and patch as numbers', () => {
    expect(versionAtLeast('v20.18.1', '20.18.1')).toBe(true);
    expect(versionAtLeast('v20.18.0', '20.18.1')).toBe(false);
    expect(versionAtLeast('v20.9.9', '20.18.1')).toBe(false);
    expect(versionAtLeast('v22.0.0', '20.18.1')).toBe(true);
    expect(versionAtLeast('v18.20.4', '20.18.1')).toBe(false);
    expect(versionAtLeast('v20.19.0', '20.18.1')).toBe(true);
    expect(versionAtLeast('v100.0.0', '20.18.1')).toBe(true);
  });
});

describe('doctorReport: Node version', () => {
  it('warns when Node is older than this version needs', () => {
    const base = text({ minNodeVersion: '20.18.1' });
    const old = text({ nodeVersion: 'v18.20.4', minNodeVersion: '20.18.1' });
    expect(old.out).toContain('WARN Node.js v18.20.4 is older than 20.18.1');
    expect(old.warnings).toBe(base.warnings + 1);
    expect(base.out).not.toContain('is older than');
  });
});

describe('doctorReport: configuration file', () => {
  it('names the file and says it is valid', () => {
    const { out } = text({
      configFile: { path: '/h/config.json', warnings: 0 },
    });
    expect(out).toContain('Configuration\n  /h/config.json: valid');
    expect(out).not.toContain('warning(s) (printed');
  });

  it('mentions loader warnings without changing the result', () => {
    const base = text();
    const r = text({ configFile: { path: '/h/config.json', warnings: 2 } });
    expect(r.out).toContain(
      '/h/config.json: valid, with 2 warning(s) (printed above this report)',
    );
    expect(r.warnings).toBe(base.warnings);
  });
});

describe('doctorReport: proxy certificate', () => {
  const certFor = (days: number) =>
    createAuthority(HOSTS, days + 1, new Date(NOW.getTime() - DAY)).certPem;

  it('says how long a healthy certificate is valid', () => {
    const base = text();
    const r = text({ proxyCert: { certPem: certFor(300) } });
    expect(r.out).toMatch(
      /Claude Code proxy\n {2}certificate valid for (299|300) more days/,
    );
    expect(r.warnings).toBe(base.warnings);
  });

  it('warns when the certificate is about to end', () => {
    const base = text();
    const r = text({ proxyCert: { certPem: certFor(5) } });
    expect(r.out).toMatch(
      /WARN proxy: certificate valid for [45] more days; run aipp proxy init --rotate/,
    );
    expect(r.warnings).toBe(base.warnings + 1);
  });

  it('warns when the certificate has ended', () => {
    const certPem = createAuthority(
      HOSTS,
      10,
      new Date(NOW.getTime() - 30 * DAY),
    ).certPem;
    const r = text({ proxyCert: { certPem } });
    expect(r.out).toContain('WARN proxy: certificate expired on');
  });

  it('warns when the file is not a certificate', () => {
    const r = text({ proxyCert: { certPem: 'not a certificate' } });
    expect(r.out).toContain(
      'WARN proxy: the authority certificate cannot be read',
    );
  });

  it('treats a missing certificate as normal before the first start', () => {
    const base = text();
    const r = text({ proxyCert: {} });
    expect(r.out).toContain('no authority certificate yet');
    expect(r.warnings).toBe(base.warnings);
  });

  it('says nothing when the proxy is off', () => {
    const config = defaultConfig();
    config.proxy.enabled = false;
    const r = text({ proxyCert: { certPem: certFor(1) } }, config);
    expect(r.out).not.toContain('Claude Code proxy');
  });
});

describe('doctorReport: prices', () => {
  it('shows the age of the snapshot', () => {
    expect(text().out).toContain('fetched 2026-12-23T06:00:00Z, 6 h ago');
    expect(
      text({
        pricing: {
          knownModels: 3,
          fetchedAt: '2026-12-13T12:00:00Z',
          stale: true,
        },
      }).out,
    ).toContain('fetched 2026-12-13T12:00:00Z, 10 days ago (expired)');
  });

  it('leaves the age out when the time is not given', () => {
    expect(text({ now: undefined }).out).toMatch(
      /fetched 2026-12-23T06:00:00Z\n/,
    );
  });

  it('warns about models that were used and have no price', () => {
    const base = text();
    const r = text({
      unpricedSeen: { models: ['acme/new-1', 'openai/gpt-x'], requests: 1500 },
    });
    expect(r.out).toContain(
      'WARN no price for 2 model(s) used in the last 1500 request(s): acme/new-1, openai/gpt-x',
    );
    expect(r.warnings).toBe(base.warnings + 1);
    expect(text({ unpricedSeen: { models: [], requests: 10 } }).warnings).toBe(
      base.warnings,
    );
  });
});

describe('doctorReport: Tokemetry outbox', () => {
  it('shows the counts and is quiet when all is delivered', () => {
    const base = text();
    const r = text({ outbox: { pending: 3, dead: 0 } });
    expect(r.out).toContain('Tokemetry\n  outbox: 3 waiting, 0 dead-lettered');
    expect(r.warnings).toBe(base.warnings);
    expect(base.out).not.toContain('Tokemetry\n');
  });

  it('warns about dead letters and says what to run', () => {
    const base = text();
    const r = text({ outbox: { pending: 0, dead: 7 } });
    expect(r.out).toContain(
      'WARN 7 usage event(s) could not be delivered to Tokemetry: see "aipp tokemetry dlq"',
    );
    expect(r.warnings).toBe(base.warnings + 1);
  });

  it('warns about a backlog over the configured limit, not at it', () => {
    const config = defaultConfig();
    config.server.readiness.outboxPendingWarn = 100;
    const base = text({}, config);
    expect(text({ outbox: { pending: 100, dead: 0 } }, config).warnings).toBe(
      base.warnings,
    );
    const over = text({ outbox: { pending: 101, dead: 0 } }, config);
    expect(over.out).toContain('WARN 101 usage event(s) wait for Tokemetry');
    expect(over.warnings).toBe(base.warnings + 1);
  });
});

describe('doctorReport: provider checks', () => {
  it('says that keys were not tried when the check was not asked for', () => {
    expect(text().out).toContain('aipp doctor --check-providers');
  });

  it('shows each outcome and warns only about failures', () => {
    const providers = [
      { id: 'anthropic', disabled: false },
      { id: 'openai', disabled: false },
      { id: 'zai', disabled: false },
      { id: 'xai', disabled: true },
    ];
    const base = text({ providers, providerChecks: [] });
    const r = text({
      providers,
      providerChecks: [
        { id: 'anthropic', status: 'skipped', detail: 'no key of its own' },
        { id: 'openai', status: 'ok', detail: 'answered' },
        { id: 'zai', status: 'failed', detail: 'no answer within 10 s' },
        { id: 'xai', status: 'skipped', detail: 'disabled' },
      ],
    });
    expect(r.out).toContain('    check: ok (answered)');
    expect(r.out).toContain('    check: not done: no key of its own');
    expect(r.out).toContain('WARN zai check failed: no answer within 10 s');
    expect(r.out).not.toContain('check: not done: disabled');
    expect(r.out).not.toContain('--check-providers');
    expect(r.warnings).toBe(base.warnings + 1);
  });
});

describe('checkProviders', () => {
  const adapter = (
    over: Partial<ProviderAdapter> & {
      healthCheck: ProviderAdapter['healthCheck'];
    },
  ) => over as unknown as ProviderAdapter;
  const transport: Transport = () => Promise.reject(new Error('not used'));
  const run = (
    adapters: Record<string, ProviderAdapter>,
    over: Partial<Parameters<typeof checkProviders>[0]> = {},
  ) =>
    checkProviders({
      providers: Object.keys(adapters).map((id) => ({ id, disabled: false })),
      adapter: (id) => adapters[id],
      keyEnv: { a: 'A_KEY', b: 'B_KEY', local: 'LOCAL_KEY' },
      env: { A_KEY: 'k', B_KEY: 'k' },
      transport,
      timeoutMs: 50,
      ...over,
    });

  it('reports an answer, a refusal and an error', async () => {
    const result = await run({
      a: adapter({ healthCheck: () => Promise.resolve(true) }),
      b: adapter({ healthCheck: () => Promise.resolve(false) }),
      nokey: adapter({
        healthCheck: () => Promise.reject(new Error('socket closed')),
      }),
    });
    expect(result).toEqual([
      { id: 'a', status: 'ok', detail: 'answered' },
      {
        id: 'b',
        status: 'failed',
        detail:
          'did not answer with success (a wrong key, a wrong address, or not reachable)',
      },
      { id: 'nokey', status: 'failed', detail: 'socket closed' },
    ]);
  });

  it('does not ask a provider the gateway has no key for', async () => {
    let asked = 0;
    const result = await run(
      {
        a: adapter({
          healthCheck: () => {
            asked += 1;
            return Promise.resolve(false);
          },
        }),
      },
      { env: {} },
    );
    expect(asked).toBe(0);
    expect(result[0].status).toBe('skipped');
    expect(result[0].detail).toContain('A_KEY unset');
  });

  it('asks a provider whose check is local even without a key', async () => {
    const result = await run({
      local: adapter({
        healthCheckIsLocal: true,
        healthCheck: () => Promise.resolve(true),
      }),
    });
    expect(result).toEqual([
      { id: 'local', status: 'ok', detail: 'credentials are configured' },
    ]);
    const missing = await run({
      local: adapter({
        healthCheckIsLocal: true,
        healthCheck: () => Promise.resolve(false),
      }),
    });
    expect(missing[0]).toMatchObject({
      status: 'failed',
      detail: 'no usable credentials on this machine',
    });
  });

  it('skips a disabled provider and fails an unresolved credential without asking', async () => {
    let asked = 0;
    const a = adapter({
      healthCheck: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    const result = await checkProviders({
      providers: [
        { id: 'a', disabled: true },
        { id: 'b', disabled: false },
      ],
      adapter: () => a,
      keyEnv: {},
      env: {},
      unresolved: new Set(['b']),
      transport,
      timeoutMs: 50,
    });
    expect(asked).toBe(0);
    expect(result).toEqual([
      { id: 'a', status: 'skipped', detail: 'disabled' },
      {
        id: 'b',
        status: 'failed',
        detail: 'its configured credential resolves to nothing',
      },
    ]);
  });

  it('gives up on a provider that does not answer in time', async () => {
    const result = await run({
      a: adapter({ healthCheck: () => new Promise<boolean>(() => undefined) }),
    });
    expect(result).toEqual([
      { id: 'a', status: 'failed', detail: 'no answer within 0.05 s' },
    ]);
  });

  it('never shows a secret from an error', async () => {
    const result = await run({
      a: adapter({
        healthCheck: () =>
          Promise.reject(
            new Error('bad key sk-ant-api03-abcdefghijklmnopqrstuvwxyz'),
          ),
      }),
    });
    expect(result[0].detail).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });
});

describe('aipp doctor, from the command line', () => {
  let dir: string;
  let savedHome: string | undefined;
  const saved: Record<string, string | undefined> = {};
  const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
      out,
      err,
    };
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-doctor-'));
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
    for (const k of [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'AIPP_CONFIG_PATH',
    ]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses options it does not know', async () => {
    const { io, err } = capture();
    expect(await runCli(['doctor', '--nope'], { io })).toBe(2);
    expect(err.join('\n')).toContain('usage: aipp doctor');
    expect(await runCli(['doctor', '--timeout', '0'], { io })).toBe(2);
  });

  it('reads the certificate, the outbox and the config status from the home directory', async () => {
    mkdirSync(dirname(proxyFiles(dir).caCert), { recursive: true });
    writeFileSync(proxyFiles(dir).caCert, createAuthority(HOSTS).certPem);
    const box = new TokemetryOutbox({ path: join(dir, 'tokemetry-outbox.db') });
    box.close();
    const { io, out } = capture();
    await runCli(['doctor'], { io });
    const all = out.join('\n');
    expect(all).toMatch(/config\.json: valid/);
    expect(all).toMatch(/certificate valid for \d+ more days/);
    expect(all).toContain('outbox: 0 waiting, 0 dead-lettered');
  });

  it('creates no outbox when there is none', async () => {
    const { io, out } = capture();
    await runCli(['doctor'], { io });
    expect(out.join('\n')).not.toContain('outbox:');
    expect(existsSync(join(dir, 'tokemetry-outbox.db'))).toBe(false);
  });

  it('sends nothing without --check-providers', async () => {
    process.env.OPENAI_API_KEY = 'sk-test-doctor';
    const sent: TransportRequest[] = [];
    const { io } = capture();
    await runCli(['doctor'], {
      io,
      providerTransport: (req) => {
        sent.push(req);
        return Promise.resolve({ status: 200, headers: {}, body: '{}' });
      },
    });
    expect(sent).toEqual([]);
  });

  it('asks only providers the gateway has a key for, with that key', async () => {
    process.env.OPENAI_API_KEY = 'sk-test-doctor';
    const sent: TransportRequest[] = [];
    const { io, out } = capture();
    await runCli(['doctor', '--check-providers'], {
      io,
      providerTransport: (req) => {
        sent.push(req);
        return Promise.resolve({ status: 200, headers: {}, body: '{}' });
      },
    });
    const hosts = sent.map((r) => new URL(r.url).host);
    expect(hosts).toContain('api.openai.com');
    // No key of the gateway's own for Anthropic: never asked, so the
    // subscription path is never probed.
    expect(hosts).not.toContain('api.anthropic.com');
    const openai = sent.find((r) => r.url.includes('api.openai.com'));
    expect(openai?.method).toBe('GET');
    expect(openai?.headers.authorization).toBe('Bearer sk-test-doctor');
    const all = out.join('\n');
    expect(all).toContain('check: ok (answered)');
    expect(all).not.toContain('sk-test-doctor');
  });

  it('reports a provider that refuses the key', async () => {
    process.env.OPENAI_API_KEY = 'sk-test-doctor';
    const { io, out } = capture();
    const code = await runCli(['doctor', '--check-providers'], {
      io,
      providerTransport: () =>
        Promise.resolve({ status: 401, headers: {}, body: '{}' }),
    });
    expect(code).toBe(1);
    expect(out.join('\n')).toContain('WARN openai check failed');
  });

  it('uses a key given as a credential reference', async () => {
    process.env.AIPP_TEST_DOCTOR_KEY = 'sk-from-reference';
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        providers: {
          openai: { credential: { type: 'env', name: 'AIPP_TEST_DOCTOR_KEY' } },
          zai: { credential: { type: 'env', name: 'AIPP_TEST_UNSET_VAR_2' } },
        },
      }),
    );
    try {
      const sent: TransportRequest[] = [];
      const { io, out } = capture();
      await runCli(['doctor', '--check-providers'], {
        io,
        providerTransport: (req) => {
          sent.push(req);
          return Promise.resolve({ status: 200, headers: {}, body: '{}' });
        },
      });
      const openai = sent.find((r) => r.url.includes('api.openai.com'));
      expect(openai?.headers.authorization).toBe('Bearer sk-from-reference');
      expect(out.join('\n')).toContain(
        'WARN zai check failed: its configured credential resolves to nothing',
      );
    } finally {
      delete process.env.AIPP_TEST_DOCTOR_KEY;
    }
  });
});
