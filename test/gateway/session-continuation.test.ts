/**
 * Session binding and the continuation-state guard (Task 38).
 *
 * Acceptance:
 *   - no automatic replay of provider-bound state across provider/account;
 *   - complexity mode keeps a session on its first model;
 *   - Responses/Chat retries and fallbacks create distinct attempt ids, each
 *     admitted against the budget.
 */

import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayDeps,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type {
  Transport,
  TransportRequest,
  TransportResponse,
} from '../../src/providers/types.js';
import { BudgetManager, BudgetSink } from '../../src/ops/budget/index.js';
import { fixedPricing, inOut, snapshotOf } from '../ops/pricing-fixture.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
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
const chatOk = JSON.stringify({
  id: 'c1',
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'ok' },
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});
const responsesOk = JSON.stringify({
  id: 'r1',
  object: 'response',
  status: 'completed',
  output: [],
  usage: { input_tokens: 3, output_tokens: 1 },
});

type Respond = (req: TransportRequest, n: number) => TransportResponse;

function harness(
  respond: Respond = () => ({ status: 200, headers: {}, body: '' }),
  extra: Partial<GatewayDeps> & { config?: Config } = {},
) {
  const sent: TransportRequest[] = [];
  const events: CanonicalUsageEvent[] = [];
  const finals: CanonicalUsageEvent[] = [];
  const sinks = extra.sinks ?? new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onAttemptFinal: (e) => {
      events.push(e);
    },
    onLogicalRequestFinal: (e) => {
      events.push(e);
      finals.push(e);
    },
  });
  const transport: Transport = async (req) => {
    sent.push(req);
    const r = respond(req, sent.length);
    const body =
      r.body ||
      (req.url.includes('/responses')
        ? responsesOk
        : req.url.includes('/chat/completions')
          ? chatOk
          : anthropicOk);
    return { ...r, body };
  };
  const gateway = createGateway({
    config: extra.config ?? attestNoTraining(allowChinaHosted(defaultConfig())),
    registry: buildProviderRegistry({ env }),
    transport,
    sleep: async () => {},
    ...extra,
    sinks,
  });
  return { gateway, sent, events, finals };
}

const ok = (): TransportResponse => ({ status: 200, headers: {}, body: '' });
const status = (code: number): TransportResponse => ({
  status: code,
  headers: { 'content-type': 'application/json' },
  body: '{"type":"error","error":{"type":"x","message":"upstream"}}',
});

function messages(
  model: string,
  msgs: unknown[],
  headers: Record<string, string> = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model, max_tokens: 64, messages: msgs }),
  };
}

const WITH_THINKING = [
  { role: 'user', content: 'first' },
  {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'hmm', signature: 'sig-abc' },
      { type: 'text', text: 'a' },
    ],
  },
  { role: 'user', content: 'next' },
];
const SIMPLE = [{ role: 'user', content: 'hi' }];
const COMPLEX = [
  {
    role: 'user',
    content: 'design a distributed system architecture and implement it',
  },
];

function cascade(
  models: string[],
  onBoundState?: 'reject' | 'transform',
): Config {
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  config.routing.mode = 'cascade';
  (config.routing.cascade as Record<string, unknown>).models = models;
  if (onBoundState) {
    config.routing.continuation.onBoundState = onBoundState;
  }
  return config;
}

function complexity(): Config {
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  config.routing.mode = 'complexity';
  (config.routing.complexity as Record<string, unknown>).complex = 'glm-5.2';
  (config.routing.complexity as Record<string, unknown>).simple =
    'claude-sonnet-4-5';
  return config;
}

describe('continuation guard on /v1/messages', () => {
  it('never falls back onto a hop that would drop signed thinking', async () => {
    const { gateway, sent } = harness(
      (req) => (req.url.includes('anthropic.com') ? status(529) : ok()),
      { config: cascade(['claude-sonnet-4-5', 'glm-5.2']) },
    );
    const res = await gateway.handle(
      messages('claude-sonnet-4-5', WITH_THINKING),
    );
    // The provider's own failure is returned; z.ai is never contacted.
    expect(res.status).toBe(529);
    expect(sent.every((r) => r.url.includes('anthropic.com'))).toBe(true);
  });

  it('still falls back for a conversation without bound state', async () => {
    const { gateway, sent } = harness(
      (req) => (req.url.includes('anthropic.com') ? status(529) : ok()),
      { config: cascade(['claude-sonnet-4-5', 'glm-5.2']) },
    );
    const res = await gateway.handle(messages('claude-sonnet-4-5', SIMPLE));
    expect(res.status).toBe(200);
    expect(sent.some((r) => r.url.includes('z.ai'))).toBe(true);
  });

  it('drops the thinking with a declared transform when configured', async () => {
    const { gateway, sent } = harness(
      (req) => (req.url.includes('anthropic.com') ? status(529) : ok()),
      { config: cascade(['claude-sonnet-4-5', 'glm-5.2'], 'transform') },
    );
    const res = await gateway.handle(
      messages('claude-sonnet-4-5', WITH_THINKING),
    );
    expect(res.status).toBe(200);
    expect(res.headers['x-aipp-transform']).toContain('thinking(dropped)');
    const zai = sent.find((r) => r.url.includes('z.ai'));
    expect(zai?.body).not.toContain('sig-abc');
  });

  it('refuses before dispatch when no hop can carry the state', async () => {
    const { gateway, sent, finals } = harness(ok, { config: complexity() });
    // A complex prompt routes to glm-5.2, a translated hop.
    const res = await gateway.handle(
      messages('claude-sonnet-4-5', [...WITH_THINKING.slice(0, 2), COMPLEX[0]]),
    );
    expect(res.status).toBe(400);
    const body = JSON.parse(res.body) as { error: { message: string } };
    expect(body.error.message).toContain('signed thinking');
    expect(body.error.message).toContain('routing.continuation.onBoundState');
    expect(sent).toHaveLength(0);
    expect(finals[0]).toMatchObject({
      outcome: 'policy_rejected',
    });
  });
});

describe('session pinning', () => {
  const session = (id: string) => ({ 'x-claude-code-session-id': id });

  it('sends a turn with an image past a pinned model that cannot see (Task 144)', async () => {
    const blind = (): Config => {
      const config = complexity();
      (config.routing.complexity as Record<string, unknown>).simple =
        'deepseek/deepseek-chat';
      return config;
    };
    const { gateway, finals } = harness(ok, { config: blind() });
    const image = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
          },
        ],
      },
    ];
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('i')));
    await gateway.handle(
      messages('claude-sonnet-4-5', image as never, session('i')),
    );
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('i')));
    // The pin is kept for the turns it can serve.
    expect(finals.map((e) => e.provider)).toEqual([
      'deepseek',
      'anthropic',
      'deepseek',
    ]);
  });

  it('keeps a complexity-mode session on its first model', async () => {
    const { gateway, finals } = harness(ok, { config: complexity() });
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('s1')));
    await gateway.handle(messages('claude-sonnet-4-5', COMPLEX, session('s1')));
    expect(finals.map((e) => e.provider)).toEqual(['anthropic', 'anthropic']);
    expect(finals[1].routing.reason).toContain(
      'session pinned to anthropic/claude-sonnet-4-5',
    );

    // Without a session, and in another session, the router decides afresh.
    await gateway.handle(messages('claude-sonnet-4-5', COMPLEX));
    await gateway.handle(messages('claude-sonnet-4-5', COMPLEX, session('s2')));
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('s2')));
    expect(finals.slice(2).map((e) => e.provider)).toEqual([
      'zai',
      'zai',
      'zai',
    ]);
  });

  it('pins the routed model, not the fallback that served the turn', async () => {
    let fail = true;
    const config = complexity();
    (config.routing.crossProviderCascade as Record<string, unknown>).enabled =
      true;
    const { gateway, finals } = harness(
      (req) => (fail && req.url.includes('anthropic.com') ? status(529) : ok()),
      { config },
    );
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('p')));
    fail = false;
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('p')));
    expect(finals[finals.length - 1].provider).toBe('anthropic');
  });

  it('does not pin in standard (explicit) mode', async () => {
    const { gateway, finals } = harness(ok);
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('x')));
    await gateway.handle(messages('glm-5.2', SIMPLE, session('x')));
    expect(finals.map((e) => e.provider)).toEqual(['anthropic', 'zai']);
    expect(finals[1].routing.reason).not.toContain('session pinned');
  });

  it('survives a compaction unless breakOnCompaction is set', async () => {
    const long = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
    ];
    for (const breakOnCompaction of [false, true]) {
      const config = complexity();
      config.routing.session.breakOnCompaction = breakOnCompaction;
      const { gateway, finals } = harness(ok, { config });
      await gateway.handle(messages('claude-sonnet-4-5', long, session('c')));
      // Fewer messages than the last turn: a compaction.
      await gateway.handle(
        messages('claude-sonnet-4-5', COMPLEX, session('c')),
      );
      expect(finals[1].provider).toBe(breakOnCompaction ? 'zai' : 'anthropic');
    }
  });

  it('keeps a session on the account that served it', async () => {
    const { gateway, events, finals } = harness(
      (req, n) => (n === 1 ? status(401) : ok()),
      { accountsFor: (p) => (p === 'anthropic' ? ['a', 'b'] : []) },
    );
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('k')));
    expect(finals[0].routing.accountLabel).toBe('b');
    const before = events.length;
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('k')));
    // The second turn starts on b: no failed attempt on a first.
    expect(events.length - before).toBe(1);
    expect(finals[1].routing.accountLabel).toBe('b');
  });

  it('never rotates signed thinking onto another account', async () => {
    let n = 0;
    const { gateway, sent } = harness(
      () => {
        n += 1;
        // Turn 1: a fails, b serves. Turn 2: b fails with 401.
        return n === 1 || n === 3 ? status(401) : ok();
      },
      { accountsFor: (p) => (p === 'anthropic' ? ['a', 'b'] : []) },
    );
    await gateway.handle(messages('claude-sonnet-4-5', SIMPLE, session('r')));
    const res = await gateway.handle(
      messages('claude-sonnet-4-5', WITH_THINKING, session('r')),
    );
    expect(res.status).toBe(401);
    // Turn 2 made exactly one call: the rotation back to a was refused.
    expect(sent).toHaveLength(3);
  });
});

function responses(body: Record<string, unknown>): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/responses',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ max_output_tokens: 100, ...body }),
  };
}
function chat(model: string): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };
}

function budgeted() {
  const budget = new BudgetManager(
    {
      enabled: true,
      dailyUsd: 100,
      hourlyUsd: 100,
      perRequestUsd: 10,
      onBreach: 'block',
      downgradeTo: 'x',
      alertThresholds: [],
    },
    {
      database: new Database(':memory:'),
      pricing: fixedPricing(
        snapshotOf([
          ...inOut('openai', 'gpt-4o', 2.5, 10),
          ...inOut('zai', 'glm-5.2', 1, 1),
        ]),
      ),
    },
  );
  const sinks = new EventSinkRegistry();
  sinks.register(new BudgetSink(budget));
  return { budget, sinks };
}

describe.each([
  ['responses', () => responses({ model: 'gpt-4o', input: 'hi' })],
  ['chat', () => chat('gpt-4o')],
] as const)('hop loop on /v1/%s', (_name, request) => {
  it('falls back with a distinct, admitted attempt per hop', async () => {
    const { budget, sinks } = budgeted();
    const admit = vi.spyOn(budget.ledger, 'admit');
    const { gateway, sent, events } = harness(
      (req) => (req.url.includes('openai.com') ? status(429) : ok()),
      { config: cascade(['gpt-4o', 'glm-5.2']), budget, sinks },
    );
    const res = await gateway.handle(request());
    expect(res.status).toBe(200);
    expect(sent.map((r) => new URL(r.url).host)).toEqual([
      'api.openai.com',
      'api.z.ai',
    ]);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.attemptId)).size).toBe(2);
    expect(events[1].routing).toMatchObject({
      fallbackFrom: 'gpt-4o',
      fallbackTrigger: 'reliability',
    });
    // Both hops were admitted. The 429 arrived complete, so it is a known
    // zero and its reservation is settled (owner decision Q12); the winner is
    // settled with its cost. Nothing stays open.
    expect(admit.mock.calls.map(([req]) => req.id)).toEqual(
      events.map((e) => e.attemptId),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(await budget.ledger.listOpen()).toEqual([]);
    expect(budget.getStatus().dailySpend).toBeGreaterThan(0);
    budget.close();
  });

  it('retries a connection failure on the same model', async () => {
    let n = 0;
    const { gateway, sent, events } = harness(ok, {
      transport: async (req) => {
        n += 1;
        sent.push(req);
        if (n === 1) {
          throw Object.assign(new Error('socket hang up'), {
            code: 'ECONNRESET',
          });
        }
        return {
          status: 200,
          headers: {},
          body: req.url.includes('/responses') ? responsesOk : chatOk,
        };
      },
    });
    const res = await gateway.handle(request());
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(events).toHaveLength(2);
    expect(events[0].attemptId).not.toBe(events[1].attemptId);
    expect(events[1].routing.fallbackTrigger).toBe('reliability');
  });
});

describe('continuation guard on /v1/responses', () => {
  const reasoningInput = [
    { type: 'reasoning', encrypted_content: 'gAAAA-secret', summary: [] },
    { type: 'message', role: 'user', content: 'next' },
  ];

  it('forwards encrypted reasoning to OpenAI as sent', async () => {
    const { gateway, sent } = harness(ok);
    const res = await gateway.handle(
      responses({ model: 'gpt-4o', input: reasoningInput }),
    );
    expect(res.status).toBe(200);
    expect(sent[0].body).toContain('gAAAA-secret');
  });

  it('refuses to translate encrypted reasoning onto another provider', async () => {
    const { gateway, sent } = harness(ok);
    const res = await gateway.handle(
      responses({ model: 'glm-5.2', input: reasoningInput }),
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      error: { code: 'continuation_state_bound' },
    });
    expect(sent).toHaveLength(0);
  });
});

describe('a Codex session that switches provider (Task 55)', () => {
  // Review M1: Codex sends `session_id`, which the gateway did not read, and
  // the origin was kept per requested model, so after a switch the issuer
  // was presumed to be the new route and the ciphertext was forwarded.
  const withBedrock = () =>
    harness(ok, {
      registry: buildProviderRegistry({
        env: { ...env, AWS_BEARER_TOKEN_BEDROCK: 'ABSK-test-key' },
      }),
    });
  const codex = (body: Record<string, unknown>): GatewayRequest => {
    const r = responses(body);
    return { ...r, headers: { ...r.headers, session_id: 'codex-sess-1' } };
  };
  const reasoningInput = [
    { type: 'reasoning', encrypted_content: 'gAAAA-secret', summary: [] },
    { type: 'message', role: 'user', content: 'next' },
  ];

  it('refuses OpenAI-issued reasoning on Ergo', async () => {
    const { gateway, sent } = withBedrock();
    expect(
      (await gateway.handle(codex({ model: 'gpt-5-nano', input: 'hi' })))
        .status,
    ).toBe(200);
    const res = await gateway.handle(
      codex({ model: 'ergo', input: reasoningInput }),
    );
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({
      error: { code: 'continuation_state_bound' },
    });
    expect(sent).toHaveLength(1);
  });

  it('refuses Ergo-issued reasoning on OpenAI', async () => {
    const { gateway, sent } = withBedrock();
    await gateway.handle(codex({ model: 'ergo', input: 'hi' }));
    const res = await gateway.handle(
      codex({ model: 'gpt-5-nano', input: reasoningInput }),
    );
    expect(res.status).toBe(400);
    expect(sent).toHaveLength(1);
  });

  it('forwards reasoning back to the provider that issued it', async () => {
    const { gateway, sent } = withBedrock();
    await gateway.handle(codex({ model: 'ergo', input: 'hi' }));
    const res = await gateway.handle(
      codex({ model: 'ergo', input: reasoningInput }),
    );
    expect(res.status).toBe(200);
    expect(sent[1].body).toContain('gAAAA-secret');
  });
});

describe('encrypted reasoning with an unknown origin (Task 61.1)', () => {
  // Owner decision 2026-12-11: with both OpenAI and Bedrock usable and no
  // known origin, the reasoning is stripped and declared, not refused and
  // not forwarded on a guess.
  const reasoningInput = [
    { type: 'reasoning', encrypted_content: 'gAAAA-secret', summary: [] },
    { type: 'message', role: 'user', content: 'next' },
  ];

  it('strips it when Bedrock is usable too', async () => {
    const { gateway, sent } = harness(ok, {
      registry: buildProviderRegistry({
        env: { ...env, AWS_BEARER_TOKEN_BEDROCK: 'ABSK-test-key' },
      }),
    });
    for (const model of ['ergo', 'gpt-5-nano']) {
      const res = await gateway.handle(
        responses({ model, input: reasoningInput }),
      );
      expect(res.status).toBe(200);
      expect(res.headers['x-aipp-transform']).toContain('reasoning');
    }
    expect(sent).toHaveLength(2);
    for (const s of sent) expect(s.body).not.toContain('gAAAA-secret');
  });

  it('forwards it as sent when OpenAI is the only issuer', async () => {
    const { gateway, sent } = harness(ok);
    const res = await gateway.handle(
      responses({ model: 'gpt-5-nano', input: reasoningInput }),
    );
    expect(res.status).toBe(200);
    expect(sent[0].body).toContain('gAAAA-secret');
  });
});

describe('encrypted reasoning stays with the key that issued it (Task 56)', () => {
  // Review L1: a same-model retry after a connection failure runs on the
  // operator's configured key, while the turn that issued the reasoning ran
  // on the client's own key (another OpenAI organization). The guard
  // compared provider and account only.
  const reasoningInput = [
    { type: 'reasoning', encrypted_content: 'gAAAA-client-org', summary: [] },
    { type: 'message', role: 'user', content: 'next' },
  ];
  const clientTurn = (input: unknown): GatewayRequest => {
    const r = responses({ model: 'gpt-5-nano', input });
    return {
      ...r,
      headers: {
        ...r.headers,
        session_id: 'codex-own-key',
        authorization: 'Bearer sk-proj-client-own-key',
      },
    };
  };
  const resetOnSecond = (_req: TransportRequest, n: number) => {
    if (n === 2) {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }
    return ok();
  };

  it('does not retry it on the operator key', async () => {
    const { gateway, sent } = harness(resetOnSecond);
    expect((await gateway.handle(clientTurn('hi'))).status).toBe(200);
    const res = await gateway.handle(clientTurn(reasoningInput));
    expect(res.status).toBeGreaterThanOrEqual(500);
    // Turn 1, then turn 2 once: no retry carrying the client's reasoning.
    expect(sent).toHaveLength(2);
    for (const s of sent) {
      expect(s.headers.authorization).toContain('sk-proj-client-own-key');
    }
  });

  it('still retries a request without bound state', async () => {
    const { gateway, sent } = harness(resetOnSecond);
    await gateway.handle(clientTurn('hi'));
    const res = await gateway.handle(clientTurn('plain'));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(3);
  });
});
