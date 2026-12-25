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

import { modelAllowed } from '../ops/limits/provider-limits.js';
import type { Complexity } from './complexity.js';
import type { TokenRates } from '../ops/pricing/snapshot.js';
import type { WindowSnapshot } from '../ops/subscription/windows.js';
import {
  dampedProjection,
  windowLengthMs,
} from '../ops/subscription/forecast.js';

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
  /** The score the tier was derived from, when there is one. */
  score?: number;
  /** Where the rating comes from (leaderboard, vendor tier, owner). */
  source?: string;
  /** When the source was read (YYYY-MM-DD). */
  asOf?: string;
}

/** Terminal-Bench 4.1, the one current independent board for agentic coding. */
const TB41 =
  'Terminal-Bench 4.1, tbench.ai/leaderboard, best model+agent entry';
const TB41_READ = '2026-12-12';

/**
 * The built-in ratings, keyed `provider/model` (Task 70, owner Decision 7).
 *
 * Tiers come from Terminal-Bench 4.1 scores, relative to Claude Opus 5.5
 * (65.8), because the board's confidence intervals are about +-3 points:
 * - `frontier`: within 5 points of Opus 5.5, so indistinguishable from it on
 *   this board (owner Decision 3 routes complex turns to Sonnet 5.5 or
 *   GPT-6.2 Sol, both in this band);
 * - `strong`: within 10 points;
 * - `fast`: a vendor's small tier with no independent score, rated only for
 *   simple turns until the offline replay (Task 71) measures it.
 *
 * Context windows are the vendor's (Claude) or what Codex reports for the
 * model (OpenAI, measured 2026-12-12). Models with no score and no measured
 * context (GPT-6.3 Astra, Gemini 4, Kimi, DeepSeek, GLM) are left out until
 * the owner rates them in `routing.dynamic.qualityTiers` or the replay does.
 */
export const BUILTIN_QUALITY: Readonly<Record<string, QualityEntry>> = {
  'anthropic/claude-fable-5-2': scored('frontier', 1_000_000, 65.8),
  'anthropic/claude-opus-5-5': scored('frontier', 1_000_000, 65.8),
  'anthropic/claude-sonnet-5-5': scored('frontier', 1_000_000, 63.9),
  'openai/gpt-6.2-astra': scored('frontier', 258_400, 62.1),
  'openai/gpt-6.2-sol': scored('frontier', 475_000, 61.5),
  'openai/gpt-6.1-sol': scored('frontier', 475_000, 60.9),
  'anthropic/claude-haiku-5-5': vendorFast(1_000_000),
  'openai/gpt-6-luna': vendorFast(1_050_000),
  'google/gemini-2.5-flash': vendorFast(1_048_576),
};

function scored(
  tier: QualityTier,
  contextTokens: number,
  score: number,
): QualityEntry {
  return {
    tier,
    tools: true,
    vision: true,
    contextTokens,
    score,
    source: TB41,
    asOf: TB41_READ,
  };
}

function vendorFast(contextTokens: number): QualityEntry {
  return {
    tier: 'fast',
    tools: true,
    vision: true,
    contextTokens,
    source: 'vendor small tier; no independent score (Task 71 replay)',
    asOf: TB41_READ,
  };
}

/** The quality floor a difficulty needs. */
export const QUALITY_FLOOR: Readonly<Record<Complexity, QualityTier>> = {
  simple: 'fast',
  moderate: 'strong',
  complex: 'frontier',
};

/** A difficulty whose floor tier no model is rated at. */
export interface FloorGap {
  complexity: Complexity;
  /** The tier the difficulty asks for at least. */
  floor: QualityTier;
  /** The lowest rated tier above it, which serves it instead; none at all otherwise. */
  servedBy?: QualityTier;
}

/**
 * The difficulties whose floor tier is empty in `table` (Task 111). With
 * no model rated `strong`, a moderate turn can only go to a `frontier`
 * model, so telling moderate from complex saves nothing.
 */
export function floorGaps(
  table: Readonly<Record<string, QualityEntry>>,
): FloorGap[] {
  const rated = new Set(Object.values(table).map((entry) => entry.tier));
  const gaps: FloorGap[] = [];
  for (const complexity of ['simple', 'moderate', 'complex'] as const) {
    const floor = QUALITY_FLOOR[complexity];
    if (rated.has(floor)) {
      continue;
    }
    const servedBy = QUALITY_TIERS.slice(QUALITY_TIERS.indexOf(floor) + 1).find(
      (tier) => rated.has(tier),
    );
    gaps.push({ complexity, floor, ...(servedBy ? { servedBy } : {}) });
  }
  return gaps;
}

/** Whether `tier` meets `floor`. */
export function meetsFloor(tier: QualityTier, floor: QualityTier): boolean {
  return QUALITY_TIERS.indexOf(tier) >= QUALITY_TIERS.indexOf(floor);
}

// The length of a window from its label lives with the forecast (Task 116);
// re-exported here for the callers that had it from this module.
export { windowLengthMs };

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

/**
 * Whether a window has reset since it was read. One that names no reset time
 * has when its whole length has passed.
 */
function hasReset(
  reading: WindowSnapshot['windows'][number],
  observedAt: number,
  now: number,
): boolean {
  if (reading.resetsAt !== undefined) {
    return reading.resetsAt <= now;
  }
  const length = windowLengthMs(reading.window);
  return length !== undefined && observedAt + length <= now;
}

/** Shadow-price limits, as projected end-of-window utilization (0..1). */
export interface PressureLimits {
  softLimit: number;
  hardLimit: number;
}

/**
 * The subscription's window pressure. Each window's use is projected to its
 * reset with a damped forecast (Task 70): the linear projection at the rate
 * seen so far is trusted in proportion to the share of the window that has
 * elapsed, `projected = used + elapsedShare * (used / elapsedShare - used)`,
 * which is `used * (2 - elapsedShare)`. Early in a window a burst at most
 * doubles the reading instead of extrapolating to many windows (the linear
 * forecast read 70% after two days as 230%); late in the window the forecast
 * converges on the reading.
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
  // A window that has reset since the reading is empty again (Task 146),
  // whatever the reading said of it.
  const live = snapshot.windows.filter(
    (w) => !hasReset(w, snapshot.observedAt, now),
  );
  for (const w of live) {
    if (w.status === 'rejected' || w.utilization >= limits.hardLimit) {
      return { factor: Infinity, window: w.window, projected: w.utilization };
    }
    const length = windowLengthMs(w.window);
    let projected = w.utilization;
    if (length !== undefined && w.resetsAt !== undefined) {
      const elapsed = length - Math.max(0, w.resetsAt - now);
      const share = Math.min(1, Math.max(0, elapsed / length));
      projected = dampedProjection(w.utilization, share);
    }
    const span = limits.hardLimit - limits.softLimit;
    const factor =
      span > 0
        ? Math.min(1, Math.max(0, (projected - limits.softLimit) / span))
        : projected >= limits.hardLimit
          ? 1
          : 0;
    // The highest-pressure window wins; among equal factors (often all 0),
    // the one projected highest is reported, so the shadow log shows it.
    if (
      factor > worst.factor ||
      (factor === worst.factor && projected > (worst.projected ?? -1))
    ) {
      worst = { factor, window: w.window, projected };
    }
  }
  // The status is of the plan as a whole. Once one of the windows has reset it
  // may have been about that one, and says nothing any more.
  if (
    snapshot.status === 'rejected' &&
    live.length === snapshot.windows.length
  ) {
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
  /**
   * The requested model itself, served by another platform (Claude on
   * Bedrock or Vertex; Task 107). Preferred over a different model when
   * the session leaves the subscription.
   */
  sameModel?: boolean;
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
  /**
   * Tokens of the context window to keep free for the answer: the cap the
   * client set. Without it `outputTokens` is used.
   */
  reservedOutputTokens?: number;
  /** Expected output tokens, for the cost estimate. */
  outputTokens: number;
  /**
   * Share of the input a warm model reads from its prompt cache (0..1). The
   * owner's week of 2026-12-04 measured 0.978.
   */
  cachedShare: number;
  /**
   * Turns the session is expected to last from this decision on, over which
   * a model switch's one-time cache rewrite is spread (measured mean: 14).
   */
  sessionTurns: number;
}

/** One priced option in a decision. */
export interface PricedOption {
  id: string;
  tier?: QualityTier;
  /** Estimated cost of this request on it, USD (shadow cost for the subscription). */
  usd: number;
  /** The requested model on another platform. */
  sameModel?: boolean;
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

/**
 * Cost per turn of serving the session on a model, prompt cache included
 * (Task 70). A warm model reads `cachedShare` of the input from its cache and
 * writes the rest; a model the session moves to must first write the whole
 * prompt once, which is spread over the session's expected turns. Rates a
 * provider does not publish fall back to its input price.
 *
 * @param warm Whether the model already holds this session's cache (the
 *   requested model does; any other candidate does not).
 */
function requestUsd(
  rates: TokenRates,
  req: DynamicRequest,
  warm: boolean,
): number | undefined {
  if (rates.input === undefined || rates.output === undefined) {
    return undefined;
  }
  const read = rates.cacheRead ?? rates.input;
  const write = rates.cacheWriteShort ?? rates.input;
  const h = Math.min(1, Math.max(0, req.cachedShare));
  const steady =
    req.inputTokens * (h * read + (1 - h) * write) +
    req.outputTokens * rates.output;
  if (warm) {
    return steady;
  }
  const turns = Math.max(1, req.sessionTurns);
  // The first turn writes the cached share too, instead of reading it.
  const rewrite = req.inputTokens * h * (write - read);
  return steady + rewrite / turns;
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
 * Owner decision of 2026-12-22 (Task 107): when the session leaves, the
 * same model on another platform comes first, a cheaper different model
 * second. So once some option beats staying, a `sameModel` candidate that
 * also beats staying is chosen even if a different model is cheaper still;
 * the model's behaviour is kept and nothing is translated. A same-model
 * candidate that costs more than staying is not chosen: then only a
 * cheaper model is worth leaving for.
 *
 * @param preferSameModel `routing.dynamic.preferSameModel`; false restores
 *   the plain cheapest-adequate choice.
 * @param requestedRates List prices of the requested model; undefined when
 *   unpriced, which keeps the request where it is.
 */
export function chooseDynamic(
  req: DynamicRequest,
  requestedRates: TokenRates | undefined,
  candidates: readonly Candidate[],
  pressure: WindowPressure,
  preferSameModel = true,
): DynamicDecision {
  const floor = QUALITY_FLOOR[req.complexity];
  const listUsd = requestedRates
    ? requestUsd(requestedRates, req, true)
    : undefined;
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
      // The window must hold the request and the answer (Task 111).
      req.inputTokens + (req.reservedOutputTokens ?? req.outputTokens) >
        q.contextTokens
    ) {
      continue;
    }
    const usd = requestUsd(c.rates, req, false);
    if (usd !== undefined) {
      options.push({
        id: c.id,
        tier: q.tier,
        usd,
        ...(c.sameModel ? { sameModel: true } : {}),
      });
    }
  }
  // Stable sort: the requested model is first, so it wins a tie.
  options.sort((a, b) => a.usd - b.usd);
  const cheapest = options[0];
  // The cheapest same-model option that beats staying, if leaving is on
  // the table at all (the sort is stable, so the first one is it).
  const twin =
    preferSameModel && cheapest.id !== req.requested
      ? options.find((o) => o.sameModel && o.usd < stayUsd)
      : undefined;
  const best = twin ?? cheapest;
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
  } else if (twin) {
    const where = req.subscription
      ? `${pressure.window ?? 'subscription'} window projected at ${Math.round((pressure.projected ?? 0) * 100)}%`
      : 'leaving the requested route';
    reason =
      `${where}: the same model on ${twin.id.slice(0, twin.id.indexOf('/'))} is preferred` +
      (cheapest.id === twin.id ? '' : ` over the cheaper ${cheapest.id}`);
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

/**
 * Subscription downshift in shadow (Task 72): the smaller Claude model an
 * easy subscription session on a large one would move to, on the same plan.
 * Complex sessions, API-key sessions and models outside `from` never move.
 */
export function downshiftOf(
  cfg: {
    mode: 'off' | 'shadow';
    from: string[];
    simple: string;
    moderate: string;
  },
  requested: string,
  subscription: boolean,
  complexity: 'simple' | 'moderate' | 'complex',
): { downshift?: string } {
  const [provider, model] = [
    requested.slice(0, requested.indexOf('/')),
    requested.slice(requested.indexOf('/') + 1),
  ];
  if (
    cfg.mode === 'off' ||
    !subscription ||
    provider !== 'anthropic' ||
    complexity === 'complex' ||
    !modelAllowed(cfg.from, model)
  ) {
    return {};
  }
  const target = complexity === 'simple' ? cfg.simple : cfg.moderate;
  return target === model ? {} : { downshift: `anthropic/${target}` };
}
