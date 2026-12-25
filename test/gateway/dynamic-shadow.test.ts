/**
 * Dynamic routing shadow mode through the real gateway (Task 68.2): one
 * record per session, the real route never changes.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  ShadowRecorder,
  type ShadowRecord,
} from '../../src/routing/dynamic-shadow.js';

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
    'openai/gpt-6-luna': per(0.25, 2),
    'openai/gone-mini': per(0.01, 0.02),
    'openai/gpt-5': per(1.25, 10),
    'google/gemini-2.5-flash': per(0.3, 2.5),
    'deepseek/deepseek-v4-flash': per(0.05, 0.2),
  },
};
const pricing: PriceSource = {
  current: () => snapshot,
  stats: () => ({}) as ReturnType<PriceSource['stats']>,
  refreshIfExpired: () => undefined,
};

const okBody = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-shadow-'));
  file = join(dir, 'dynamic-shadow.jsonl');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(
  windowHeaders: Record<string, string> = {},
  tweak: (c: ReturnType<typeof defaultConfig>) => void = () => undefined,
  extraEnv: Record<string, string> = {},
) {
  const config = attestNoTraining(defaultConfig());
  config.routing.dynamic.mode = 'shadow';
  tweak(config);
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    return {
      status: 200,
      headers: { 'content-type': 'application/json', ...windowHeaders },
      body: okBody,
    };
  };
  const recorder = new ShadowRecorder({ file });
  const gateway = createGateway({
    config,
    // OpenAI has a key, Google does not: only OpenAI models are candidates.
    registry: buildProviderRegistry({
      env: {
        OPENAI_API_KEY: 'sk-openai',
        DEEPSEEK_API_KEY: 'sk-deepseek',
        ...extraEnv,
      } as NodeJS.ProcessEnv,
      providers: config.providers as Record<string, never>,
    }),
    transport,
    pricing,
    subscriptionWindows: new SubscriptionWindowTracker({ thresholds: [80] }),
    dynamicShadow: recorder,
    sleep: async () => undefined,
  });
  // The shadow log is written a moment later (Task 113): each request
  // waits for it, so `records()` below reads what the request left.
  const send = async (
    session: string | undefined,
    text = 'fix the typo in README',
    extra: Record<string, string> = {},
    /** Merged into the body; `{ tools: undefined }` sends no tool. */
    bodyExtra: Record<string, unknown> = {},
  ) => {
    const response = await gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OAT}`,
        ...(session ? { 'x-claude-code-session-id': session } : {}),
        ...extra,
      },
      body: JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 1024,
        tools: [{ name: 'Edit', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: text }],
        ...bodyExtra,
      }),
    });
    await recorder.flush();
    return response;
  };
  const records = (): ShadowRecord[] =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as ShadowRecord)
      : [];
  return { send, sent, records };
}

describe('dynamic routing shadow mode', () => {
  it('decides like live mode: per model asked for, and not on a probe (Task 146)', async () => {
    const { send, records } = setup();
    await send('s1', 'hi', {}, { max_tokens: 1 });
    expect(records()).toEqual([]);
    await send('s1', 'hi', {}, { model: 'claude-haiku-4-5' });
    await send('s1');
    await send('s1');
    expect(records().map((r) => r.requested)).toEqual([
      'anthropic/claude-haiku-4-5',
      'anthropic/claude-opus-5-5',
    ]);
  });

  it('records one decision per session and never changes the route', async () => {
    const { send, sent, records } = setup();
    expect((await send('s1')).status).toBe(200);
    await send('s1');
    await send('s2');
    expect(sent.every((r) => r.url.includes('anthropic.com'))).toBe(true);
    const recs = records();
    expect(recs.map((r) => r.sessionId)).toEqual(['s1', 's2']);
    expect(recs[0]).toMatchObject({
      surface: 'anthropic_messages',
      requested: 'anthropic/claude-opus-5-5',
      subscription: true,
      complexity: 'simple',
      stay: true,
      pressure: 0,
      reason: 'subscription window has room',
    });
  });

  it('would move simple work off an exhausted subscription to a keyed model', async () => {
    const { send, records } = setup({
      'anthropic-ratelimit-unified-5h-utilization': '1.0',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
    });
    await send('warm'); // first response delivers the readings
    await send('next');
    const rec = records().find((r) => r.sessionId === 'next');
    expect(rec).toMatchObject({
      choice: 'openai/gpt-6-luna',
      stay: false,
      pressure: null,
      window: '5h',
    });
    // Google has no key, so it was never an option.
    expect(rec?.options.some((o) => o.id.startsWith('google/'))).toBe(false);
    expect(rec?.options.at(-1)).toEqual({
      id: 'anthropic/claude-opus-5-5',
      usd: null,
    });
  });

  it('never proposes a model the catalogue does not hold (Task 109)', async () => {
    // A name in the quality table that no catalogue layer knows: it is
    // the cheapest of all and has a key, and is still not an option.
    const exhausted = {
      'anthropic-ratelimit-unified-5h-utilization': '1.0',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
    };
    const { send, records } = setup(exhausted, (c) => {
      c.routing.dynamic.qualityTiers = {
        'openai/gone-mini': {
          tier: 'fast',
          tools: true,
          vision: true,
          contextTokens: 400_000,
        },
      };
    });
    await send('warm');
    await send('next');
    const rec = records().find((r) => r.sessionId === 'next');
    expect(rec?.options.some((o) => o.id === 'openai/gone-mini')).toBe(false);
    expect(rec?.choice).not.toBe('openai/gone-mini');
    // Also for a request that needs nothing of its model: no tool, no
    // image. Being unknown is enough.
    await send('bare', 'fix the typo in README', {}, { tools: undefined });
    const bare = records().find((r) => r.sessionId === 'bare');
    expect(bare).toBeDefined();
    expect(bare?.options.some((o) => o.id === 'openai/gone-mini')).toBe(false);

    // A record that says the model takes no tools keeps it out of these
    // requests, which carry a tool. (With the
    // shipped record, which says it takes tools, others see it chosen.)
    const noTools = setup(exhausted, (c) => {
      c.models.catalogue.overrides = [
        {
          provider: 'openai',
          id: 'gpt-6-luna',
          capabilities: { tools: 'unsupported' },
        },
      ];
    });
    await noTools.send('warm');
    await noTools.send('plain');
    const plain = noTools.records().find((r) => r.sessionId === 'plain');
    expect(plain?.options.some((o) => o.id === 'openai/gpt-6-luna')).toBe(
      false,
    );
  });

  describe('the same model on another platform (Task 107)', () => {
    const exhausted = {
      'anthropic-ratelimit-unified-5h-utilization': '1.0',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
    };
    const bedrockKey = { AWS_BEARER_TOKEN_BEDROCK: 'ABSK-key' };

    it('is preferred over a cheaper model once Bedrock is set up', async () => {
      const { send, sent, records } = setup(exhausted, undefined, bedrockKey);
      await send('warm');
      await send('next');
      const rec = records().find((r) => r.sessionId === 'next');
      expect(rec).toMatchObject({
        choice: 'bedrock/us.anthropic.claude-opus-5-5',
        stay: false,
      });
      expect(rec?.reason).toContain('same model on bedrock is preferred');
      // Priced from the Anthropic card plus the regional 10 percent, so it
      // is listed after the cheaper models it was preferred to.
      const ids = rec?.options.map((o) => o.id) ?? [];
      expect(ids.indexOf('openai/gpt-6-luna')).toBeLessThan(
        ids.indexOf('bedrock/us.anthropic.claude-opus-5-5'),
      );
      // Shadow mode: nothing was sent to AWS.
      expect(sent.every((r) => r.url.includes('anthropic.com'))).toBe(true);
    });

    it('follows the configured inference profile and model map', async () => {
      const { send, records } = setup(
        exhausted,
        (c) => {
          c.providers.bedrock = {
            ...c.providers.bedrock,
            inferenceProfile: 'eu',
            models: { 'claude-opus-5-5': 'eu.anthropic.claude-opus-5-5-v9' },
          } as never;
        },
        bedrockKey,
      );
      await send('warm');
      await send('next');
      expect(records().find((r) => r.sessionId === 'next')?.choice).toBe(
        'bedrock/eu.anthropic.claude-opus-5-5-v9',
      );
    });

    it('is not offered without an AWS credential', async () => {
      const { send, records } = setup(exhausted);
      await send('warm');
      await send('next');
      const rec = records().find((r) => r.sessionId === 'next');
      expect(rec?.choice).toBe('openai/gpt-6-luna');
      expect(rec?.options.some((o) => o.id.startsWith('bedrock/'))).toBe(false);
      expect(rec?.options.some((o) => o.id.startsWith('vertex/'))).toBe(false);
    });

    it('gives way to the cheaper model when the preference is off', async () => {
      const { send, records } = setup(
        exhausted,
        (c) => {
          c.routing.dynamic.preferSameModel = false;
        },
        bedrockKey,
      );
      await send('warm');
      await send('next');
      expect(records().find((r) => r.sessionId === 'next')?.choice).toBe(
        'openai/gpt-6-luna',
      );
    });
  });

  it('records nothing without a session id', async () => {
    const { send, records } = setup();
    await send(undefined);
    expect(records()).toEqual([]);
  });

  it('offers a China-hosted model only to an allowlisted project (Task 70)', async () => {
    const { send, records } = setup(
      {
        'anthropic-ratelimit-unified-5h-utilization': '1.0',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
      },
      (c) => {
        c.routing.dynamic.qualityTiers = {
          'deepseek/deepseek-v4-flash': {
            tier: 'fast',
            tools: true,
            vision: true,
            contextTokens: 128_000,
          },
        };
        c.routing.dataRegion.projects = { oss: ['us', 'cn'] };
      },
    );
    await send('warm');
    await send('none');
    await send('oss', 'fix the typo in README', { 'x-aipp-project': 'oss' });
    const none = records().find((r) => r.sessionId === 'none');
    expect(none?.choice).toBe('openai/gpt-6-luna');
    expect(none?.options.some((o) => o.id.startsWith('deepseek/'))).toBe(false);
    const oss = records().find((r) => r.sessionId === 'oss');
    expect(oss?.choice).toBe('deepseek/deepseek-v4-flash');
  });

  it('never offers a provider without a no-training record (Task 80)', async () => {
    const { send, records } = setup(
      {
        'anthropic-ratelimit-unified-5h-utilization': '1.0',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
      },
      (c) => {
        c.routing.dynamic.qualityTiers = {
          'deepseek/deepseek-v4-flash': {
            tier: 'fast',
            tools: true,
            vision: true,
            contextTokens: 128_000,
          },
        };
        // Region allowed, but the fixture's attestation is withdrawn:
        // DeepSeek falls back to unknown, which is refused.
        c.routing.dataRegion.projects = { oss: ['us', 'cn'] };
        c.routing.contentUse = [];
      },
    );
    await send('warm');
    await send('oss', 'fix the typo in README', { 'x-aipp-project': 'oss' });
    const oss = records().find((r) => r.sessionId === 'oss');
    expect(oss?.choice).toBe('openai/gpt-6-luna');
    expect(oss?.options.some((o) => o.id.startsWith('deepseek/'))).toBe(false);
  });

  it('uses subscriptions.claude limits over the global ones (Task 77)', async () => {
    const half = { 'anthropic-ratelimit-unified-5h-utilization': '0.5' };
    const global = setup(half);
    await global.send('warm');
    await global.send('next');
    expect(global.records().find((r) => r.sessionId === 'next')?.stay).toBe(
      true,
    );
    const own = setup(half, (c) => {
      c.subscriptions.claude = { softLimit: 0.3, hardLimit: 0.5 };
    });
    // Both setups log to the same file; distinct sessions keep them apart.
    await own.send('own-warm');
    await own.send('own-next');
    expect(own.records().find((r) => r.sessionId === 'own-next')).toMatchObject(
      {
        stay: false,
        choice: 'openai/gpt-6-luna',
      },
    );
  });

  it('records what the other classifier mode makes of the request (Task 111)', async () => {
    const { send, records } = setup();
    await send('plain', 'hi', {}, { tools: undefined });
    await send(
      'agent',
      'hi',
      {},
      { thinking: { type: 'enabled', budget_tokens: 1024 } },
    );
    const plain = records().find((r) => r.sessionId === 'plain');
    expect(plain?.complexity).toBe('simple');
    expect(plain?.classifierOther).toEqual({
      mode: 'structural',
      complexity: 'simple',
      score: 0,
    });
    // The words say nothing; a tool offered and thinking asked for do.
    const agent = records().find((r) => r.sessionId === 'agent');
    expect(agent?.complexity).toBe('simple');
    expect(agent?.classifierOther).toEqual({
      mode: 'structural',
      complexity: 'moderate',
      score: 3,
    });
  });

  it('records the in-family downshift of an easy Opus session (Task 72)', async () => {
    const { send, sent, records } = setup();
    await send('easy');
    await send(
      'hard',
      'design and implement a distributed consensus protocol with formal proofs of safety and liveness across the whole architecture',
    );
    expect(sent.every((r) => r.url.includes('anthropic.com'))).toBe(true);
    expect(JSON.parse(sent[0].body ?? '{}')).toMatchObject({
      model: 'claude-opus-5-5',
    });
    const easy = records().find((r) => r.sessionId === 'easy');
    expect(easy?.downshift).toBe('anthropic/claude-haiku-5-5');
    const hard = records().find((r) => r.sessionId === 'hard');
    // Complex work stays on the requested model.
    expect(hard?.complexity).toBe('complex');
    expect(hard?.downshift).toBeUndefined();
  });
});
