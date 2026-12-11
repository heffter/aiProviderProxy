/**
 * Dynamic cheapest-adequate routing decision core (Task 68.1).
 */

import { describe, it, expect } from 'vitest';
import {
  BUILTIN_QUALITY,
  chooseDynamic,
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
const cands: Candidate[] = [
  {
    id: 'openai/gpt-5-mini',
    quality: BUILTIN_QUALITY['openai/gpt-5-mini'],
    rates: per(0.25, 2),
  },
  {
    id: 'google/gemini-2.5-pro',
    quality: BUILTIN_QUALITY['google/gemini-2.5-pro'],
    rates: per(1.25, 10),
  },
  {
    id: 'openai/gpt-5',
    quality: BUILTIN_QUALITY['openai/gpt-5'],
    rates: per(1.25, 10),
  },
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
    // 40% used halfway through the week projects to 80%: exactly the soft limit.
    expect(windowPressure(week(0.4, 3.5), LIMITS, NOW).factor).toBe(0);
  });

  it('rises with the projected end-of-window use', () => {
    // 70% used after 5 of 7 days projects to 98%: 0.9 of the way to the hard limit.
    const p = windowPressure(week(0.7, 5), LIMITS, NOW);
    expect(p.window).toBe('7d');
    expect(p.projected).toBeCloseTo(0.98, 5);
    expect(p.factor).toBeCloseTo(0.9, 5);
    // Running far ahead caps at 1.
    expect(windowPressure(week(0.7, 2), LIMITS, NOW).factor).toBe(1);
  });

  it('floors the elapsed share so a window start does not project wildly', () => {
    // 1% used one minute in: projected 1%/5% = 20%, not 10000%.
    // Without the floor, 1% one minute into a week would project to 10080%.
    expect(windowPressure(week(0.01, 1 / 1440), LIMITS, NOW).factor).toBe(0);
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
        // 7d: 60% after 5 of 7 days projects to 84%: factor 0.2.
        { window: '7d', utilization: 0.6, resetsAt: NOW + 2 * D },
        // 5h: 81% with 30 minutes left projects to 90%: factor 0.5.
        { window: '5h', utilization: 0.81, resetsAt: NOW + 30 * 60_000 },
      ],
    };
    const p = windowPressure(s, LIMITS, NOW);
    expect(p.window).toBe('5h');
    expect(p.factor).toBeCloseTo(0.5, 5);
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
