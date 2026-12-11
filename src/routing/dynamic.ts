/**
 * Dynamic cheapest-adequate routing (Task 68).
 *
 * For a new session, the request's difficulty sets a quality floor, and the
 * cheapest model that meets it wins. A subscription is not free in this
 * comparison once its window fills: it carries a shadow price that rises
 * with the projected utilization of its 5-hour and 7-day windows, so easy
 * work leaves the subscription first and the remaining window is kept for
 * work that needs it. While the window has room the shadow price is zero and
 * the subscription always wins (its cost is already paid, and staying keeps
 * the prompt cache).
 *
 * Pure: prices, keys, readings and the clock come in as arguments.
 */

import type { Complexity } from './complexity.js';
import type { TokenRates } from '../ops/pricing/snapshot.js';
import type { WindowSnapshot } from '../ops/subscription/windows.js';

/** How capable a model is, coarsely. */
export type QualityTier = 'fast' | 'strong' | 'frontier';

/** Tier order, lowest first. */
export const QUALITY_TIERS: readonly QualityTier[] = [
  'fast',
  'strong',
  'frontier',
];

/** What a model is rated for. */
export interface QualityEntry {
  tier: QualityTier;
  /** Whether it handles tool use well enough for an agent loop. */
  tools: boolean;
  vision: boolean;
  /** Context window, tokens. */
  contextTokens: number;
}

/**
 * The built-in ratings, keyed `provider/model`. Deliberately short: it lists
 * only model families whose standing the author could vouch for when it was
 * written (2026-12). Every other model is left out, so it is never chosen,
 * until the owner rates it in `routing.dynamic.qualityTiers`. Shadow mode
 * shows which models would be picked before any traffic moves.
 */
export const BUILTIN_QUALITY: Readonly<Record<string, QualityEntry>> = {
  'anthropic/claude-fable-5-2': entry('frontier', 1_000_000),
  'anthropic/claude-opus-5-5': entry('frontier', 1_000_000),
  'anthropic/claude-sonnet-5-5': entry('strong', 1_000_000),
  'anthropic/claude-haiku-5-5': entry('fast', 1_000_000),
  'openai/gpt-5': entry('strong', 400_000),
  'openai/gpt-5-mini': entry('fast', 400_000),
  'google/gemini-2.5-pro': entry('strong', 1_048_576),
  'google/gemini-2.5-flash': entry('fast', 1_048_576),
};

function entry(tier: QualityTier, contextTokens: number): QualityEntry {
  return { tier, tools: true, vision: true, contextTokens };
}

/** The quality floor a difficulty needs. */
export const QUALITY_FLOOR: Readonly<Record<Complexity, QualityTier>> = {
  simple: 'fast',
  moderate: 'strong',
  complex: 'frontier',
};

/** Whether `tier` meets `floor`. */
export function meetsFloor(tier: QualityTier, floor: QualityTier): boolean {
  return QUALITY_TIERS.indexOf(tier) >= QUALITY_TIERS.indexOf(floor);
}

/** Window lengths by header name, ms. */
export function windowLengthMs(window: string): number | undefined {
  const m = /^(\d+)(h|d)$/.exec(window);
  if (!m) {
    return undefined;
  }
  return Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 86_400_000);
}

/** How strongly the subscription's windows argue for moving work off it. */
export interface WindowPressure {
  /**
   * 0 while every window is projected to end below the soft limit; rising to
   * 1 at the hard limit; Infinity when a window is exhausted or refused.
   */
  factor: number;
  /** The window that sets the factor, when one does. */
  window?: string;
  /** That window's projected utilization at its reset, 0..n. */
  projected?: number;
}

/** Shadow-price limits, as projected end-of-window utilization (0..1). */
export interface PressureLimits {
  softLimit: number;
  hardLimit: number;
}

/**
 * The subscription's window pressure. Each window's use is projected to its
 * reset at the rate seen so far (early in a window the elapsed share is
 * floored at 5%, so one busy minute does not project to a full window).
 *
 * @param snapshot The latest readings; undefined means no reading yet, which
 *   counts as no pressure.
 */
export function windowPressure(
  snapshot: WindowSnapshot | undefined,
  limits: PressureLimits,
  now: number,
): WindowPressure {
  if (!snapshot) {
    return { factor: 0 };
  }
  let worst: WindowPressure = { factor: 0 };
  for (const w of snapshot.windows) {
    if (w.status === 'rejected' || w.utilization >= limits.hardLimit) {
      return { factor: Infinity, window: w.window, projected: w.utilization };
    }
    const length = windowLengthMs(w.window);
    let projected = w.utilization;
    if (length !== undefined && w.resetsAt !== undefined) {
      const elapsed = length - Math.max(0, w.resetsAt - now);
      const share = Math.min(1, Math.max(0.05, elapsed / length));
      projected = w.utilization / share;
    }
    const span = limits.hardLimit - limits.softLimit;
    const factor =
      span > 0
        ? Math.min(1, Math.max(0, (projected - limits.softLimit) / span))
        : projected >= limits.hardLimit
          ? 1
          : 0;
    if (factor > worst.factor) {
      worst = { factor, window: w.window, projected };
    }
  }
  if (snapshot.status === 'rejected') {
    return { ...worst, factor: Infinity };
  }
  return worst;
}

/** A model the decision may pick. */
export interface Candidate {
  /** `provider/model`. */
  id: string;
  quality: QualityEntry;
  rates: TokenRates;
}

/** What the request needs and how big it is. */
export interface DynamicRequest {
  complexity: Complexity;
  /** `provider/model` the client asked for. */
  requested: string;
  /** Whether it would be served on the client's subscription. */
  subscription: boolean;
  needsTools: boolean;
  needsVision: boolean;
  inputTokens: number;
  /** Expected output tokens, for the cost estimate. */
  outputTokens: number;
}

/** One priced option in a decision. */
export interface PricedOption {
  id: string;
  tier?: QualityTier;
  /** Estimated cost of this request on it, USD (shadow cost for the subscription). */
  usd: number;
}

/** The outcome of a dynamic decision. */
export interface DynamicDecision {
  /** `provider/model` to serve the session on. */
  choice: string;
  /** Whether the choice is the requested model on the same credential. */
  stay: boolean;
  floor: QualityTier;
  pressure: WindowPressure;
  /** Every option considered, cheapest first. */
  options: PricedOption[];
  reason: string;
}

function requestUsd(
  rates: TokenRates,
  req: DynamicRequest,
): number | undefined {
  if (rates.input === undefined || rates.output === undefined) {
    return undefined;
  }
  return req.inputTokens * rates.input + req.outputTokens * rates.output;
}

/**
 * Pick the cheapest option that meets the request's quality floor.
 *
 * The requested model is always an option (the client asked for it). On a
 * subscription its cost is the list price times the window pressure; on an
 * API key it is the list price. Other candidates must meet the floor, the
 * request's tool and vision needs, and fit its input. A tie keeps the
 * requested model, since moving costs the prompt cache.
 *
 * @param requestedRates List prices of the requested model; undefined when
 *   unpriced, which keeps the request where it is.
 */
export function chooseDynamic(
  req: DynamicRequest,
  requestedRates: TokenRates | undefined,
  candidates: readonly Candidate[],
  pressure: WindowPressure,
): DynamicDecision {
  const floor = QUALITY_FLOOR[req.complexity];
  const listUsd = requestedRates ? requestUsd(requestedRates, req) : undefined;
  const base = { floor, pressure };
  if (listUsd === undefined) {
    return {
      ...base,
      choice: req.requested,
      stay: true,
      options: [],
      reason: 'the requested model has no price; staying',
    };
  }
  const stayUsd = req.subscription
    ? pressure.factor === Infinity
      ? Infinity
      : listUsd * pressure.factor
    : listUsd;
  const options: PricedOption[] = [{ id: req.requested, usd: stayUsd }];
  for (const c of candidates) {
    if (c.id === req.requested) {
      continue;
    }
    const q = c.quality;
    if (
      !meetsFloor(q.tier, floor) ||
      (req.needsTools && !q.tools) ||
      (req.needsVision && !q.vision) ||
      req.inputTokens > q.contextTokens
    ) {
      continue;
    }
    const usd = requestUsd(c.rates, req);
    if (usd !== undefined) {
      options.push({ id: c.id, tier: q.tier, usd });
    }
  }
  // Stable sort: the requested model is first, so it wins a tie.
  options.sort((a, b) => a.usd - b.usd);
  const best = options[0];
  const stay = best.id === req.requested;
  let reason: string;
  if (best.usd === Infinity) {
    reason = `subscription ${pressure.window ?? ''} window exhausted and no model meets the ${floor} floor`;
  } else if (stay && req.subscription) {
    reason =
      pressure.factor === 0
        ? 'subscription window has room'
        : `subscription is still cheapest at window pressure ${pressure.factor.toFixed(2)}`;
  } else if (stay) {
    reason = `no cheaper model meets the ${floor} floor`;
  } else {
    reason = req.subscription
      ? `${pressure.window ?? 'subscription'} window projected at ${Math.round((pressure.projected ?? 0) * 100)}%: ${best.id} meets the ${floor} floor for less`
      : `${best.id} meets the ${floor} floor for less`;
  }
  if (best.usd === Infinity) {
    return { ...base, choice: req.requested, stay: true, options, reason };
  }
  return { ...base, choice: best.id, stay, options, reason };
}

/**
 * The rated models, built-ins overlaid with the owner's ratings. An owner
 * entry of `null` removes a built-in rating.
 */
export function qualityTable(
  overrides: Readonly<Record<string, QualityEntry | null>> = {},
): Record<string, QualityEntry> {
  const table: Record<string, QualityEntry> = { ...BUILTIN_QUALITY };
  for (const [id, value] of Object.entries(overrides)) {
    if (value === null) {
      delete table[id];
    } else {
      table[id] = value;
    }
  }
  return table;
}
