/**
 * Dynamic cheapest-adequate routing decision core (Task 68.1).
 */

import { describe, it, expect } from 'vitest';
import {
  BUILTIN_QUALITY,
  chooseDynamic,
  downshiftOf,
  meetsFloor,
  qualityTable,
  windowLengthMs,
  windowPressure,
  type Candidate,
  type DynamicRequest,
} from '../../src/routing/dynamic.js';
import type { WindowSnapshot } from '../../src/ops/subscription/windows.js';

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse('2026-12-11T12:00:00Z');
const LIMITS = { softLimit: 0.8, hardLimit: 1.0 };

/** Rates in USD per token, from per-million list prices. */
const per = (inM: number, outM: number) => ({
  input: inM / 1e6,
  output: outM / 1e6,
});

const OPUS = per(4, 20);
const q = (tier: 'fast' | 'strong' | 'frontier') => ({
  tier,
  tools: true,
  vision: true,
  contextTokens: 1_000_000,
});
const cands: Candidate[] = [
  { id: 'openai/gpt-5-mini', quality: q('fast'), rates: per(0.25, 2) },
  { id: 'google/gemini-2.5-pro', quality: q('strong'), rates: per(1.25, 10) },
  { id: 'openai/gpt-5', quality: q('strong'), rates: per(1.25, 10) },
];

function req(over: Partial<DynamicRequest> = {}): DynamicRequest {
  return {
    complexity: 'simple',
    requested: 'anthropic/claude-opus-5-5',
    subscription: true,
    needsTools: true,
    needsVision: false,
    inputTokens: 20_000,
    outputTokens: 1_000,
    // No cache and a one-turn session: cost is the plain list price, so these
    // tests read as list-price comparisons. Cache-aware cost has its own tests.
    cachedShare: 0,
    sessionTurns: 1,
    ...over,
  };
}

/** A 7d window `elapsedDays` into its week at utilization `u`. */
function week(
  u: number,
  elapsedDays: number,
  status = 'allowed',
): WindowSnapshot {
  return {
    account: 'a',
    observedAt: NOW,
    status,
    windows: [
      {
        window: '7d',
        utilization: u,
        resetsAt: NOW + (7 - elapsedDays) * D,
        status,
      },
    ],
  };
}

describe('helpers', () => {
  it('orders tiers and parses window lengths', () => {
    expect(meetsFloor('frontier', 'strong')).toBe(true);
    expect(meetsFloor('fast', 'strong')).toBe(false);
    expect(windowLengthMs('5h')).toBe(5 * H);
    expect(windowLengthMs('7d')).toBe(7 * D);
    expect(windowLengthMs('seven_day_opus')).toBeUndefined();
  });

  it('overlays owner ratings and removes a built-in with null', () => {
    const t = qualityTable({
      'openai/gpt-6-sol': {
        tier: 'frontier',
        tools: true,
        vision: true,
        contextTokens: 1e6,
      },
      'openai/gpt-5': null,
    });
    expect(t['openai/gpt-6-sol'].tier).toBe('frontier');
    expect(t['openai/gpt-5']).toBeUndefined();
    expect(t['anthropic/claude-opus-5-5'].tier).toBe('frontier');
  });
});

describe('windowPressure', () => {
  it('is zero without a reading and while the projection stays below the soft limit', () => {
    expect(windowPressure(undefined, LIMITS, NOW).factor).toBe(0);
    // 40% used halfway through the week projects to 40% * 1.5 = 60%.
    expect(windowPressure(week(0.4, 3.5), LIMITS, NOW).factor).toBe(0);
  });

  it('rises with the projected end-of-window use', () => {
    // 70% used after 5 of 7 days projects to 70% * (2 - 5/7) = 90%: halfway
    // from the soft to the hard limit.
    const p = windowPressure(week(0.7, 5), LIMITS, NOW);
    expect(p.window).toBe('7d');
    expect(p.projected).toBeCloseTo(0.9, 5);
    expect(p.factor).toBeCloseTo(0.5, 5);
    // Running far ahead caps at 1: 70% after 2 days projects to 120%.
    expect(windowPressure(week(0.7, 2), LIMITS, NOW).factor).toBe(1);
  });

  it('damps an early burst instead of extrapolating it (Task 70)', () => {
    // 1% one minute in projects to 2%, not 10080%.
    expect(
      windowPressure(week(0.01, 1 / 1440), LIMITS, NOW).projected,
    ).toBeCloseTo(0.02, 3);
    // 30% after 1.4 of 7 days: the linear forecast said 150% (full pressure);
    // the damped one says 30% * 1.8 = 54%, below the soft limit.
    const burst = windowPressure(week(0.3, 1.4), LIMITS, NOW);
    expect(burst.projected).toBeCloseTo(0.54, 5);
    expect(burst.factor).toBe(0);
  });

  it('is infinite when a window is refused or used up', () => {
    expect(windowPressure(week(0.5, 3, 'rejected'), LIMITS, NOW).factor).toBe(
      Infinity,
    );
    expect(windowPressure(week(1, 6), LIMITS, NOW).factor).toBe(Infinity);
    const overall = { ...week(0.5, 3), status: 'rejected' };
    overall.windows[0].status = 'allowed';
    expect(windowPressure(overall, LIMITS, NOW).factor).toBe(Infinity);
  });

  it('uses the window with the highest pressure', () => {
    const s: WindowSnapshot = {
      account: 'a',
      observedAt: NOW,
      windows: [
        // 7d: 60% after 5 of 7 days projects to 77%: factor 0.
        { window: '7d', utilization: 0.6, resetsAt: NOW + 2 * D },
        // 5h: 81% with 30 minutes left projects to 81% * 1.1 = 89.1%: 0.455.
        { window: '5h', utilization: 0.81, resetsAt: NOW + 30 * 60_000 },
      ],
    };
    const p = windowPressure(s, LIMITS, NOW);
    expect(p.window).toBe('5h');
    expect(p.factor).toBeCloseTo(0.455, 5);
  });
});

describe('chooseDynamic', () => {
  it('stays on a subscription with room, whatever the difficulty', () => {
    const d = chooseDynamic(req(), OPUS, cands, { factor: 0 });
    expect(d.stay).toBe(true);
    expect(d.choice).toBe('anthropic/claude-opus-5-5');
    expect(d.reason).toBe('subscription window has room');
  });

  it('moves simple work first as the window fills', () => {
    const pressure = { factor: 0.3, window: '7d', projected: 0.86 };
    const simple = chooseDynamic(req(), OPUS, cands, pressure);
    expect(simple.choice).toBe('openai/gpt-5-mini');
    expect(simple.reason).toContain('7d window projected at 86%');
    // Moderate needs a strong model, which still costs more than the shadow price.
    const moderate = chooseDynamic(
      req({ complexity: 'moderate' }),
      OPUS,
      cands,
      pressure,
    );
    expect(moderate.stay).toBe(true);
    expect(moderate.options.map((o) => o.id)[0]).toBe(
      'anthropic/claude-opus-5-5',
    );
  });

  it('keeps complex work on the subscription until it is exhausted', () => {
    const d = chooseDynamic(req({ complexity: 'complex' }), OPUS, cands, {
      factor: 1,
      window: '7d',
      projected: 1.2,
    });
    expect(d.stay).toBe(true);
    const gone = chooseDynamic(req({ complexity: 'complex' }), OPUS, cands, {
      factor: Infinity,
      window: '7d',
    });
    expect(gone.stay).toBe(true);
    expect(gone.reason).toBe(
      'subscription 7d window exhausted and no model meets the frontier floor',
    );
  });

  it('moves moderate work to the cheapest strong model once exhausted', () => {
    const d = chooseDynamic(req({ complexity: 'moderate' }), OPUS, cands, {
      factor: Infinity,
      window: '5h',
    });
    // gemini-2.5-pro and gpt-5 tie on price; the first listed wins.
    expect(d.choice).toBe('google/gemini-2.5-pro');
    expect(d.options.at(-1)).toEqual({
      id: 'anthropic/claude-opus-5-5',
      usd: Infinity,
    });
  });

  it('compares list prices for API-key traffic', () => {
    const d = chooseDynamic(
      req({ subscription: false, complexity: 'moderate' }),
      OPUS,
      cands,
      { factor: 0 },
    );
    expect(d.choice).toBe('google/gemini-2.5-pro');
    expect(d.reason).toBe(
      'google/gemini-2.5-pro meets the strong floor for less',
    );
    const priced = d.options.find((o) => o.id === 'anthropic/claude-opus-5-5');
    expect(priced?.usd).toBeCloseTo(20_000 * 4e-6 + 1_000 * 20e-6, 10);
  });

  it('excludes models that cannot take the request', () => {
    const noTools: Candidate = {
      id: 'x/cheap',
      quality: {
        tier: 'fast',
        tools: false,
        vision: false,
        contextTokens: 8_000,
      },
      rates: per(0.01, 0.01),
    };
    const base = { subscription: false };
    expect(
      chooseDynamic(req({ ...base }), OPUS, [noTools], { factor: 0 }).stay,
    ).toBe(true);
    expect(
      chooseDynamic(req({ ...base, needsTools: false }), OPUS, [noTools], {
        factor: 0,
      }).stay,
    ).toBe(true); // 20k input > 8k context
    expect(
      chooseDynamic(
        req({ ...base, needsTools: false, inputTokens: 1000 }),
        OPUS,
        [noTools],
        { factor: 0 },
      ).choice,
    ).toBe('x/cheap');
    expect(
      chooseDynamic(
        req({
          ...base,
          needsTools: false,
          needsVision: true,
          inputTokens: 1000,
        }),
        OPUS,
        [noTools],
        { factor: 0 },
      ).stay,
    ).toBe(true);
  });

  it('stays when the requested model has no price', () => {
    const d = chooseDynamic(req(), undefined, cands, { factor: Infinity });
    expect(d.stay).toBe(true);
    expect(d.reason).toContain('no price');
  });
});

describe('cache-aware cost (Task 70)', () => {
  const sonnetApi = per(2, 10);
  const cached = { ...sonnetApi, cacheRead: 0.1e-6, cacheWriteShort: 2.5e-6 };
  const cheapNoCache: Candidate = {
    id: 'x/cheap',
    quality: q('frontier'),
    rates: per(1, 5),
  };

  it('prices a warm model at cache-read rates', () => {
    const d = chooseDynamic(
      req({
        subscription: false,
        complexity: 'complex',
        requested: 'anthropic/claude-sonnet-5-5',
        inputTokens: 100_000,
        cachedShare: 0.95,
        sessionTurns: 14,
      }),
      cached,
      [],
      { factor: 0 },
    );
    // 100k * (0.95 * 0.1 + 0.05 * 2.5) per M + 1k * 10 per M = $0.032.
    expect(d.options[0].usd).toBeCloseTo(0.032, 6);
  });

  it('keeps a session on its warm cache when a list-cheaper model has none', () => {
    const d = chooseDynamic(
      req({
        subscription: false,
        complexity: 'complex',
        requested: 'anthropic/claude-sonnet-5-5',
        inputTokens: 100_000,
        cachedShare: 0.95,
        sessionTurns: 14,
      }),
      cached,
      [cheapNoCache],
      { factor: 0 },
    );
    // List price alone would move: $0.105 per turn on x/cheap vs $0.21.
    // With the cache, Sonnet costs $0.032 per turn and x/cheap $0.105.
    expect(d.stay).toBe(true);
  });

  it('charges a switch the one-time rewrite, spread over the session', () => {
    const cheapCached: Candidate = {
      id: 'x/cached',
      quality: q('frontier'),
      rates: { ...per(1, 5), cacheRead: 0.05e-6, cacheWriteShort: 1.25e-6 },
    };
    const ask = (sessionTurns: number) =>
      chooseDynamic(
        req({
          subscription: false,
          complexity: 'complex',
          requested: 'anthropic/claude-sonnet-5-5',
          inputTokens: 200_000,
          cachedShare: 0.95,
          sessionTurns,
        }),
        cached,
        [cheapCached],
        { factor: 0 },
      );
    // x/cached steady: 200k*(0.95*0.05 + 0.05*1.25)/M + 1k*5/M = $0.027;
    // its rewrite 200k*0.95*(1.25-0.05)/M = $0.228. Sonnet warm: $0.054.
    // One turn: 0.027 + 0.228 > 0.054, so stay; 14 turns: 0.027 + 0.0163 < 0.054.
    expect(ask(1).stay).toBe(true);
    expect(ask(14).choice).toBe('x/cached');
  });
});

describe('built-in tier table (Task 70)', () => {
  it('rates every built-in entry with a source and a date', () => {
    for (const [id, e] of Object.entries(BUILTIN_QUALITY)) {
      expect(e.source, id).toBeTruthy();
      expect(e.asOf, id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('puts the models owner Decision 3 uses for complex turns in frontier', () => {
    expect(BUILTIN_QUALITY['anthropic/claude-sonnet-5-5'].tier).toBe(
      'frontier',
    );
    expect(BUILTIN_QUALITY['openai/gpt-6.2-sol'].tier).toBe('frontier');
    expect(BUILTIN_QUALITY['anthropic/claude-haiku-5-5'].tier).toBe('fast');
  });

  it('derives frontier from Terminal-Bench 4.1 within 5 points of Opus 5.5', () => {
    const opus = BUILTIN_QUALITY['anthropic/claude-opus-5-5'].score ?? 0;
    for (const [id, e] of Object.entries(BUILTIN_QUALITY)) {
      if (e.score !== undefined) {
        expect(e.tier, id).toBe(opus - e.score <= 5 ? 'frontier' : 'strong');
      }
    }
  });
});

describe('subscription downshift (Task 72)', () => {
  const cfg = {
    mode: 'shadow' as const,
    from: ['claude-opus-*', 'claude-fable-*'],
    simple: 'claude-haiku-5-5',
    moderate: 'claude-sonnet-5-5',
  };
  const opus = 'anthropic/claude-opus-5-5';

  it('moves easy subscription sessions on a large model down in family', () => {
    expect(downshiftOf(cfg, opus, true, 'simple')).toEqual({
      downshift: 'anthropic/claude-haiku-5-5',
    });
    expect(
      downshiftOf(cfg, 'anthropic/claude-fable-5-2', true, 'moderate'),
    ).toEqual({ downshift: 'anthropic/claude-sonnet-5-5' });
  });

  it('never moves complex, API-key, smaller or other-vendor sessions', () => {
    expect(downshiftOf(cfg, opus, true, 'complex')).toEqual({});
    expect(downshiftOf(cfg, opus, false, 'simple')).toEqual({});
    expect(
      downshiftOf(cfg, 'anthropic/claude-sonnet-5-5', true, 'simple'),
    ).toEqual({});
    expect(downshiftOf(cfg, 'openai/claude-opus-5-5', true, 'simple')).toEqual(
      {},
    );
    expect(downshiftOf({ ...cfg, mode: 'off' }, opus, true, 'simple')).toEqual(
      {},
    );
  });

  it('does not downshift a model to itself', () => {
    expect(
      downshiftOf(
        { ...cfg, from: ['claude-*'] },
        'anthropic/claude-haiku-5-5',
        true,
        'simple',
      ),
    ).toEqual({});
  });
});

describe('same model on another platform first (Task 107)', () => {
  // The requested Opus on Bedrock: the Anthropic price plus the regional
  // 10 percent, and a different, much cheaper model.
  const twin: Candidate = {
    id: 'bedrock/us.anthropic.claude-opus-5-5',
    quality: q('frontier'),
    rates: per(4.4, 22),
    sameModel: true,
  };
  const withTwin = [...cands, twin];
  const exhausted = { factor: Infinity, window: '7d' };

  it('prefers the same model over a cheaper different one when leaving', () => {
    const d = chooseDynamic(req(), OPUS, withTwin, exhausted);
    expect(d.stay).toBe(false);
    expect(d.choice).toBe(twin.id);
    expect(d.reason).toContain('same model on bedrock is preferred');
    expect(d.reason).toContain('over the cheaper openai/gpt-5-mini');
    // Every option is still listed, cheapest first.
    expect(d.options[0].id).toBe('openai/gpt-5-mini');
    expect(d.options.find((o) => o.id === twin.id)?.sameModel).toBe(true);
  });

  it('stays while the subscription window has room', () => {
    const d = chooseDynamic(req(), OPUS, withTwin, { factor: 0 });
    expect(d.stay).toBe(true);
    expect(d.choice).toBe('anthropic/claude-opus-5-5');
  });

  it('takes the cheaper model when the same model costs more than staying', () => {
    // Pressure 0.5: staying costs half the list price. The twin costs more
    // than the list price, so it is not worth leaving for; the small model
    // is.
    const d = chooseDynamic(req(), OPUS, withTwin, {
      factor: 0.5,
      window: '7d',
      projected: 0.9,
    });
    expect(d.choice).toBe('openai/gpt-5-mini');
    expect(d.reason).toContain('meets the fast floor for less');
  });

  it('takes the cheaper model when no platform is set up', () => {
    const d = chooseDynamic(req(), OPUS, cands, exhausted);
    expect(d.choice).toBe('openai/gpt-5-mini');
  });

  it('is the only way out for a complex turn no other model is rated for', () => {
    const none = chooseDynamic(
      req({ complexity: 'complex' }),
      OPUS,
      cands,
      exhausted,
    );
    expect(none.stay).toBe(true);
    const d = chooseDynamic(
      req({ complexity: 'complex' }),
      OPUS,
      withTwin,
      exhausted,
    );
    expect(d.choice).toBe(twin.id);
    expect(d.reason).not.toContain('over the cheaper');
  });

  it('picks the cheaper platform when both are set up', () => {
    const vertex: Candidate = {
      id: 'vertex/claude-opus-5-5',
      quality: q('frontier'),
      rates: per(4, 20),
      sameModel: true,
    };
    const d = chooseDynamic(req(), OPUS, [...withTwin, vertex], exhausted);
    expect(d.choice).toBe('vertex/claude-opus-5-5');
  });

  it('can be switched off', () => {
    const d = chooseDynamic(req(), OPUS, withTwin, exhausted, false);
    expect(d.choice).toBe('openai/gpt-5-mini');
  });
});
