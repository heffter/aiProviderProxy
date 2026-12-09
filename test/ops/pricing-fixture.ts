/**
 * Test helpers for the Tokemetry price snapshot (Task 25). Prices are written
 * as Tokemetry rate cards (USD per single token, as decimal strings) and go
 * through the real pivot, so the tests exercise the production mapping.
 */

import {
  snapshotFromRateCards,
  type PriceSnapshot,
} from '../../src/ops/pricing/snapshot.js';
import type { PriceSource } from '../../src/ops/pricing/store.js';

/** One Tokemetry `RateCardOut` row with the base-grain defaults. */
export function rateCard(
  provider: string,
  model: string,
  unitType: string,
  perMillion: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 1,
    provider,
    native_model: model,
    unit_type: unitType,
    effective_from: '2026-01-01',
    effective_to: null,
    currency: 'USD',
    region: null,
    service_tier: null,
    mode: 'realtime',
    context_bracket: null,
    unit_price: String(perMillion / 1_000_000),
    source: 'litellm',
    priority: 0,
    override: false,
    ...over,
  };
}

/** Input and output rate cards for a model, in USD per 1M tokens. */
export function inOut(
  provider: string,
  model: string,
  inputPerM: number,
  outputPerM: number,
): Array<Record<string, unknown>> {
  return [
    rateCard(provider, model, 'input_token', inputPerM),
    rateCard(provider, model, 'output_token', outputPerM),
  ];
}

/** A snapshot built from rate cards, valid for one hour from `now`. */
export function snapshotOf(
  cards: Array<Record<string, unknown>>,
  now = new Date('2026-07-26T12:00:00.000Z'),
): PriceSnapshot {
  return snapshotFromRateCards(cards, {
    now,
    ttlMs: 3_600_000,
    activeOn: now.toISOString().slice(0, 10),
  });
}

/** A fixed price source over a snapshot (no refresh). */
export function fixedPricing(snapshot: PriceSnapshot | undefined): PriceSource {
  return {
    current: () => snapshot,
    stats: () => ({
      knownModels: snapshot ? Object.keys(snapshot.models).length : 0,
      fetchedAt: snapshot?.fetchedAt,
      expiresAt: snapshot?.expiresAt,
      stale: snapshot === undefined,
    }),
    refreshIfExpired: () => undefined,
  };
}
