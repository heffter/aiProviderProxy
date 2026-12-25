/**
 * Unit tests for the /v1/models and /v1/estimate endpoints (AIPP-8, 8.5).
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { PriceSource } from '../../src/ops/pricing/store.js';
import { fixedPricing, inOut, snapshotOf } from '../ops/pricing-fixture.js';
import {
  listModels,
  estimateChat,
  countMessagesTokens,
  countTextTokens,
  EstimateRateLimiter,
} from '../../src/gateway/openai-endpoints.js';

describe('listModels', () => {
  it('lists alias and native ids tagged with the owning provider', () => {
    const list = listModels();
    expect(list.object).toBe('list');
    const byId = new Map(list.data.map((m) => [m.id, m]));
    // A well-known alias and a native id both appear.
    expect(byId.get('gpt-4o')).toMatchObject({
      object: 'model',
      owned_by: 'openai',
    });
    expect(byId.get('sonnet')?.owned_by).toBe('anthropic');
    // Ids are unique and sorted.
    const ids = list.data.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort((a, b) => a.localeCompare(b))).toEqual(ids);
  });
});

describe('token counting and pricing', () => {
  it('counts tokens with the 4-chars heuristic plus per-message overhead', () => {
    expect(countTextTokens('')).toBe(0);
    expect(countTextTokens('abcd')).toBe(1);
    expect(countMessagesTokens([{ role: 'user', content: 'abcdefgh' }])).toBe(
      6,
    ); // 4 overhead + 2 tokens
  });
});

describe('estimateChat', () => {
  it('estimates tokens and prices them from the given price', () => {
    const est = estimateChat(
      {
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'a'.repeat(400) }],
      },
      { price: () => ({ inputPerM: 2, outputPerM: 8, source: 'tokemetry' }) },
    );
    expect(est).not.toBeNull();
    if (est) {
      expect(est.provider).toBe('openai');
      expect(est.input_tokens).toBe(104); // 4 overhead + 100
      expect(est.estimated_output_tokens).toBe(52); // 0.5x default
      expect(est.currency).toBe('USD');
      expect(est.estimated_cost_usd).toBeCloseTo(
        (104 * 2 + 52 * 8) / 1_000_000,
        9,
      );
      expect(est.pricing_source).toBe('tokemetry');
    }
  });

  it('reports an unpriced model with tokens but no cost, never a guess', () => {
    const est = estimateChat({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'a'.repeat(400) }],
    });
    expect(est?.input_tokens).toBe(104);
    expect(est?.estimated_cost_usd).toBeNull();
    expect(est?.pricing_source).toBe('unpriced');
  });

  it('honors an explicit max_tokens for the output estimate', () => {
    const est = estimateChat({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 1000,
    });
    expect(est?.estimated_output_tokens).toBe(1000);
  });

  it('returns null for an unknown model', () => {
    expect(
      estimateChat({ model: 'no-such-model-xyz', messages: [] }),
    ).toBeNull();
  });
});

describe('EstimateRateLimiter', () => {
  it('allows up to the limit then blocks within the window', () => {
    const t = 0;
    const limiter = new EstimateRateLimiter({
      limit: 3,
      windowMs: 1000,
      now: () => t,
    });
    expect(limiter.check('c').allowed).toBe(true);
    expect(limiter.check('c').allowed).toBe(true);
    expect(limiter.check('c').allowed).toBe(true);
    const blocked = limiter.check('c');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
  });

  it('resets after the window and isolates clients', () => {
    let t = 0;
    const limiter = new EstimateRateLimiter({
      limit: 1,
      windowMs: 1000,
      now: () => t,
    });
    expect(limiter.check('a').allowed).toBe(true);
    expect(limiter.check('a').allowed).toBe(false);
    expect(limiter.check('b').allowed).toBe(true); // different client
    t = 1000; // window elapsed
    expect(limiter.check('a').allowed).toBe(true);
  });
});

describe('/v1/estimate pricing source (Task 25)', () => {
  async function estimate(pricing?: PriceSource) {
    const gateway = createGateway({
      config: defaultConfig(),
      registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
      ...(pricing ? { pricing } : {}),
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/estimate',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1_000_000,
      }),
    });
    return JSON.parse(String(res.body)) as {
      estimated_cost_usd: number | null;
      pricing_source: string;
    };
  }

  it('uses the Tokemetry snapshot price when it has the model', async () => {
    // $10 per 1M output tokens and $7 per 1M input from the snapshot.
    const est = await estimate(
      fixedPricing(snapshotOf(inOut('openai', 'gpt-4o', 7, 10))),
    );
    expect(est.pricing_source).toBe('tokemetry');
    expect(est.estimated_cost_usd).toBeCloseTo(10 + (5 * 7) / 1_000_000, 6);
  });

  it('reports unpriced, with no cost, without a snapshot price (Q7)', async () => {
    for (const est of [
      await estimate(),
      await estimate(
        fixedPricing(snapshotOf(inOut('openai', 'another-model', 1, 1))),
      ),
    ]) {
      expect(est.pricing_source).toBe('unpriced');
      expect(est.estimated_cost_usd).toBeNull();
    }
  });
});
