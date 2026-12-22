/**
 * Prices for models the snapshot does not know (Task 102).
 *
 * Before, such a model reserved $0 at admission and booked nothing when it
 * settled, so traffic to it passed every budget unseen.
 */

import { describe, it, expect } from 'vitest';
import {
  combineBasis,
  DEFAULT_UNPRICED_SETTINGS,
  fallbackRates,
  mostExpensiveRates,
  priceWithFallback,
  type UnpricedSettings,
} from '../../src/ops/budget/unpriced.js';
import {
  assessLiability,
  DEFAULT_LIABILITY_SETTINGS,
  estimateLiability,
  requestedCacheWrite,
} from '../../src/ops/budget/liability.js';
import { inOut, rateCard, snapshotOf } from './pricing-fixture.js';

const M = 1_000_000;
const SNAPSHOT = snapshotOf([
  ...inOut('anthropic', 'claude-haiku-4-5', 1, 5),
  ...inOut('anthropic', 'claude-opus-4-6', 15, 75),
  // Input only: not a complete price, never a fallback source.
  rateCard('anthropic', 'half-priced', 'input_token', 500),
  ...inOut('openai', 'gpt-4o', 2.5, 10),
]);
const settings = (over: Partial<UnpricedSettings> = {}): UnpricedSettings => ({
  ...DEFAULT_UNPRICED_SETTINGS,
  ...over,
});
const usage = (over: Record<string, unknown> = {}) => ({
  provider: 'anthropic',
  model: 'claude-next',
  inputTokens: M,
  outputTokens: M,
  ...over,
});

describe('mostExpensiveRates', () => {
  it('takes the highest input and output price of the provider', () => {
    const rates = mostExpensiveRates(SNAPSHOT, 'anthropic');
    expect(rates?.input).toBeCloseTo(15 / M, 15);
    expect(rates?.output).toBeCloseTo(75 / M, 15);
  });

  it('ignores other providers and models with half a price', () => {
    const rates = mostExpensiveRates(SNAPSHOT, 'openai');
    expect(rates?.input).toBeCloseTo(2.5 / M, 15);
    // The $500 input-only card of Anthropic is not a rate to fall back on.
    expect(mostExpensiveRates(SNAPSHOT, 'anthropic')?.input).toBeLessThan(
      100 / M,
    );
  });

  it('has nothing for an unknown provider or without a snapshot', () => {
    expect(mostExpensiveRates(SNAPSHOT, 'acme')).toBeUndefined();
    expect(mostExpensiveRates(undefined, 'anthropic')).toBeUndefined();
  });
});

describe('priceWithFallback', () => {
  it('uses the snapshot price when there is one', () => {
    expect(
      priceWithFallback(SNAPSHOT, usage({ model: 'claude-haiku-4-5' })),
    ).toEqual({ usd: 6, basis: 'snapshot' });
  });

  it('prices an unknown model at the dearest rates of its provider', () => {
    const priced = priceWithFallback(SNAPSHOT, usage());
    expect(priced.basis).toBe('fallback');
    expect(priced.usd).toBeCloseTo(15 + 75, 9);
  });

  it('prefers configured rates, and needs both of them', () => {
    expect(
      priceWithFallback(
        SNAPSHOT,
        usage(),
        settings({ inputUsdPerMTok: 2, outputUsdPerMTok: 4 }),
      ).usd,
    ).toBeCloseTo(6, 9);
    // One rate alone is not a price: the provider's rates are used.
    expect(
      priceWithFallback(SNAPSHOT, usage(), settings({ inputUsdPerMTok: 2 }))
        .usd,
    ).toBeCloseTo(90, 9);
  });

  it('configured rates price a provider the snapshot does not know', () => {
    expect(
      priceWithFallback(
        undefined,
        usage({ provider: 'acme' }),
        settings({ inputUsdPerMTok: 2, outputUsdPerMTok: 4 }),
      ),
    ).toEqual({ usd: 6, basis: 'fallback' });
  });

  it('leaves it unpriced when there is nothing to fall back on', () => {
    expect(priceWithFallback(SNAPSHOT, usage({ provider: 'acme' }))).toEqual({
      usd: undefined,
      basis: 'unpriced',
    });
    expect(priceWithFallback(undefined, usage())).toEqual({
      usd: undefined,
      basis: 'unpriced',
    });
  });

  it('costs nothing on a free provider, whatever the snapshot says', () => {
    expect(priceWithFallback(SNAPSHOT, usage({ provider: 'ollama' }))).toEqual({
      usd: 0,
      basis: 'free',
    });
    // Not free any more once taken off the list.
    expect(
      priceWithFallback(
        SNAPSHOT,
        usage({ provider: 'ollama' }),
        settings({ freeProviders: [] }),
      ).basis,
    ).toBe('unpriced');
  });

  it('derives a missing cache price from the input price', () => {
    const cached = (field: string) =>
      priceWithFallback(
        SNAPSHOT,
        usage({
          model: 'claude-haiku-4-5',
          inputTokens: 0,
          outputTokens: 0,
          [field]: M,
        }),
      );
    // Haiku input is $1; the snapshot has no cache prices for it.
    expect(cached('cacheReadTokens')).toEqual({ usd: 1, basis: 'fallback' });
    expect(cached('cacheWriteShortTokens').usd).toBeCloseTo(1.25, 9);
    expect(cached('cacheWriteLongTokens').usd).toBeCloseTo(2, 9);
  });

  it('keeps a cache price the snapshot does have', () => {
    const withCache = snapshotOf([
      ...inOut('anthropic', 'claude-haiku-4-5', 1, 5),
      rateCard('anthropic', 'claude-haiku-4-5', 'cache_read_token', 0.1),
    ]);
    const rates = fallbackRates(
      withCache,
      'anthropic',
      'claude-haiku-4-5',
      settings(),
    );
    expect(rates?.cacheRead).toBeCloseTo(0.1 / M, 15);
    expect(rates?.cacheWriteLong).toBeCloseTo(2 / M, 15);
  });
});

describe('combineBasis', () => {
  it('lets the weakest part mark the whole', () => {
    expect(combineBasis('snapshot', 'fallback')).toBe('fallback');
    expect(combineBasis('fallback', 'snapshot')).toBe('fallback');
    expect(combineBasis('fallback', 'unpriced')).toBe('unpriced');
    expect(combineBasis('free', 'snapshot')).toBe('snapshot');
    expect(combineBasis('free', 'free')).toBe('free');
  });
});

describe('requestedCacheWrite', () => {
  const block = (control: unknown) => ({
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'x', cache_control: control }],
      },
    ],
  });

  it('finds no cache write in a plain request', () => {
    expect(
      requestedCacheWrite({ messages: [{ role: 'user', content: 'x' }] }),
    ).toBeUndefined();
    expect(requestedCacheWrite(undefined)).toBeUndefined();
    expect(requestedCacheWrite(block(null))).toBeUndefined();
  });

  it('tells a 5-minute write from a 1-hour one', () => {
    expect(requestedCacheWrite(block({ type: 'ephemeral' }))).toBe('short');
    expect(requestedCacheWrite(block({ type: 'ephemeral', ttl: '5m' }))).toBe(
      'short',
    );
    expect(requestedCacheWrite(block({ type: 'ephemeral', ttl: '1h' }))).toBe(
      'long',
    );
  });

  it('finds it on tools, the system prompt and the request itself', () => {
    expect(
      requestedCacheWrite({ tools: [{ name: 't', cache_control: {} }] }),
    ).toBe('short');
    expect(
      requestedCacheWrite({
        system: [{ type: 'text', text: 's', cache_control: { ttl: '1h' } }],
      }),
    ).toBe('long');
    expect(requestedCacheWrite({ cache_control: { type: 'ephemeral' } })).toBe(
      'short',
    );
  });

  it('takes the dearer kind when both are present', () => {
    expect(
      requestedCacheWrite({
        system: [{ type: 'text', text: 's', cache_control: {} }],
        tools: [{ name: 't', cache_control: { ttl: '1h' } }],
      }),
    ).toBe('long');
  });
});

describe('assessLiability', () => {
  const hop = (model: string, body: unknown) => ({
    provider: 'anthropic',
    model,
    body,
  });
  const body = { max_tokens: M, messages: [] };

  it('says where the price came from', () => {
    expect(
      assessLiability(
        SNAPSHOT,
        hop('claude-haiku-4-5', body),
        DEFAULT_LIABILITY_SETTINGS,
        settings(),
      ),
    ).toEqual({ usd: 5, basis: 'snapshot' });
    expect(
      assessLiability(
        SNAPSHOT,
        hop('claude-next', body),
        DEFAULT_LIABILITY_SETTINGS,
        settings(),
      ),
    ).toEqual({ usd: 75, basis: 'fallback' });
  });

  it('estimateLiability is the same number, with default settings', () => {
    expect(estimateLiability(SNAPSHOT, hop('claude-next', body))).toBe(75);
    expect(
      estimateLiability(SNAPSHOT, {
        provider: 'acme',
        model: 'acme-1',
        body,
      }),
    ).toBeUndefined();
  });
});
