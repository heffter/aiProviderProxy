/**
 * Local Tokemetry price snapshot (Task 25; D-013).
 *
 * Rate cards are written in Tokemetry's documented `GET /api/v2/pricing`
 * shape: a bare array, one row per unit type, `unit_price` a decimal string in
 * USD per single token.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  priceUsage,
  snapshotFromRateCards,
  PriceSnapshotError,
  isStale,
} from '../../src/ops/pricing/snapshot.js';
import {
  PriceSnapshotStore,
  fetchTokemetryPricing,
  type PricingFetch,
} from '../../src/ops/pricing/store.js';
import { uncachedInputTokens } from '../../src/lifecycle/usage-event.js';
import { inOut, rateCard, snapshotOf } from './pricing-fixture.js';

const NOW = new Date('2026-07-26T12:00:00.000Z');
const dir = mkdtempSync(join(tmpdir(), 'aipp-pricing-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('snapshotFromRateCards', () => {
  it('pivots unit rows into per-model rates per single token', () => {
    const s = snapshotOf([
      ...inOut('anthropic', 'claude-sonnet-4-5', 3, 15),
      rateCard('anthropic', 'claude-sonnet-4-5', 'cache_read_token', 0.3),
      rateCard(
        'anthropic',
        'claude-sonnet-4-5',
        'cache_write_short_token',
        3.75,
      ),
      rateCard('anthropic', 'claude-sonnet-4-5', 'cache_write_long_token', 6),
    ]);
    expect(s.models['anthropic/claude-sonnet-4-5']).toEqual({
      input: 3e-6,
      output: 15e-6,
      cacheRead: 0.3e-6,
      cacheWriteShort: 3.75e-6,
      cacheWriteLong: 6e-6,
    });
    expect(s.schemaVersion).toBe(1);
    expect(s.expiresAt).toBe('2026-07-26T13:00:00.000Z');
  });

  it('applies precedence: priority, then override, then latest date', () => {
    const s = snapshotOf([
      rateCard('openai', 'gpt-4o', 'input_token', 9),
      rateCard('openai', 'gpt-4o', 'input_token', 2.5, {
        priority: 10,
        source: 'official',
      }),
      rateCard('openai', 'gpt-4o', 'output_token', 7),
      rateCard('openai', 'gpt-4o', 'output_token', 10, { override: true }),
      rateCard('zai', 'glm-4.6', 'input_token', 1, {
        effective_from: '2025-01-01',
      }),
      rateCard('zai', 'glm-4.6', 'input_token', 0.6),
    ]);
    expect(s.models['openai/gpt-4o'].input).toBeCloseTo(2.5e-6, 15);
    expect(s.models['openai/gpt-4o'].output).toBeCloseTo(10e-6, 15);
    expect(s.models['zai/glm-4.6'].input).toBeCloseTo(0.6e-6, 15);
  });

  it('keeps only the base grain', () => {
    const s = snapshotOf([
      rateCard('openai', 'gpt-4o', 'input_token', 99, {
        service_tier: 'priority',
      }),
      rateCard('openai', 'gpt-4o', 'input_token', 99, { mode: 'batch' }),
      rateCard('openai', 'gpt-4o', 'input_token', 99, { region: 'eu' }),
      rateCard('openai', 'gpt-4o', 'input_token', 99, {
        context_bracket: '>272k',
      }),
      rateCard('openai', 'gpt-4o', 'input_token', 99, { currency: 'EUR' }),
      rateCard('openai', 'gpt-4o', 'web_search_request', 99),
      ...inOut('openai', 'base', 1, 2),
    ]);
    expect(s.models).toEqual({ 'openai/base': { input: 1e-6, output: 2e-6 } });
  });

  it('takes a list that prices nothing for a failed answer (Task 143)', async () => {
    const opts = { now: NOW, ttlMs: 1, activeOn: '2026-07-26' };
    expect(() => snapshotFromRateCards([], opts)).toThrow(/no model/);
    expect(() =>
      snapshotFromRateCards([rateCard('x', 'y', 'input_token', 1)], opts),
    ).toThrow(/no model/);
    // Good prices stay when the next answer is empty.
    const answers = [
      () => snapshotOf(inOut('openai', 'm', 1, 2)),
      () => snapshotFromRateCards([], opts),
    ];
    const store = new PriceSnapshotStore({
      now: () => NOW,
      fetchSnapshot: async () => answers.shift()!(),
    });
    await store.refresh();
    await store.refresh();
    expect(store.current()?.models['openai/m']).toBeDefined();
    expect(store.stats().lastError).toMatch(/no model/);
  });

  it.each([
    ['anthropic', 'claude-opus-5-5', 50_000],
    ['vertex', 'claude-opus-5-5', 50_000],
    ['bedrock', 'us.anthropic.claude-opus-5-5', 50_000],
    ['bedrock', 'us.amazon.ergo-1.0', 0],
    ['openai', 'gpt-5.5', 0],
  ])(
    'counts fresh input of %s %s as %i (Task 143)',
    (provider, model, fresh) => {
      expect(uncachedInputTokens(provider, model, 50_000, 100_000)).toBe(fresh);
    },
  );

  it('rejects a body that is not the documented shape', () => {
    const opts = { now: NOW, ttlMs: 1, activeOn: '2026-07-26' };
    expect(() => snapshotFromRateCards({ rows: [] }, opts)).toThrow(
      PriceSnapshotError,
    );
    expect(() => snapshotFromRateCards([{ provider: 'x' }], opts)).toThrow(
      PriceSnapshotError,
    );
    expect(() =>
      snapshotFromRateCards(
        [rateCard('x', 'y', 'input_token', 1, { unit_price: 'abc' })],
        opts,
      ),
    ).toThrow(/invalid unit_price/);
  });
});

describe('priceUsage', () => {
  const s = snapshotOf([
    ...inOut('anthropic', 'claude-haiku-4-5', 1, 5),
    rateCard('anthropic', 'claude-haiku-4-5', 'cache_read_token', 0.1),
    ...inOut('openai', 'gpt-4o', 2.5, 10),
    rateCard('openai', 'gpt-4o', 'cache_read_token', 1.25),
  ]);

  it('adds Anthropic cache reads to uncached input', () => {
    const cost = priceUsage(s, {
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
    });
    expect(cost).toBeCloseTo(1.1, 9);
  });

  it('subtracts OpenAI cached tokens from the prompt count', () => {
    // 1M prompt tokens of which 400k cached: 600k x 2.5 + 400k x 1.25.
    const cost = priceUsage(s, {
      provider: 'openai',
      model: 'gpt-4o',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 400_000,
    });
    expect(cost).toBeCloseTo(2.0, 9);
  });

  it('resolves a dated model id to its base name', () => {
    expect(
      priceUsage(s, {
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
        inputTokens: 1_000_000,
        outputTokens: 0,
      }),
    ).toBeCloseTo(1, 9);
  });

  it('is unpriced for an unknown model or an unpriced billed category', () => {
    expect(
      priceUsage(s, {
        provider: 'anthropic',
        model: 'claude-unknown',
        inputTokens: 1,
        outputTokens: 1,
      }),
    ).toBeUndefined();
    // gpt-4o has no cache-write price; a cache write makes it unpriced.
    expect(
      priceUsage(s, {
        provider: 'openai',
        model: 'gpt-4o',
        inputTokens: 1,
        outputTokens: 1,
        cacheWriteShortTokens: 5,
      }),
    ).toBeUndefined();
    expect(
      priceUsage(undefined, {
        provider: 'openai',
        model: 'gpt-4o',
        inputTokens: 1,
        outputTokens: 1,
      }),
    ).toBeUndefined();
  });
});

describe('fetchTokemetryPricing', () => {
  function fakeFetch(status: number, body: unknown) {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetch: PricingFetch = async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { status, json: async () => body };
    };
    return { fetch, calls };
  }

  it("requests today's rate cards with the bearer token", async () => {
    const { fetch, calls } = fakeFetch(200, inOut('openai', 'gpt-4o', 2.5, 10));
    const s = await fetchTokemetryPricing(
      { baseUrl: 'http://127.0.0.1:8787/', token: 'tk-read', fetch },
      { now: NOW, ttlMs: 60_000 },
    );
    expect(calls[0].url).toBe(
      'http://127.0.0.1:8787/api/v2/pricing?active_on=2026-07-26',
    );
    expect(calls[0].headers.authorization).toBe('Bearer tk-read');
    expect(s.models['openai/gpt-4o'].input).toBeCloseTo(2.5e-6, 15);
  });

  it.each([
    [401, /HTTP 401 \(token missing or invalid\)/],
    [403, /HTTP 403 \(token lacks the query:read scope\)/],
    [500, /HTTP 500$/],
  ])('reports HTTP %i actionably', async (status, message) => {
    const { fetch } = fakeFetch(status, { detail: 'x' });
    await expect(
      fetchTokemetryPricing(
        { baseUrl: 'http://t', token: 't', fetch },
        { now: NOW, ttlMs: 1 },
      ),
    ).rejects.toThrow(message);
  });
});

describe('PriceSnapshotStore', () => {
  it('persists a refreshed snapshot and loads it after a restart', async () => {
    const path = join(dir, 'persist.json');
    const first = new PriceSnapshotStore({
      path,
      now: () => NOW,
      fetchSnapshot: async () => snapshotOf(inOut('openai', 'gpt-4o', 2.5, 10)),
    });
    await first.refresh();
    expect(JSON.parse(readFileSync(path, 'utf8')).schemaVersion).toBe(1);

    const restarted = new PriceSnapshotStore({ path, now: () => NOW });
    restarted.load();
    expect(restarted.stats()).toMatchObject({ knownModels: 1, stale: false });
  });

  it('keeps the last snapshot when a refresh fails, and says why', async () => {
    let fail = false;
    const warnings: string[] = [];
    const store = new PriceSnapshotStore({
      now: () => NOW,
      warn: (m) => warnings.push(m),
      fetchSnapshot: async () => {
        if (fail) throw new Error('Tokemetry pricing returned HTTP 401');
        return snapshotOf(inOut('openai', 'gpt-4o', 2.5, 10));
      },
    });
    await store.refresh();
    fail = true;
    await store.refresh();
    expect(store.current()?.models['openai/gpt-4o']).toBeDefined();
    expect(store.stats().lastError).toMatch(/HTTP 401/);
    expect(warnings.join()).toMatch(/refresh failed/);
  });

  it('backs off after a failed refresh instead of fetching per request (Task 54.11)', async () => {
    // Tokemetry down with an expired snapshot used to mean one fetch and one
    // warning for every request, twice (admission and settlement).
    let fetches = 0;
    let clock = NOW;
    const warnings: string[] = [];
    const store = new PriceSnapshotStore({
      now: () => clock,
      warn: (m) => warnings.push(m),
      retryBaseMs: 5_000,
      retryMaxMs: 60_000,
      fetchSnapshot: async () => {
        fetches += 1;
        throw new Error('connect ECONNREFUSED');
      },
    });
    const settle = () => new Promise((r) => setImmediate(r));
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    store.refreshIfExpired();
    await settle();
    for (let i = 0; i < 10; i += 1) {
      store.refreshIfExpired(); // every request within the back-off
      await settle();
    }
    expect(fetches).toBe(1);
    expect(warnings).toHaveLength(1);
    clock = at(5_001); // first back-off elapsed: one more try
    store.refreshIfExpired();
    await settle();
    expect(fetches).toBe(2);
    clock = at(5_001 + 9_999); // the second back-off is twice as long
    store.refreshIfExpired();
    await settle();
    expect(fetches).toBe(2);
    clock = at(5_001 + 10_001);
    store.refreshIfExpired();
    await settle();
    expect(fetches).toBe(3);
  });

  it('shares one fetch between concurrent refreshes', async () => {
    let fetches = 0;
    const store = new PriceSnapshotStore({
      now: () => NOW,
      fetchSnapshot: async () => {
        fetches += 1;
        return snapshotOf([]);
      },
    });
    await Promise.all([store.refresh(), store.refresh(), store.refresh()]);
    expect(fetches).toBe(1);
  });

  it('refreshes only when missing or expired', async () => {
    let fetches = 0;
    let clock = NOW;
    const store = new PriceSnapshotStore({
      now: () => clock,
      fetchSnapshot: async () => {
        fetches += 1;
        return snapshotOf(inOut('openai', 'm', 1, 1), clock);
      },
    });
    store.refreshIfExpired();
    await store.refresh(); // joins the in-flight fetch
    store.refreshIfExpired();
    expect(fetches).toBe(1);
    clock = new Date(NOW.getTime() + 3_600_001);
    expect(isStale(store.current()!, clock)).toBe(true);
    expect(store.stats().stale).toBe(true);
    store.refreshIfExpired();
    await store.refresh();
    expect(fetches).toBe(2);
  });

  it('ignores a persisted file from another version or not JSON', () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ schemaVersion: 99 }), 'utf8');
    const warnings: string[] = [];
    const store = new PriceSnapshotStore({
      path: bad,
      warn: (m) => warnings.push(m),
    });
    store.load();
    expect(store.current()).toBeUndefined();
    writeFileSync(bad, '{', 'utf8');
    store.load();
    expect(warnings).toHaveLength(2);
    new PriceSnapshotStore({ path: join(dir, 'absent.json') }).load();
  });
});
