/** Session classes in shadow mode (Task 119). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SESSION_CLASS_FILE,
  SessionClassRecorder,
  buildSessionClassReport,
  classOutcome,
  classifySession,
  quickClass,
  sessionClassLines,
  type SessionClassRecord,
  type SessionClassSettings,
} from '../../src/routing/session-class.js';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { configSchema } from '../../src/config/schema.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { runCli } from '../../src/cli/cli.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

const SETTINGS: SessionClassSettings = {
  mode: 'shadow',
  backgroundMaxOutputTokens: 4096,
  subagentMarkers: ['You are a Claude agent'],
  longContextTokens: 200_000,
  routes: {},
};
const never = () => {
  throw new Error('the token estimate was not needed');
};
const TOOLS = [{ name: 'Read', input_schema: { type: 'object' } }];

describe('classifySession', () => {
  it('knows a probe by its single output token', () => {
    expect(quickClass({ max_tokens: 1 }, SETTINGS)?.class).toBe('probe');
    expect(quickClass({ max_tokens: 1, tools: TOOLS }, SETTINGS)?.class).toBe(
      'probe',
    );
    expect(quickClass({ max_tokens: 2 }, SETTINGS)?.class).toBe('background');
  });

  it('knows a background call: no tools and a small answer', () => {
    expect(classifySession({ max_tokens: 4096 }, never, SETTINGS)).toEqual({
      class: 'background',
      why: 'no tools and at most 4096 output tokens',
    });
    expect(quickClass({ max_tokens: 4096, tools: [] }, SETTINGS)?.class).toBe(
      'background',
    );
    // One token more, or any tool, and it is not background.
    expect(quickClass({ max_tokens: 4097 }, SETTINGS)).toBeUndefined();
    expect(
      quickClass({ max_tokens: 4096, tools: TOOLS }, SETTINGS),
    ).toBeUndefined();
    // No limit given says nothing.
    expect(quickClass({}, SETTINGS)).toBeUndefined();
  });

  it('knows a subagent by how its system prompt starts', () => {
    const body = (system: unknown) => ({
      max_tokens: 32_000,
      tools: TOOLS,
      system,
    });
    expect(
      classifySession(
        body("You are a Claude agent, built on Anthropic's Claude Agent SDK."),
        never,
        SETTINGS,
      ),
    ).toEqual({
      class: 'subagent',
      why: 'system prompt starts with "You are a Claude agent"',
    });
    // In any block, after leading whitespace.
    expect(
      quickClass(
        body([
          { type: 'text', text: 'x-anthropic-billing-header: abc' },
          { type: 'text', text: '\n  You are a Claude agent.' },
        ]),
        SETTINGS,
      )?.class,
    ).toBe('subagent');
    // Not when the words come later, and not for the main prompt.
    expect(
      quickClass(body('Note: You are a Claude agent'), SETTINGS),
    ).toBeUndefined();
    expect(
      quickClass(body('You are Claude Code, the official CLI.'), SETTINGS),
    ).toBeUndefined();
    expect(
      quickClass(body([{ type: 'image' }, null]), SETTINGS),
    ).toBeUndefined();
    expect(
      quickClass(body('You are a Claude agent'), {
        ...SETTINGS,
        subagentMarkers: [],
      }),
    ).toBeUndefined();
  });

  it('tests the classes in order: background before subagent', () => {
    expect(
      quickClass(
        { max_tokens: 2000, system: 'You are a Claude agent' },
        SETTINGS,
      )?.class,
    ).toBe('background');
  });

  it('splits the main conversation by its estimated length', () => {
    const body = { max_tokens: 32_000, tools: TOOLS };
    expect(classifySession(body, () => 199_999, SETTINGS)).toEqual({
      class: 'main',
      why: 'none of the other classes',
    });
    expect(classifySession(body, () => 200_000, SETTINGS)).toEqual({
      class: 'longContext',
      why: 'about 200000 input tokens, at or over 200000',
    });
  });
});

describe('classOutcome', () => {
  const planned = { provider: 'anthropic', model: 'claude-sonnet-4-5' };
  const resolve = (name: string) =>
    name === 'haiku'
      ? { provider: 'anthropic', model: 'claude-haiku-4-5' }
      : name === 'sonnet'
        ? planned
        : name === 'glm'
          ? { provider: 'zai', model: 'glm-5.2' }
          : null;

  it('says what the class route would do', () => {
    expect(classOutcome(undefined, resolve, planned, false)).toEqual({
      outcome: 'no-route',
    });
    expect(classOutcome('nope', resolve, planned, false)).toEqual({
      outcome: 'unknown-model',
    });
    expect(classOutcome('sonnet', resolve, planned, true).outcome).toBe('same');
    expect(classOutcome('haiku', resolve, planned, false)).toEqual({
      outcome: 'would-move',
      target: { provider: 'anthropic', model: 'claude-haiku-4-5' },
    });
    expect(classOutcome('glm', resolve, planned, false).outcome).toBe(
      'would-move',
    );
  });

  it('never takes a subscription request to another provider', () => {
    // Another model of the same provider stays on the subscription.
    expect(classOutcome('haiku', resolve, planned, true).outcome).toBe(
      'would-move',
    );
    expect(classOutcome('glm', resolve, planned, true)).toEqual({
      outcome: 'refused-subscription',
      target: { provider: 'zai', model: 'glm-5.2' },
    });
  });
});

const rec = (over: Partial<SessionClassRecord>): SessionClassRecord => ({
  ts: '2026-12-20T10:00:00.000Z',
  sessionId: 's1',
  class: 'main',
  why: 'w',
  requested: 'claude-sonnet-4-5',
  planned: 'anthropic/claude-sonnet-4-5',
  subscription: true,
  outcome: 'no-route',
  ...over,
});

describe('the session class report', () => {
  const since = new Date('2026-12-15T00:00:00Z');

  it('counts each session and class once, by its first record', () => {
    const report = buildSessionClassReport(
      [
        rec({ sessionId: 's1' }),
        // Recorded again after a restart: the first one counts.
        rec({
          sessionId: 's1',
          ts: '2026-12-21T10:00:00.000Z',
          outcome: 'same',
        }),
        rec({ sessionId: 's2' }),
        rec({
          sessionId: 's1',
          class: 'background',
          outcome: 'would-move',
          planned: 'anthropic/claude-haiku-5-5',
          route: 'zai/glm-5.2',
        }),
        rec({
          sessionId: 's2',
          class: 'background',
          outcome: 'would-move',
          planned: 'anthropic/claude-haiku-5-5',
          route: 'zai/glm-5.2',
        }),
        rec({
          sessionId: 's3',
          class: 'background',
          outcome: 'refused-subscription',
          route: 'zai/glm-5.2',
        }),
        // Before the window.
        rec({ sessionId: 's9', ts: '2026-12-01T10:00:00.000Z' }),
      ],
      since,
    );
    expect(report).toEqual([
      {
        class: 'background',
        sessions: 3,
        outcomes: { 'would-move': 2, 'refused-subscription': 1 },
        moves: [
          { move: 'anthropic/claude-haiku-5-5 -> zai/glm-5.2', sessions: 2 },
        ],
      },
      { class: 'main', sessions: 2, outcomes: { 'no-route': 2 }, moves: [] },
    ]);
    expect(sessionClassLines(report, 14)).toEqual([
      'Session classes, last 14 days (shadow: nothing was moved):',
      '  background      3 sessions  2 would move; 1 would stay: the route leaves the subscription',
      '          2  anthropic/claude-haiku-5-5 -> zai/glm-5.2',
      '  main            2 sessions  2 no route configured',
    ]);
  });

  it('says how to start when nothing was recorded', () => {
    expect(sessionClassLines([], 1)).toEqual([
      'No session classes recorded in the last 1 day. ' +
        'Set routing.sessionClasses.mode to "shadow" to record them.',
    ]);
  });
});

let dir: string;
let savedHome: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-classes-'));
  savedHome = process.env.AIPP_HOME;
  process.env.AIPP_HOME = dir;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.AIPP_HOME;
  else process.env.AIPP_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

describe('SessionClassRecorder', () => {
  it('remembers what it recorded, per session and class', async () => {
    const recorder = new SessionClassRecorder({
      file: join(dir, 'c.jsonl'),
      flushIntervalMs: 0,
    });
    expect(recorder.has('s1', 'main')).toBe(false);
    expect(recorder.hasConversation('s1')).toBe(false);
    recorder.record(rec({ sessionId: 's1', class: 'longContext' }));
    expect(recorder.has('s1', 'longContext')).toBe(true);
    expect(recorder.has('s1', 'background')).toBe(false);
    expect(recorder.has('s2', 'longContext')).toBe(false);
    expect(recorder.hasConversation('s1')).toBe(true);
    recorder.record(rec({ sessionId: 's2', class: 'main' }));
    expect(recorder.hasConversation('s2')).toBe(true);
    await recorder.flush();
    const lines = readFileSync(join(dir, 'c.jsonl'), 'utf8').trim().split('\n');
    expect(
      lines.map((l) => (JSON.parse(l) as SessionClassRecord).class),
    ).toEqual(['longContext', 'main']);
  });

  it('starts over when it has remembered its limit', () => {
    const recorder = new SessionClassRecorder({
      file: join(dir, 'c.jsonl'),
      maxEntries: 2,
    });
    recorder.record(rec({ sessionId: 'a' }));
    recorder.record(rec({ sessionId: 'b' }));
    expect(recorder.has('a', 'main')).toBe(true);
    recorder.record(rec({ sessionId: 'c' }));
    expect(recorder.has('a', 'main')).toBe(false);
    expect(recorder.has('c', 'main')).toBe(true);
  });
});

const OAT = 'sk-ant-oat01-subscription-token';
const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;
const anthropicOk = JSON.stringify({
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});

function shadowConfig(change: (c: Config) => void = () => undefined): Config {
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  config.routing.sessionClasses.mode = 'shadow';
  config.routing.sessionClasses.routes = {
    background: 'glm-5.2',
    subagent: 'claude-haiku-4-5',
  };
  change(config);
  return config;
}

function harness(config: Config, withRecorder = true) {
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    return { status: 200, headers: {}, body: anthropicOk };
  };
  const file = join(dir, 'classes.jsonl');
  const recorder = new SessionClassRecorder({ file, flushIntervalMs: 0 });
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sleep: async () => {},
    ...(withRecorder ? { sessionClasses: recorder } : {}),
  });
  const records = async (): Promise<SessionClassRecord[]> => {
    await recorder.flush();
    return existsSync(file)
      ? readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as SessionClassRecord)
      : [];
  };
  return { gateway, sent, records };
}

function request(
  body: Record<string, unknown>,
  headers: Record<string, string> = { 'x-claude-code-session-id': 'sess-1' },
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 32_000,
      tools: TOOLS,
      messages: [{ role: 'user', content: 'hi' }],
      ...body,
    }),
  };
}
const background = { max_tokens: 2000, tools: [] };
const subagent = { system: 'You are a Claude agent, built on the SDK.' };

describe('session classes in the gateway (shadow)', () => {
  it('records each class once per session, and moves nothing', async () => {
    const { gateway, sent, records } = harness(shadowConfig());
    await gateway.handle(request({}));
    await gateway.handle(request(background));
    await gateway.handle(request(subagent));
    await gateway.handle(request({}));
    await gateway.handle(request(background));
    await gateway.handle(request({}, { 'x-claude-code-session-id': 'sess-2' }));

    // Every request went where it was going: the class routes are not used.
    expect(sent).toHaveLength(6);
    expect(
      sent.map((r) => (JSON.parse(r.body ?? '{}') as { model: string }).model),
    ).toEqual(Array(6).fill('claude-sonnet-4-5'));
    expect(sent.every((r) => r.url.includes('anthropic.com'))).toBe(true);

    const got = await records();
    expect(got.map((r) => [r.sessionId, r.class, r.outcome, r.route])).toEqual([
      ['sess-1', 'main', 'no-route', undefined],
      ['sess-1', 'background', 'would-move', 'zai/glm-5.2'],
      ['sess-1', 'subagent', 'would-move', 'anthropic/claude-haiku-4-5'],
      ['sess-2', 'main', 'no-route', undefined],
    ]);
    expect(got[1]).toMatchObject({
      requested: 'claude-sonnet-4-5',
      planned: 'anthropic/claude-sonnet-4-5',
      subscription: false,
      why: 'no tools and at most 2000 output tokens',
    });
    expect(Date.parse(got[0].ts)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('records that a subscription request would stay with its provider', async () => {
    const { gateway, sent, records } = harness(shadowConfig());
    const sub = {
      'x-claude-code-session-id': 'sess-sub',
      authorization: `Bearer ${OAT}`,
    };
    await gateway.handle(request(background, sub));
    await gateway.handle(request(subagent, sub));
    expect(sent.every((r) => r.url.includes('anthropic.com'))).toBe(true);
    expect(
      (await records()).map((r) => [r.class, r.subscription, r.outcome]),
    ).toEqual([
      ['background', true, 'refused-subscription'],
      // Another Claude model is still the subscription.
      ['subagent', true, 'would-move'],
    ]);
  });

  it('classes a session by its first main request, also when it grows long', async () => {
    const config = shadowConfig((c) => {
      c.routing.sessionClasses.longContextTokens = 50;
    });
    const long = {
      messages: [{ role: 'user', content: 'word '.repeat(400) }],
    };
    const grown = harness(config);
    await grown.gateway.handle(request({}));
    await grown.gateway.handle(request(long));
    expect((await grown.records()).map((r) => r.class)).toEqual(['main']);

    rmSync(join(dir, 'classes.jsonl'));
    const started = harness(config);
    await started.gateway.handle(request(long));
    await started.gateway.handle(request({}));
    const got = await started.records();
    expect(got.map((r) => r.class)).toEqual(['longContext']);
    expect(got[0].why).toMatch(/^about \d+ input tokens, at or over 50$/);
  });

  it('records nothing without a session, when off, or without a recorder', async () => {
    const noSession = harness(shadowConfig());
    await noSession.gateway.handle(request(background, {}));
    expect(await noSession.records()).toEqual([]);

    const off = harness(
      shadowConfig((c) => {
        c.routing.sessionClasses.mode = 'off';
      }),
    );
    await off.gateway.handle(request(background));
    expect(await off.records()).toEqual([]);

    const bare = harness(shadowConfig(), false);
    const res = await bare.gateway.handle(request(background));
    expect(res.status).toBe(200);
    expect(await bare.records()).toEqual([]);
  });

  it('explains the class of a request', () => {
    const { gateway } = harness(shadowConfig());
    const explain = (body: Record<string, unknown>, headers = {}) =>
      gateway.explain({
        surface: 'anthropic_messages',
        body: JSON.parse(request(body).body) as Record<string, unknown>,
        headers,
      })?.sessionClass;
    expect(explain({})).toEqual({
      class: 'main',
      why: 'none of the other classes',
      outcome: 'no-route',
    });
    expect(explain(background)).toMatchObject({
      class: 'background',
      outcome: 'would-move',
      route: 'zai/glm-5.2',
    });
    expect(
      explain(background, { authorization: `Bearer ${OAT}` })?.outcome,
    ).toBe('refused-subscription');

    const off = harness(defaultConfig());
    expect(
      off.gateway.explain({
        surface: 'anthropic_messages',
        body: JSON.parse(request({}).body) as Record<string, unknown>,
      })?.sessionClass,
    ).toBeUndefined();
    // Classes are a Messages matter.
    expect(
      gateway.explain({
        surface: 'openai_chat',
        body: {
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'hi' }],
        },
      })?.sessionClass,
    ).toBeUndefined();
  });
});

describe('session classes: settings, runtime and CLI', () => {
  it('are off by default, with the defaults the recorded requests suggested', () => {
    expect(defaultConfig().routing.sessionClasses).toEqual({
      mode: 'off',
      backgroundMaxOutputTokens: 4096,
      subagentMarkers: ['You are a Claude agent'],
      longContextTokens: 200_000,
      routes: {},
    });
    const parse = (sessionClasses: unknown) =>
      configSchema.safeParse({ routing: { sessionClasses } }).success;
    // There is no live mode: shadow comes first.
    expect(parse({ mode: 'live' })).toBe(false);
    expect(parse({ routes: { main: 'x' } })).toBe(false);
    expect(parse({ routes: { background: 'claude-haiku-4-5' } })).toBe(true);
  });

  it('the runtime writes the shadow log, and aipp policy classes reads it', async () => {
    const config = shadowConfig();
    (config.providers as Record<string, unknown>).anthropic = {
      enabled: true,
      allowPrivateNetwork: false,
      credential: { type: 'env', name: 'AIPP_TEST_CLASS_KEY' },
    };
    process.env.AIPP_TEST_CLASS_KEY = 'sk-ant-api03-test';
    const runtime = createGatewayRuntime(config, {
      home: dir,
      transport: (async () => ({
        status: 200,
        headers: {},
        body: anthropicOk,
      })) as Transport,
      startProxy: false,
      warn: () => undefined,
    });
    try {
      await runtime.gateway.handle(request({}));
      await runtime.gateway.handle(request(background));
    } finally {
      await runtime.stop();
      delete process.env.AIPP_TEST_CLASS_KEY;
    }
    expect(existsSync(join(dir, SESSION_CLASS_FILE))).toBe(true);

    const out: string[] = [];
    const io = {
      out: (l: string) => out.push(l),
      err: (l: string) => out.push(l),
    };
    expect(await runCli(['policy', 'classes'], { io })).toBe(0);
    expect(out).toEqual([
      'Session classes, last 14 days (shadow: nothing was moved):',
      '  background      1 session   1 would move',
      '          1  anthropic/claude-sonnet-4-5 -> zai/glm-5.2',
      '  main            1 session   1 no route configured',
    ]);
  });

  it('aipp policy classes copes with no log, a torn line and a wrong call', async () => {
    const run = async (...args: string[]) => {
      const out: string[] = [];
      const code = await runCli(['policy', 'classes', ...args], {
        io: { out: (l) => out.push(l), err: (l) => out.push(l) },
      });
      return { code, text: out.join('\n') };
    };
    expect((await run()).text).toContain('No session classes recorded');
    writeFileSync(
      join(dir, SESSION_CLASS_FILE),
      `${JSON.stringify(rec({ ts: new Date().toISOString() }))}\n{"ts": "torn\n\n{"class":"main"}\n` +
        `${JSON.stringify(rec({ sessionId: 'old', ts: '2020-01-01T00:00:00.000Z' }))}\n`,
    );
    const ok = await run('--days', '3');
    expect(ok.code).toBe(0);
    expect(ok.text).toBe(
      'Session classes, last 3 days (shadow: nothing was moved):\n' +
        '  main            1 session   1 no route configured',
    );
    for (const args of [
      ['--days', '0'],
      ['--days'],
      ['extra'],
      ['--weeks', '2'],
    ]) {
      const bad = await run(...args);
      expect(bad.code, args.join(' ')).toBe(2);
      expect(bad.text).toContain('usage: aipp policy classes');
    }
  });

  it('aipp policy explain shows the class line', async () => {
    const file = join(dir, 'config.json');
    writeFileSync(
      file,
      JSON.stringify({
        routing: {
          sessionClasses: {
            mode: 'shadow',
            routes: { longContext: 'claude-opus-4-6' },
          },
        },
      }),
    );
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-test';
    const out: string[] = [];
    try {
      const code = await runCli(['policy', 'explain', 'claude-sonnet-4-5'], {
        io: { out: (l) => out.push(l), err: (l) => out.push(l) },
        configFile: file,
      });
      expect(code).toBe(0);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    expect(out.join('\n')).toContain(
      'session class: background (no tools and at most',
    );
    expect(out.join('\n')).toContain('shadow: no route configured');
  });
});
