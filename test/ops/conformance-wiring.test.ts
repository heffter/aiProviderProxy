/**
 * Live conformance probe (Task 124), as wired: the configuration, the
 * alert, the runtime with its routes, `aipp conformance`, `aipp doctor`
 * and the dashboard. The provider is a fake transport; nothing leaves the
 * process.
 */

import { createLocalKey } from '../../src/clients/local-keys.js';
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

import { defaultConfig, type Config } from '../../src/config/index.js';
import { configSchema } from '../../src/config/schema.js';
import {
  CONFORMANCE_CLIENT_LABEL,
  CONFORMANCE_FILE,
  PROBE_BAD_TEMPERATURE,
  appendRun,
  readConformance,
  statusFromFile,
  type ConformanceRun,
} from '../../src/ops/conformance/index.js';
import { AlertManager } from '../../src/ops/alerts/manager.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { dashboardHtml } from '../../src/ops/dashboard/index.js';
import { doctorReport } from '../../src/cli/operator.js';
import { runCli } from '../../src/cli/cli.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import {
  DELTA,
  HOUR,
  STOP,
  T0,
  check,
  completion,
  refusal,
  runOf,
  sse,
  toolAnswer,
} from './conformance-fakes.js';

let home: string;
let savedHome: string | undefined;
const KEY_ENV = 'AIPP_TEST_CONFORMANCE_KEY';
let providerKey: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-conformance-'));
  savedHome = process.env.AIPP_HOME;
  process.env.AIPP_HOME = home;
  providerKey = `test-${Math.random().toString(36).slice(2)}`;
  process.env[KEY_ENV] = providerKey;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.AIPP_HOME;
  else process.env.AIPP_HOME = savedHome;
  delete process.env[KEY_ENV];
  rmSync(home, { recursive: true, force: true });
});

describe('the configuration', () => {
  it('is off, with no target, by default', () => {
    expect(defaultConfig().conformance).toEqual({
      enabled: false,
      intervalHours: 168,
      targets: [],
      maxUsdPerRun: 0.05,
      maxTokens: 512,
      timeoutSeconds: 60,
    });
  });

  it('refuses what cannot be meant', () => {
    const parse = (conformance: unknown) =>
      configSchema.safeParse({ conformance }).success;
    expect(
      parse({ enabled: true, targets: [{ model: 'm', project: 'p' }] }),
    ).toBe(true);
    const bad: Array<[string, unknown]> = [
      ['empty model', { targets: [{ model: '' }] }],
      ['no model', { targets: [{}] }],
      ['unknown target key', { targets: [{ model: 'm', surface: 'chat' }] }],
      ['empty project', { targets: [{ model: 'm', project: '' }] }],
      ['zero interval', { intervalHours: 0 }],
      ['zero cap', { maxUsdPerRun: 0 }],
      ['zero tokens', { maxTokens: 0 }],
      ['fractional tokens', { maxTokens: 1.5 }],
      ['zero timeout', { timeoutSeconds: 0 }],
      ['unknown key', { schedule: 'weekly' }],
    ];
    for (const [label, value] of bad) {
      expect(parse(value), label).toBe(false);
    }
  });
});

describe('the alert', () => {
  it('is raised once per model and check within the cooldown', () => {
    let clock = T0;
    const alerts = new AlertManager(
      { ...defaultConfig().alerts, enabled: true, cooldownMs: 60_000 },
      { dir: home, now: () => clock },
    );
    try {
      const change = {
        model: 'm1',
        check: 'tool_call',
        kind: 'regressed',
        detail: 'no tool call',
      };
      expect(alerts.fireConformance(change)).toMatchObject({
        type: 'conformance',
        severity: 'warning',
        message: 'Conformance: m1 fails the tool_call check (no tool call)',
        data: change,
      });
      expect(alerts.fireConformance(change)).toBeNull();
      expect(
        alerts.fireConformance({ ...change, check: 'usage' }),
      ).not.toBeNull();
      expect(alerts.fireConformance({ ...change, model: 'm2' })).not.toBeNull();
      clock += 60_000;
      expect(alerts.fireConformance(change)).not.toBeNull();
      expect(alerts.getCounts().conformance).toBe(4);
      alerts.updateConfig({ ...alerts.getConfig(), enabled: false });
      clock += 60_000;
      expect(alerts.fireConformance(change)).toBeNull();
    } finally {
      alerts.close();
    }
  });
});

const PRICES = {
  schemaVersion: 1,
  source: 'tokemetry',
  fetchedAt: '2026-12-23T00:00:00Z',
  expiresAt: '2099-01-01T00:00:00Z',
  activeOn: '2026-12-23',
  models: { 'openai/gpt-5-mini': { input: 1e-6, output: 2e-6 } },
};

type Answer = { status: number; body: string } | undefined;

/** A runtime whose OpenAI provider is a fake that answers the probe. */
function runtimeWith(
  setup: (config: Config) => void = () => undefined,
  answer: (body: Record<string, unknown>) => Answer = () => undefined,
  desktopNotify?: (notification: unknown) => void,
) {
  writeFileSync(join(home, 'pricing-snapshot.json'), JSON.stringify(PRICES));
  const config = defaultConfig();
  config.server.port = 0;
  config.proxy.enabled = false;
  (config.providers as Record<string, unknown>).openai = {
    ...(config.providers as Record<string, object>).openai,
    credential: { type: 'env', name: KEY_ENV },
  };
  config.conformance.targets = [{ model: 'gpt-5-mini' }];
  setup(config);
  const upstream: TransportRequest[] = [];
  const transport: Transport = (request) => {
    upstream.push(request);
    const body = JSON.parse(request.body ?? '{}') as Record<string, unknown> & {
      temperature?: number;
      stream?: boolean;
      tools?: unknown;
    };
    const json = (status: number, text: string) =>
      Promise.resolve({
        status,
        headers: { 'content-type': 'application/json' },
        body: text,
      });
    const special = answer(body);
    if (special) return json(special.status, special.body);
    if (body.temperature === PROBE_BAD_TEMPERATURE) {
      return json(400, refusal());
    }
    if (body.tools) return json(200, toolAnswer());
    if (body.stream) {
      return Promise.resolve({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: '',
        stream: (async function* () {
          yield sse(DELTA);
          yield sse(
            STOP,
            {
              choices: [],
              usage: { prompt_tokens: 12, completion_tokens: 1 },
            },
            '[DONE]',
          );
        })(),
      });
    }
    return json(200, completion());
  };
  const warnings: string[] = [];
  const runtime = createGatewayRuntime(config, {
    home,
    transport,
    flushIntervalMs: 3_600_000,
    ...(desktopNotify ? { desktopNotify } : {}),
    warn: (m) => warnings.push(m),
  });
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await runtime.gateway.handle({
      method: 'POST',
      url: '/api/conformance/run',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return {
      status: res.status,
      body: JSON.parse(res.body) as Record<string, unknown>,
    };
  };
  const get = async (url: string) => {
    const res = await runtime.gateway.handle({
      method: 'GET',
      url,
      headers: {},
      body: '',
    });
    return {
      status: res.status,
      body: JSON.parse(res.body) as Record<string, unknown>,
    };
  };
  const about = () => warnings.filter((w) => w.startsWith('conformance:'));
  return { runtime, upstream, about, post, get };
}

describe('through the gateway', () => {
  it('without approval nothing is sent: the answer is the plan', async () => {
    const { runtime, upstream, post, get } = runtimeWith();
    try {
      for (const body of [{}, '', 'null']) {
        const res = await post(body);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ ran: false, reason: 'not approved' });
        const plan = res.body.plan as {
          estimateUsd: number;
          targets: Array<{ model: string; estimateUsd: number }>;
        };
        expect(plan.targets).toHaveLength(1);
        expect(plan.targets[0].model).toBe('gpt-5-mini');
        // Four requests of at most 512 tokens out at $2 per million, plus
        // a few tokens in: a fraction of a cent.
        expect(plan.estimateUsd).toBeGreaterThan(4 * 512 * 2e-6 * 0.99);
        expect(plan.estimateUsd).toBeLessThan(0.005);
        expect(plan.targets[0].estimateUsd).toBe(plan.estimateUsd);
      }
      const bad: Array<[string, unknown]> = [
        ['zero', { approveUsd: 0 }],
        ['negative', { approveUsd: -1 }],
        ['text', { approveUsd: '1' }],
        ['null', { approveUsd: null }],
        ['torn body', '{ torn'],
      ];
      for (const [label, body] of bad) {
        expect((await post(body)).status, label).toBe(400);
      }
      // Approved, but for less than the estimate.
      const low = await post({ approveUsd: 0.000001 });
      expect(low.status).toBe(409);
      expect(low.body).toMatchObject({ ran: false });
      expect(String(low.body.reason)).toContain('is more than the approved');
      expect(upstream).toEqual([]);
      expect(existsSync(join(home, CONFORMANCE_FILE))).toBe(false);
      expect((await get('/api/conformance')).body).toEqual({
        enabled: false,
        intervalHours: 168,
        maxUsdPerRun: 0.05,
        targets: ['gpt-5-mini'],
        running: false,
        changes: [],
      });
    } finally {
      await runtime.stop();
    }
  });

  it('an approved run probes with the configured key and is recorded like any request', async () => {
    const { runtime, upstream, post, get, about } = runtimeWith();
    try {
      const res = await post({ approveUsd: 0.01 });
      expect(res.status).toBe(200);
      const run = res.body.run as ConformanceRun;
      expect(res.body.ran).toBe(true);
      expect(run.trigger).toBe('manual');
      expect(run.targets[0].checks.map((c) => [c.check, c.ok])).toEqual([
        ['completion', true],
        ['usage', true],
        ['streaming', true],
        ['tool_call', true],
        ['error_shape', true],
      ]);
      expect(res.body.changes).toEqual([]);
      expect(about()).toEqual([]);
      expect(upstream).toHaveLength(4);
      for (const request of upstream) {
        expect(request.url).toContain('/chat/completions');
        expect(request.headers.authorization).toBe(`Bearer ${providerKey}`);
        // OpenAI refuses max_tokens (seen live, 2026-12-23).
        const sent = JSON.parse(request.body ?? '{}') as object;
        expect(sent).toHaveProperty('max_completion_tokens', 512);
        expect(sent).not.toHaveProperty('max_tokens');
        // Nothing of the gateway's own travels upstream.
        expect(
          Object.keys(request.headers).filter((h) =>
            h.toLowerCase().startsWith('x-aipp'),
          ),
        ).toEqual([]);
        expect(
          (JSON.parse(request.body ?? '{}') as { model: string }).model,
        ).toBe('gpt-5-mini');
      }
      await runtime.sinks.drain();
      const history = readFileSync(join(home, 'history.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(
          (l) =>
            JSON.parse(l) as {
              clientKey?: string;
              credentialClass?: string;
              provider: string;
              costEstimateUsd?: number;
            },
        );
      expect(history).toHaveLength(4);
      // 12 tokens in and 1 out at the snapshot's price.
      expect(history[0].costEstimateUsd).toBeCloseTo(14e-6, 9);
      for (const entry of history) {
        expect(entry.clientKey).toBe(CONFORMANCE_CLIENT_LABEL);
        expect(entry.credentialClass).toBe('configured');
        expect(entry.provider).toBe('openai');
      }
      const status = (await get('/api/conformance')).body as unknown as {
        lastRun: ConformanceRun;
        nextDueAt?: string;
      };
      expect(status.lastRun.startedAt).toBe(run.startedAt);
      // The schedule is off: a run on request does not start one.
      expect(status.nextDueAt).toBeUndefined();
      expect(readConformance(join(home, CONFORMANCE_FILE))).toEqual([run]);
    } finally {
      await runtime.stop();
    }
  });

  it('a failing check is a warning and an alert; the same result again is neither', async () => {
    const { runtime, about, post } = runtimeWith(
      (config) => {
        config.alerts.enabled = true;
      },
      (body) => (body.tools ? { status: 200, body: completion() } : undefined),
    );
    try {
      const first = await post({ approveUsd: 0.01 });
      expect(first.body.changes).toEqual([
        {
          model: 'gpt-5-mini',
          check: 'tool_call',
          kind: 'failing',
          detail: 'the answer has no tool call',
        },
      ]);
      expect(about()).toEqual([
        'conformance: gpt-5-mini fails the tool_call check: the answer has no tool call',
      ]);
      const second = await post({ approveUsd: 0.01 });
      expect(second.body.changes).toEqual([]);
      expect(about()).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
    const alerts = new AlertManager(
      { ...defaultConfig().alerts, enabled: true },
      { dir: home },
    );
    try {
      const recent = alerts
        .getRecent(10)
        .filter((a) => a.type === 'conformance');
      expect(recent).toHaveLength(1);
      expect(recent[0].message).toBe(
        'Conformance: gpt-5-mini fails the tool_call check (the answer has no tool call)',
      );
    } finally {
      alerts.close();
    }
  });

  it('shows an alert on the desktop when asked to, each one once', async () => {
    for (const enabled of [true, false]) {
      const shown: unknown[] = [];
      const { runtime, post } = runtimeWith(
        (config) => {
          config.alerts.enabled = true;
          config.alerts.desktopNotifications.enabled = enabled;
        },
        (body) =>
          body.tools ? { status: 200, body: completion() } : undefined,
        (n) => shown.push(n),
      );
      try {
        await post({ approveUsd: 0.01 });
        await post({ approveUsd: 0.01 });
      } finally {
        await runtime.stop();
        rmSync(join(home, CONFORMANCE_FILE), { force: true });
      }
      expect(shown).toEqual(
        enabled
          ? [
              {
                title: 'aipp: warning',
                body: 'Conformance: gpt-5-mini fails the tool_call check (the answer has no tool call)',
              },
            ]
          : [],
      );
    }
  });

  it('a recovery is neither a warning nor an alert', async () => {
    let broken = true;
    const { runtime, about, post } = runtimeWith(
      (config) => {
        config.alerts.enabled = true;
      },
      (body) =>
        broken && body.tools
          ? { status: 500, body: refusal('down') }
          : undefined,
    );
    try {
      await post({ approveUsd: 0.01 });
      expect(about()).toHaveLength(1);
      broken = false;
      const second = await post({ approveUsd: 0.01 });
      expect(second.body.changes).toEqual([
        {
          model: 'gpt-5-mini',
          check: 'tool_call',
          kind: 'recovered',
          detail: 'called the tool with JSON arguments',
        },
      ]);
      expect(about()).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
    const alerts = new AlertManager(
      { ...defaultConfig().alerts, enabled: true },
      { dir: home },
    );
    try {
      expect(
        alerts.getRecent(10).filter((a) => a.type === 'conformance'),
      ).toHaveLength(1);
    } finally {
      alerts.close();
    }
  });

  it('asks for a local key where keys are required, and for the access token off loopback', async () => {
    const token = `token-${Math.random().toString(36).slice(2)}`;
    const { runtime, upstream, post } = runtimeWith((config) => {
      config.server.localKeys.mode = 'required';
      config.server.host = '0.0.0.0';
      config.server.accessToken = token;
    });
    try {
      expect((await post({ approveUsd: 0.01 })).status).toBe(401);
      expect(
        (await post({ approveUsd: 0.01 }, { 'x-aipp-token': 'wrong' })).status,
      ).toBe(401);
      // Not even the plan without the token.
      expect((await post({})).status).toBe(401);
      expect(upstream).toEqual([]);
      // Task 142: it spends API money, so the key counts here too.
      expect(
        (await post({ approveUsd: 0.01 }, { 'x-aipp-token': token })).status,
      ).toBe(401);
      expect(upstream).toEqual([]);
      const { key } = createLocalKey(home, 'probe');
      const res = await post(
        { approveUsd: 0.01 },
        { 'x-aipp-token': token, 'x-aipp-key': key },
      );
      expect(res.status).toBe(200);
      expect(
        (res.body.run as ConformanceRun).targets[0].checks.map((c) => c.ok),
      ).toEqual([true, true, true, true, true]);
      // The gateway token went no further than the gateway.
      expect(
        upstream.some((r) =>
          Object.values(r.headers).some((v) => v.includes(token)),
        ),
      ).toBe(false);
    } finally {
      await runtime.stop();
    }
  });

  it('a model without a price, or unknown, is not probed', async () => {
    const { runtime, upstream, post } = runtimeWith((config) => {
      config.conformance.targets = [
        { model: 'gpt-5-mini' },
        { model: 'gpt-6.2-sol' },
      ];
    });
    try {
      const res = await post({ approveUsd: 0.01 });
      expect(res.status).toBe(200);
      const run = res.body.run as ConformanceRun;
      expect(run.targets.map((t) => [t.model, t.checks.length])).toEqual([
        ['gpt-5-mini', 5],
        ['gpt-6.2-sol', 0],
      ]);
      expect(run.targets[1].skipped).toContain('no price');
      expect(upstream).toHaveLength(4);
    } finally {
      await runtime.stop();
    }
  });

  it('the project of a target stays with the gateway', async () => {
    const { runtime, upstream, post } = runtimeWith((config) => {
      config.conformance.targets = [{ model: 'gpt-5-mini', project: 'probe' }];
    });
    try {
      const res = await post({ approveUsd: 0.01 });
      expect(res.body.ran).toBe(true);
      expect(upstream).toHaveLength(4);
      expect(
        upstream.some((r) =>
          Object.keys(r.headers).some((h) => h.toLowerCase().includes('aipp')),
        ),
      ).toBe(false);
    } finally {
      await runtime.stop();
    }
  });

  it('without a target there is no probe: the route says so and the status is empty', async () => {
    const { runtime, post, get } = runtimeWith((config) => {
      config.conformance.targets = [];
      config.conformance.enabled = true;
    });
    try {
      const res = await post({ approveUsd: 1 });
      expect(res.status).toBe(501);
      expect(res.body).toEqual({
        error: 'this gateway has no conformance probe',
      });
      expect((await get('/api/conformance')).body).toEqual({
        enabled: true,
        intervalHours: 168,
        maxUsdPerRun: 0.05,
        targets: [],
        running: false,
        changes: [],
      });
    } finally {
      await runtime.stop();
    }
  });

  it('the schedule starts with a serving gateway and stops with it', async () => {
    const timers: number[] = [];
    const cleared: unknown[] = [];
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const handles = new Map<unknown, number>();
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = realSet(...args);
      handles.set(handle, Number(args[1]));
      timers.push(Number(args[1]));
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle: unknown) => {
      cleared.push(handles.get(handle));
      realClear(handle as never);
    }) as typeof clearInterval;
    const TICK = 15 * 60_000;
    try {
      const on = runtimeWith((config) => {
        config.conformance.enabled = true;
      });
      // Composed but not serving: no schedule yet.
      expect(timers).not.toContain(TICK);
      await on.runtime.listen();
      expect(timers.filter((ms) => ms === TICK)).toHaveLength(1);
      await on.runtime.stop();
      expect(cleared).toContain(TICK);
      expect(on.upstream).toEqual([]);

      timers.length = 0;
      const off = runtimeWith();
      await off.runtime.listen();
      expect(timers).not.toContain(TICK);
      await off.runtime.stop();
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    }
  });
});

describe('aipp conformance', () => {
  type Reply = { status: number; body: unknown };
  function cli(conformance: Record<string, unknown>) {
    const file = join(home, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({ server: { port: 4180 }, conformance }),
    );
    const out: string[] = [];
    const err: string[] = [];
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const run = (args: string[], reply?: Reply) =>
      runCli(['conformance', ...args], {
        io: { out: (l) => out.push(l), err: (l) => err.push(l) },
        configFile: file,
        now: () => new Date(T0 + 2 * HOUR),
        fetchImpl: ((url: string, init: RequestInit) => {
          calls.push({ url, init });
          if (!reply) {
            return Promise.reject(new Error('connection refused'));
          }
          return Promise.resolve(
            new Response(
              typeof reply.body === 'string'
                ? reply.body
                : JSON.stringify(reply.body),
              { status: reply.status },
            ),
          );
        }) as typeof fetch,
      });
    return { run, out, err, calls };
  }
  const plan = {
    estimateUsd: 0.0006,
    targets: [
      { model: 'a', estimateUsd: 0.0006 },
      { model: 'b', skipped: 'no price' },
    ],
  };

  it('status reads the file and fails when a check does', async () => {
    const c = cli({ targets: [{ model: 'a' }] });
    expect(await c.run(['status'])).toBe(0);
    expect(c.out).toEqual([
      'Conformance probe',
      '  targets: a',
      '  schedule: off (conformance.enabled is false)',
      '  last run: never',
    ]);
    appendRun(
      join(home, CONFORMANCE_FILE),
      runOf(T0, [
        {
          model: 'a',
          checks: [check('completion', true), check('usage', false, 'none')],
        },
      ]),
    );
    c.out.length = 0;
    expect(await c.run(['status'])).toBe(1);
    expect(c.out[3]).toBe(
      `  last run: ${new Date(T0).toISOString()}, 2 h ago (schedule), 1 of 2 check(s) passed`,
    );
    expect(c.out[4]).toBe('    FAIL a fails the usage check: none');
    c.out.length = 0;
    expect(await c.run(['status', '--json'])).toBe(1);
    expect(JSON.parse(c.out.join('\n'))).toMatchObject({
      targets: ['a'],
      enabled: false,
    });
    // Status never asks the gateway.
    expect(c.calls).toEqual([]);
    expect(c.err).toEqual([]);
  });

  it('run without approval shows the plan and sends no approval', async () => {
    const c = cli({ targets: [{ model: 'a' }] });
    expect(
      await c.run(['run'], {
        status: 200,
        body: { ran: false, reason: 'not approved', plan },
      }),
    ).toBe(0);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0].url).toBe('http://127.0.0.1:4180/api/conformance/run');
    expect(c.calls[0].init.method).toBe('POST');
    expect(c.calls[0].init.headers).toEqual({
      'content-type': 'application/json',
    });
    expect(c.calls[0].init.body).toBe('{}');
    expect(c.out).toEqual([
      'Conformance probe: what a run would do',
      '  a: at most $0.000600',
      '  b: skipped, no price',
      '  estimate for the run: at most $0.000600',
    ]);
    expect(c.err).toHaveLength(1);
    expect(c.err[0]).toContain('nothing was sent');
    expect(c.err[0]).toContain('--approve-usd');
  });

  it('run with approval sends the amount and reports each check', async () => {
    const c = cli({ targets: [{ model: 'a' }] });
    const run = runOf(
      T0,
      [
        {
          model: 'a',
          checks: [
            check('completion', true, 'answered with text'),
            check('tool_call', false, 'no tool call'),
          ],
        },
        { model: 'b', skipped: 'no price', checks: [] },
      ],
      'manual',
    );
    expect(
      await c.run(['run', '--approve-usd', '0.01'], {
        status: 200,
        body: { ran: true, plan, run, changes: [] },
      }),
    ).toBe(1);
    expect(c.calls[0].init.body).toBe('{"approveUsd":0.01}');
    expect(c.out).toEqual([
      'Conformance probe: 1 of 2 check(s) passed',
      '  ok   a completion: answered with text',
      '  FAIL a tool_call: no tool call',
      '  b: skipped, no price',
    ]);
    const good = cli({ targets: [{ model: 'a' }] });
    const fine = runOf(T0, [
      { model: 'a', checks: [check('completion', true)] },
    ]);
    expect(
      await good.run(['run', '--approve-usd', '1', '--json'], {
        status: 200,
        body: { ran: true, plan, run: fine, changes: [] },
      }),
    ).toBe(0);
    expect(JSON.parse(good.out.join('\n'))).toMatchObject({ ran: true });
  });

  it('sends the access token when one is configured', async () => {
    const token = `token-${Math.random().toString(36).slice(2)}`;
    const file = join(home, 'config.json');
    const c = cli({});
    writeFileSync(
      file,
      JSON.stringify({
        server: { port: 4180, host: '0.0.0.0', accessToken: token },
      }),
    );
    await c.run(['run'], { status: 200, body: { ran: false, plan } });
    expect(c.calls[0].url).toBe('http://127.0.0.1:4180/api/conformance/run');
    expect(c.calls[0].init.headers).toEqual({
      'content-type': 'application/json',
      'x-aipp-token': token,
    });
  });

  it('says why a run did not start, or that no gateway answered', async () => {
    const refused = cli({ targets: [{ model: 'a' }] });
    expect(
      await refused.run(['run', '--approve-usd', '0.0001'], {
        status: 409,
        body: { ran: false, reason: 'too dear', plan },
      }),
    ).toBe(1);
    expect(refused.err).toEqual(['the run did not start: too dear']);
    // The plan is shown with the refusal; with --json only the JSON is.
    expect(refused.out[0]).toBe('Conformance probe: what a run would do');
    const asJson = cli({ targets: [{ model: 'a' }] });
    await asJson.run(['run', '--json'], {
      status: 200,
      body: { ran: false, reason: 'not approved', plan },
    });
    expect(JSON.parse(asJson.out.join('\n'))).toMatchObject({ ran: false });

    const down = cli({ targets: [{ model: 'a' }] });
    expect(await down.run(['run'])).toBe(1);
    expect(down.err).toHaveLength(1);
    expect(down.err[0]).toContain(
      'no gateway answered at http://127.0.0.1:4180',
    );
    const odd = cli({ targets: [] });
    expect(
      await odd.run(['run'], {
        status: 501,
        body: { error: 'this gateway has no conformance probe' },
      }),
    ).toBe(1);
    expect(odd.err).toEqual([
      'error: the gateway answered HTTP 501: this gateway has no conformance probe',
    ]);
    const html = cli({ targets: [] });
    expect(await html.run(['run'], { status: 404, body: '<html>' })).toBe(1);
    expect(html.err).toEqual(['error: the gateway answered HTTP 404']);
    const nothing = cli({ targets: [] });
    expect(await nothing.run(['run'], { status: 200, body: 'null' })).toBe(1);
    expect(nothing.err).toEqual(['error: the gateway answered HTTP 200']);
  });

  it('refuses what it does not understand', async () => {
    const c = cli({ targets: [] });
    const bad = [
      [],
      ['probe'],
      ['status', '--verbose'],
      ['status', 'now'],
      ['run', '--approve-usd'],
      ['run', '--approve-usd', '0'],
      ['run', '--approve-usd', '-1'],
      ['run', '--approve-usd', 'x'],
      ['run', 'now'],
    ];
    for (const args of bad) {
      expect(await c.run(args, { status: 200, body: {} }), args.join(' ')).toBe(
        2,
      );
    }
    expect(c.calls).toEqual([]);
    expect(c.err).toHaveLength(bad.length);
    expect(
      c.err.every((l) => l.startsWith('usage: aipp conformance status')),
    ).toBe(true);
  });

  it('is listed in the help', async () => {
    const out: string[] = [];
    await runCli(['help'], {
      io: { out: (l) => out.push(l), err: (l) => out.push(l) },
    });
    expect(out.join('\n')).toContain('conformance status|run');
  });
});

describe('aipp doctor', () => {
  const ctx = {
    version: '0',
    nodeVersion: '22.0.0',
    platform: 'test',
    env: {} as NodeJS.ProcessEnv,
    providers: [],
    keyEnv: {},
    policyLoaded: false,
    now: new Date(T0 + 2 * HOUR),
  };
  const cfg = {
    ...defaultConfig().conformance,
    enabled: true,
    intervalHours: 24,
    targets: [{ model: 'a' }],
  };

  it('shows the probe with a warning per failing check', () => {
    const file = join(home, CONFORMANCE_FILE);
    appendRun(
      file,
      runOf(T0, [
        {
          model: 'a',
          checks: [check('completion', true), check('usage', false, 'none')],
        },
      ]),
    );
    const before = doctorReport(defaultConfig(), ctx);
    const report = doctorReport(defaultConfig(), {
      ...ctx,
      conformance: statusFromFile(cfg, file),
    });
    const at = report.lines.indexOf('Conformance probe');
    expect(at).toBeGreaterThan(0);
    expect(report.lines.slice(at - 1, at + 6)).toEqual([
      '',
      'Conformance probe',
      '  targets: a',
      '  schedule: every 24 h, up to $0.05 a run',
      `  last run: ${new Date(T0).toISOString()}, 2 h ago (schedule), 1 of 2 check(s) passed`,
      `  next run: from ${new Date(T0 + 24 * HOUR).toISOString()}`,
      '  WARN conformance: a fails the usage check: none',
    ]);
    // Said once, as the warning.
    expect(
      report.lines.filter((l) => l.includes('fails the usage check')),
    ).toHaveLength(1);
    expect(report.warnings).toBe(before.warnings + 1);
    expect(before.lines).not.toContain('Conformance probe');
  });

  it('reads the status of the configured targets from the state directory', async () => {
    const file = join(home, 'config.json');
    const run = async (conformance: unknown) => {
      writeFileSync(file, JSON.stringify({ conformance }));
      const out: string[] = [];
      await runCli(['doctor'], {
        io: { out: (l) => out.push(l), err: () => undefined },
        configFile: file,
        now: () => new Date(T0 + 2 * HOUR),
      });
      return out;
    };
    appendRun(
      join(home, CONFORMANCE_FILE),
      runOf(T0, [{ model: 'a', checks: [check('completion', true)] }]),
    );
    const shown = await run({ targets: [{ model: 'a' }] });
    expect(shown).toContain('Conformance probe');
    expect(shown.join('\n')).toContain('1 of 1 check(s) passed');
    expect(await run({ targets: [] })).not.toContain('Conformance probe');
  });
});

describe('the dashboard', () => {
  async function page(answer: unknown) {
    const script =
      /<script>([\s\S]*)<\/script>/.exec(dashboardHtml())?.[1] ?? '';
    const elements: Record<string, { innerHTML: string }> = {};
    const element = (id: string) =>
      (elements[id] ??= { innerHTML: 'untouched' });
    const errors: unknown[] = [];
    const answers: Record<string, unknown> = {
      '/api/summary': {
        totalRequests: 0,
        successRate: 1,
        totalCostUsd: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
      },
      '/api/subscription-windows': { enabled: false, snapshots: [] },
      '/api/cache-health': { enabled: false, reports: [] },
      '/api/exporter': { pending: 0, exported: 0, dead: 0, healthy: true },
      '/api/runs': [],
      ...(answer === undefined ? {} : { '/api/conformance': answer }),
    };
    const run = new Function(
      'document',
      'fetch',
      'setInterval',
      'console',
      script,
    ) as (...args: unknown[]) => void;
    run(
      { getElementById: element, querySelector: element },
      (url: string) =>
        Promise.resolve(
          url in answers
            ? {
                ok: true,
                status: 200,
                json: () => Promise.resolve(answers[url]),
              }
            : { ok: false, status: 404, json: () => Promise.resolve({}) },
        ),
      () => 0,
      { error: (e: unknown) => errors.push(e) },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors).toEqual([]);
    return element('conformance').innerHTML;
  }
  const EVIL = '<img src=x onerror=alert(1)>';
  const ESCAPED = '&#60;img src=x onerror=alert(1)&#62;';

  it('has the section, empty until a target is configured', async () => {
    expect(dashboardHtml()).toContain('<div id="conformance"></div>');
    expect(await page({ enabled: false, targets: [] })).toBe('');
    expect(await page({ enabled: false })).toBe('');
    // No answer: the section is left as it was.
    expect(await page(undefined)).toBe('untouched');
    expect(await page({ enabled: false, targets: ['a'] })).toBe(
      '<h2>Provider conformance</h2><p class="l">no probe has run yet; the schedule is off</p>',
    );
    expect(await page({ enabled: true, targets: ['a'] })).toBe(
      '<h2>Provider conformance</h2><p class="l">no probe has run yet</p>',
    );
  });

  it('lists each check of the last run, escaped', async () => {
    const html = await page({
      enabled: true,
      targets: ['a'],
      nextDueAt: '2026-12-30T10:00:00.000Z',
      lastRun: {
        startedAt: '2026-12-23T10:00:00.000Z',
        trigger: EVIL,
        targets: [
          {
            model: EVIL,
            checks: [
              {
                check: 'completion',
                ok: true,
                detail: 'answered with text',
                latencyMs: 1500,
              },
              { check: EVIL, ok: false, detail: EVIL },
            ],
          },
          { model: 'b', skipped: EVIL, checks: [] },
        ],
      },
    });
    expect(html).not.toContain('<img');
    expect(html).toContain(
      `<p class="l">last probe 2026-12-23T10:00:00.000Z (${ESCAPED}), next from 2026-12-30T10:00:00.000Z</p>`,
    );
    expect(html).toContain(
      `<tr><td>${ESCAPED}</td><td>completion</td><td class="ok">ok</td><td>answered with text</td><td>1.5 s</td></tr>`,
    );
    expect(html).toContain(
      `<tr><td>${ESCAPED}</td><td>${ESCAPED}</td><td class="bad">failed</td><td>${ESCAPED}</td><td></td></tr>`,
    );
    expect(html).toContain(
      `<tr><td>b</td><td colspan="4">skipped: ${ESCAPED}</td></tr>`,
    );
    const noNext = await page({
      enabled: false,
      targets: ['a'],
      lastRun: { startedAt: 'T', trigger: 'manual', targets: [] },
    });
    expect(noNext).toContain('<p class="l">last probe T (manual)</p>');
  });
});
