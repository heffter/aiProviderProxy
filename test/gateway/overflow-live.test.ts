/**
 * Live overflow through the real gateway (Task 73, D-012 amendment of
 * 2026-12-16): a canary subscription session moves, at its start, to a keyed
 * model on aipp's own key; the subscription token never leaves Anthropic.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../../src/gateway/server.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import type { PriceSource } from '../../src/ops/pricing/store.js';
import type { PriceSnapshot } from '../../src/ops/pricing/snapshot.js';
import { SubscriptionWindowTracker } from '../../src/ops/subscription/windows.js';
import {
  OverflowDecisionStore,
  OverflowSpend,
} from '../../src/routing/overflow.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';

const OAT = 'sk-ant-oat01-subscription-token';
const per = (i: number, o: number) => ({ input: i / 1e6, output: o / 1e6 });

const snapshot: PriceSnapshot = {
  schemaVersion: 1,
  source: 'tokemetry',
  fetchedAt: '2026-12-11T00:00:00Z',
  expiresAt: '2099-01-01T00:00:00Z',
  activeOn: '2026-12-11',
  models: {
    'anthropic/claude-opus-5-5': per(4, 20),
    'openai/gpt-5-mini': per(0.25, 2),
  },
};
const pricing: PriceSource = {
  current: () => snapshot,
  stats: () => ({}) as ReturnType<PriceSource['stats']>,
  refreshIfExpired: () => undefined,
};

/** The 5h window is exhausted: the subscription is priced out. */
const EXHAUSTED = {
  'anthropic-ratelimit-unified-5h-utilization': '1.0',
  'anthropic-ratelimit-unified-5h-status': 'rejected',
};

const anthropicBody = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});
const chatBody = JSON.stringify({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-5-mini',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'ok from openai' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-overflow-live-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(
  tweak: (c: ReturnType<typeof defaultConfig>) => void = () => undefined,
  spentUsd = 0,
  env: Record<string, string> = { OPENAI_API_KEY: 'sk-openai' },
  more: {
    /** Worst-case cost of every overflow hop, for its reservation. */
    estimateUsd?: number;
    /** Upstream answers wait for this. */
    gate?: Promise<void>;
  } = {},
) {
  const config = attestNoTraining(defaultConfig());
  config.routing.dynamic.mode = 'live';
  config.routing.dynamic.canaryPercent = 100;
  // Task 109: gpt-5-mini stands in for "a cheap keyed model" here. It is no
  // longer in the shipped catalogue, so the test declares it, the way an
  // owner would in models.catalogue.overrides.
  config.models.catalogue.overrides.push({
    provider: 'openai',
    id: 'gpt-5-mini',
    capabilities: {
      tools: 'supported',
      vision: 'supported',
      reasoning: 'supported',
    },
  });
  tweak(config);
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    await more.gate;
    const openai = req.url.includes('openai.com');
    // Only the plan's responses carry the exhausted window reading.
    const onPlan = carriesToken(req);
    return {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...(onPlan ? EXHAUSTED : {}),
      },
      body: openai ? chatBody : anthropicBody,
    };
  };
  const decisions = new OverflowDecisionStore({
    file: join(dir, 'dynamic-live.jsonl'),
  });
  const spend = new OverflowSpend({
    price: (e) => e.costEstimateUsd,
    ...(more.estimateUsd !== undefined
      ? { estimate: () => more.estimateUsd }
      : {}),
  });
  if (spentUsd > 0) {
    spend.record({
      provider: 'openai',
      costEstimateUsd: spentUsd,
      routing: {
        attemptIndex: 0,
        fallbackTrigger: 'overflow',
        credentialClass: 'configured',
      },
    } as unknown as CanonicalUsageEvent);
  }
  // As composed in production: the tracker hears every final event.
  const sinks = new EventSinkRegistry();
  sinks.register(spend);
  const gateway = createGateway({
    config,
    sinks,
    // OpenAI has a key, Google does not: only OpenAI models are candidates.
    registry: buildProviderRegistry({
      env: env as NodeJS.ProcessEnv,
      providers: config.providers as Record<string, never>,
    }),
    transport,
    pricing,
    subscriptionWindows: new SubscriptionWindowTracker({ thresholds: [80] }),
    overflowDecisions: decisions,
    overflowSpend: spend,
    sleep: async () => undefined,
  });
  const send = (
    session: string | undefined,
    opts: {
      maxTokens?: number;
      auth?: Record<string, string>;
      messages?: unknown[];
      /** Further request headers. */
      headers?: Record<string, string>;
    } = {},
  ) =>
    gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        ...(opts.auth ?? { authorization: `Bearer ${OAT}` }),
        ...(session ? { 'x-claude-code-session-id': session } : {}),
        ...opts.headers,
      },
      body: JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: opts.maxTokens ?? 1024,
        tools: [{ name: 'Edit', input_schema: { type: 'object' } }],
        messages: opts.messages ?? [
          { role: 'user', content: 'fix the typo in README' },
        ],
      }),
    });
  /** Prime the window reading, as a first response on the plan would. */
  const warm = () => send('warm', { maxTokens: 1 });
  return { send, sent, decisions, warm, spend, sinks };
}

/** Whether any header value of a sent request carries the subscription token. */
const carriesToken = (r: TransportRequest): boolean =>
  Object.values(r.headers).some((v) => v.includes(OAT));

describe('x-aipp-dynamic: shadow (Task 119)', () => {
  it('keeps a session that would be moved on the plan', async () => {
    const { send, sent, decisions, warm } = setup();
    await warm();
    const res = await send('held', { headers: { 'x-aipp-dynamic': 'shadow' } });
    expect(res.status).toBe(200);
    expect((sent.at(-1) as TransportRequest).url).toContain('anthropic.com');
    expect(carriesToken(sent.at(-1) as TransportRequest)).toBe(true);
    expect(res.headers['x-aipp-overflow']).toBeUndefined();
    expect(res.headers['x-aipp-overrides']).toBe(
      'dynamic=shadow; scope=request',
    );
    // No decision was taken for the session: without the header it moves.
    expect(decisions.get('held', 'anthropic/claude-opus-5-5')).toBeUndefined();
    const moved = await send('held');
    expect(moved.headers['x-aipp-overflow']).toBe('openai/gpt-5-mini');
  });
});

describe('live overflow (Task 73)', () => {
  it('moves a canary session off an exhausted subscription onto the configured key', async () => {
    const { send, sent, decisions, warm } = setup();
    await warm();
    const res = await send('s1');
    expect(res.status).toBe(200);
    const last = sent.at(-1) as TransportRequest;
    expect(last.url).toContain('api.openai.com');
    expect(JSON.parse(last.body ?? '{}').model).toBe('gpt-5-mini');
    // D-012: the token went to Anthropic only, never to the overflow hop.
    expect(carriesToken(last)).toBe(false);
    expect(last.headers.authorization).toBe('Bearer sk-openai');
    expect(
      sent.filter(carriesToken).every((r) => r.url.includes('anthropic.com')),
    ).toBe(true);
    expect(res.headers['x-aipp-overflow']).toBe('openai/gpt-5-mini');
    expect(res.headers['x-aipp-original-model']).toBe('claude-opus-5-5');
    expect(decisions.get('s1', 'anthropic/claude-opus-5-5')).toMatchObject({
      outcome: 'moved',
      choice: 'openai/gpt-5-mini',
      complexity: 'simple',
    });
  });

  it('overflows to another Anthropic model on aipp key, never the subscription token (D-012)', async () => {
    // Only Haiku is a candidate, and Anthropic has a configured key: the hop
    // is native, so only the overflow marking keeps the token off it.
    const { send, sent, decisions, warm } = setup(
      (c) => {
        c.routing.dynamic.qualityTiers = { 'openai/gpt-5-mini': null };
      },
      0,
      { ANTHROPIC_API_KEY: 'sk-ant-api03-aipp-key' },
    );
    snapshot.models['anthropic/claude-haiku-5-5'] = per(1, 5);
    try {
      await warm();
      const res = await send('s1');
      expect(res.status).toBe(200);
      expect(decisions.get('s1', 'anthropic/claude-opus-5-5')?.choice).toBe(
        'anthropic/claude-haiku-5-5',
      );
      const last = sent.at(-1) as TransportRequest;
      expect(last.url).toContain('anthropic.com');
      expect(JSON.parse(last.body ?? '{}').model).toBe('claude-haiku-5-5');
      expect(carriesToken(last)).toBe(false);
      expect(last.headers['x-api-key']).toBe('sk-ant-api03-aipp-key');
    } finally {
      delete snapshot.models['anthropic/claude-haiku-5-5'];
    }
  });

  it('keeps a moved session on its model for the rest of the session', async () => {
    const { send, sent, warm } = setup();
    await warm();
    await send('s1');
    // A later turn, now complex: the session is not re-decided.
    await send('s1', {
      messages: [
        {
          role: 'user',
          content:
            'design and implement a distributed consensus protocol with formal proofs of safety and liveness across the whole architecture',
        },
      ],
    });
    expect(sent.at(-1)?.url).toContain('api.openai.com');
  });

  it('keeps the decision across a gateway restart', async () => {
    const first = setup();
    await first.warm();
    await first.send('s1');
    const reloaded = new OverflowDecisionStore({
      file: join(dir, 'dynamic-live.jsonl'),
    });
    expect(reloaded.get('s1', 'anthropic/claude-opus-5-5')?.outcome).toBe(
      'moved',
    );
  });

  it('never moves a session outside the canary', async () => {
    const { send, sent, decisions, warm } = setup((c) => {
      c.routing.dynamic.canaryPercent = 0;
    });
    await warm();
    await send('s1');
    expect(sent.at(-1)?.url).toContain('anthropic.com');
    expect(decisions.get('s1', 'anthropic/claude-opus-5-5')?.outcome).toBe(
      'control',
    );
  });

  it('keeps a session on the subscription while the window has room', async () => {
    const { send, sent, decisions } = setup();
    await send('s1'); // no window reading yet: pressure 0
    expect(sent.at(-1)?.url).toContain('anthropic.com');
    expect(decisions.get('s1', 'anthropic/claude-opus-5-5')?.outcome).toBe(
      'stayed',
    );
  });

  it('leaves probes on the subscription and decides on the first real turn', async () => {
    const { send, sent, decisions, warm } = setup();
    await warm();
    await send('s1', { maxTokens: 1 });
    expect(sent.at(-1)?.url).toContain('anthropic.com');
    expect(decisions.get('s1', 'anthropic/claude-opus-5-5')).toBeUndefined();
    await send('s1');
    expect(sent.at(-1)?.url).toContain('api.openai.com');
  });

  it('never considers a request on an API key, only the subscription', async () => {
    const { send, sent, decisions, warm } = setup();
    await warm();
    await send('s1', { auth: { 'x-api-key': 'sk-ant-api03-client-key' } });
    expect(sent.at(-1)?.url).toContain('anthropic.com');
    expect(decisions.get('s1', 'anthropic/claude-opus-5-5')).toBeUndefined();
  });

  it('keeps new sessions on the subscription once the overflow cap is reached', async () => {
    const { send, sent, decisions, warm } = setup(undefined, 60);
    await warm();
    await send('s1');
    expect(sent.at(-1)?.url).toContain('anthropic.com');
    expect(decisions.get('s1', 'anthropic/claude-opus-5-5')).toMatchObject({
      outcome: 'cap',
      choice: 'openai/gpt-5-mini',
    });
  });

  it('refuses a moved session at the cap with a message naming it', async () => {
    const { send, sent, decisions } = setup(undefined, 61.5);
    decisions.set({
      ts: new Date().toISOString(),
      sessionId: 's1',
      requested: 'anthropic/claude-opus-5-5',
      outcome: 'moved',
      choice: 'openai/gpt-5-mini',
    });
    const res = await send('s1');
    expect(res.status).toBe(429);
    const body = JSON.parse(String(res.body)) as {
      error: { type: string; message: string };
    };
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.error.message).toContain(
      '$61.50 of the $60.00 monthly overflow cap',
    );
    expect(body.error.message).toContain('routing.dynamic.overflowMonthlyUsd');
    expect(sent).toHaveLength(0);
  });

  it('does not let requests in flight pass the cap together (Task 102)', async () => {
    // $59 booked of $60; every overflow hop may cost up to $2. Before Task
    // 102 the cap was compared with booked spend only, so both of these
    // requests saw $1 of room and both were sent.
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { send, sent, decisions, spend, sinks } = setup(
      undefined,
      59,
      undefined,
      {
        estimateUsd: 2,
        gate,
      },
    );
    for (const sessionId of ['s1', 's2']) {
      decisions.set({
        ts: new Date().toISOString(),
        sessionId,
        requested: 'anthropic/claude-opus-5-5',
        outcome: 'moved',
        choice: 'openai/gpt-5-mini',
      });
    }
    const both = [send('s1'), send('s2')];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toHaveLength(1);
    expect(spend.reserved()).toBe(2);
    open();
    const statuses = (await Promise.all(both)).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 429]);
    expect(sent).toHaveLength(1);
    await sinks.drain();
    // The finished request gave its reservation back.
    expect(spend.reserved()).toBe(0);
    const refused = (await Promise.all(both)).find((r) => r.status === 429);
    expect(String(refused?.body)).toContain('monthly overflow cap');
  });

  it('keeps a resumed session whose history only Anthropic can carry', async () => {
    const { send, sent, decisions, warm } = setup();
    await warm();
    await send('s1', {
      messages: [
        { role: 'user', content: 'fix the typo in README' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'look at it', signature: 'sig-abc' },
            { type: 'text', text: 'Looking.' },
          ],
        },
        { role: 'user', content: 'go on' },
      ],
    });
    expect(sent.at(-1)?.url).toContain('anthropic.com');
    expect(decisions.get('s1', 'anthropic/claude-opus-5-5')?.outcome).toBe(
      'guard',
    );
  });

  it('never moves anything in shadow mode', async () => {
    const { send, sent, decisions, warm } = setup((c) => {
      c.routing.dynamic.mode = 'shadow';
    });
    await warm();
    await send('s1');
    expect(sent.at(-1)?.url).toContain('anthropic.com');
    expect(decisions.all()).toEqual([]);
  });
});
