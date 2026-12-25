/**
 * Where a subscription window is heading (Task 116).
 *
 * A reading says how much of a window is used and when it resets. From
 * that alone this module estimates how much will be used at the reset,
 * and, when that is all of it, when the window runs out.
 *
 * The estimate is the damped projection the overflow routing already
 * uses (Task 70): the rate seen so far in the window is trusted in
 * proportion to the share of the window that has passed, which gives
 * `used * (2 - elapsedShare)` at the reset. It was chosen by comparing
 * methods on the recorded window-burn log (docs/subscription-windows.md,
 * "How good the forecast is"): projecting the rate seen so far in a
 * straight line, or the rate of the last hours, was wrong by several
 * times the damped projection's error, because use comes in bursts. It
 * is still an estimate from one number, and the reports say "about".
 */

import type { WindowReading, WindowSnapshot } from './windows.js';

/**
 * How long a window is, from its label: `5h`, `7d`, and labels that add a
 * suffix to one, such as `7d_oi`. Undefined for any other label.
 */
export function windowLengthMs(window: string): number | undefined {
  const m = /^(\d+)(h|d)(?:_.*)?$/.exec(window);
  if (!m) {
    return undefined;
  }
  return Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 86_400_000);
}

/**
 * The damped projection of a window's use at its reset.
 *
 * @param utilization Fraction used now, 0..n.
 * @param elapsedShare Share of the window that has passed, 0..1.
 */
export function dampedProjection(
  utilization: number,
  elapsedShare: number,
): number {
  const share = Math.min(1, Math.max(0, elapsedShare));
  return utilization * (2 - share);
}

/**
 * What can be said about a window:
 * - `exhausted`: used up, or the provider refuses requests on it.
 * - `runs-out`: projected to be used up before it resets.
 * - `holds`: projected to reset before it is used up.
 * - `reset`: its reset time has passed since the reading, so the reading
 *   no longer describes it.
 * - `unknown`: its length or reset time is not known.
 */
export type ForecastState =
  'exhausted' | 'runs-out' | 'holds' | 'reset' | 'unknown';

/** The forecast for one window. */
export interface WindowForecast {
  window: string;
  state: ForecastState;
  /** Fraction used at the reading, 0..n. */
  utilization: number;
  resetsAt?: number;
  /** Share of the window that had passed at the reading, 0..1. */
  elapsedShare?: number;
  /** Projected fraction used at the reset. */
  projectedAtReset?: number;
  /** When the window is projected to be used up, epoch ms (`runs-out`). */
  exhaustsAt?: number;
  /**
   * Use against an even pace: 1 means the share used equals the share of
   * the window that has passed, 2 means twice that. Absent in the first
   * {@link MIN_PACE_SHARE} of a window, where it says nothing.
   */
  pace?: number;
}

/** The share of a window that must have passed before a pace is given. */
export const MIN_PACE_SHARE = 0.02;

/**
 * Forecast one window.
 *
 * @param reading The window as last read.
 * @param observedAt When it was read, epoch ms. The projection starts
 *   there, not at `now`: the reading was true then.
 * @param now Current time, epoch ms; decides whether the window has reset
 *   since the reading.
 */
export function forecastWindow(
  reading: WindowReading,
  observedAt: number,
  now: number,
): WindowForecast {
  const base = {
    window: reading.window,
    utilization: reading.utilization,
    ...(reading.resetsAt !== undefined ? { resetsAt: reading.resetsAt } : {}),
  };
  if (reading.resetsAt !== undefined && reading.resetsAt <= now) {
    return { ...base, state: 'reset' };
  }
  if (reading.status === 'rejected' || reading.utilization >= 1) {
    return { ...base, state: 'exhausted' };
  }
  const length = windowLengthMs(reading.window);
  if (length === undefined || reading.resetsAt === undefined) {
    return { ...base, state: 'unknown' };
  }
  const at = Math.min(observedAt, now);
  if (reading.resetsAt - at > length) {
    // A reset further away than the window is long: the label and the
    // reset time do not describe the same window, so nothing is projected.
    return { ...base, state: 'unknown' };
  }
  const elapsedShare = Math.min(
    1,
    Math.max(0, (length - (reading.resetsAt - at)) / length),
  );
  const projectedAtReset = dampedProjection(reading.utilization, elapsedShare);
  const pace =
    elapsedShare >= MIN_PACE_SHARE
      ? { pace: reading.utilization / elapsedShare }
      : {};
  if (projectedAtReset < 1 || reading.utilization <= 0) {
    return { ...base, state: 'holds', elapsedShare, projectedAtReset, ...pace };
  }
  // The damped projection adds `used * (1 - share)` over the rest of the
  // window, which is a rate of `used / length`. At that rate the rest of
  // the window's allowance lasts this long.
  const exhaustsAt =
    at + ((1 - reading.utilization) * length) / reading.utilization;
  return {
    ...base,
    state: 'runs-out',
    elapsedShare,
    projectedAtReset,
    exhaustsAt: Math.min(exhaustsAt, reading.resetsAt),
    ...pace,
  };
}

/** The forecasts for every window of a snapshot, in its order. */
export function forecastSnapshot(
  snapshot: WindowSnapshot,
  now: number,
): WindowForecast[] {
  return snapshot.windows.map((w) =>
    forecastWindow(w, snapshot.observedAt, now),
  );
}

/** A length of time in words, e.g. `3h 20m`, `2d 4h`, `12m`. */
export function durationText(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * The forecast in a few words for a report line, or an empty string when
 * there is nothing to add to the reading.
 */
export function forecastText(forecast: WindowForecast, now: number): string {
  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  switch (forecast.state) {
    case 'exhausted':
      return 'used up';
    case 'reset':
      return 'has reset since this reading';
    case 'runs-out':
      return (forecast.exhaustsAt ?? now) <= now
        ? 'may be used up by now'
        : `runs out in about ${durationText((forecast.exhaustsAt ?? now) - now)} at this pace`;
    case 'holds':
      return `about ${pct(forecast.projectedAtReset ?? forecast.utilization)} at reset`;
    case 'unknown':
      return '';
  }
}

/** A threshold crossing, as far as the notification text needs it. */
export interface CrossedThreshold {
  provider?: string;
  window: string;
  /** The crossed threshold, percent. */
  threshold: number;
  /** Fraction used when crossed, 0..1. */
  utilization: number;
  resetsAt?: number;
}

/**
 * The title and body of a notification about a crossed threshold: the
 * reading, when the window resets, and where it is heading.
 */
export function thresholdNotification(
  crossed: CrossedThreshold,
  now: number,
): { title: string; body: string } {
  const plan =
    crossed.provider === undefined || crossed.provider === 'anthropic'
      ? 'Claude'
      : crossed.provider;
  const percent = Math.round(crossed.utilization * 100);
  const forecast = forecastWindow(
    {
      window: crossed.window,
      utilization: crossed.utilization,
      ...(crossed.resetsAt !== undefined ? { resetsAt: crossed.resetsAt } : {}),
    },
    now,
    now,
  );
  const sentences = [
    `Past the ${crossed.threshold}% mark.`,
    ...(crossed.resetsAt !== undefined && crossed.resetsAt > now
      ? [`Resets in ${durationText(crossed.resetsAt - now)}.`]
      : []),
  ];
  if (forecast.state === 'runs-out') {
    sentences.push(
      `At this pace it runs out in about ${durationText((forecast.exhaustsAt ?? now) - now)}.`,
    );
  } else if (forecast.state === 'exhausted') {
    sentences.push('It is used up.');
  } else if (forecast.state === 'holds') {
    sentences.push(
      `Projected at about ${Math.round((forecast.projectedAtReset ?? crossed.utilization) * 100)}% at reset.`,
    );
  }
  return {
    title: `aipp: ${plan} ${crossed.window} window at ${percent}%`,
    body: sentences.join(' '),
  };
}

// --- Checking the forecast against what happened -----------------------------

/** One reading of the window-burn log, as far as the check needs it. */
export interface ForecastSample {
  ts: number;
  account: string;
  window: string;
  utilization: number;
  resetsAt?: number;
}

/** The error of one method over a set of readings. */
export interface MethodError {
  /** Readings the method was asked about. */
  readings: number;
  /** Mean absolute error, in fractions of the window (0.1 = 10 points). */
  meanError: number;
  /** The largest error. */
  maxError: number;
}

/** The result of {@link checkForecast} for one window label. */
export interface ForecastCheck {
  window: string;
  /** Window periods with a reading near the end, which is the truth. */
  periods: number;
  /** Error per method: `hold`, `linear`, `damped`. */
  methods: Record<string, MethodError>;
}

/**
 * The methods compared: the reading stays as it is (`hold`), the rate so
 * far continues (`linear`), and the damped projection this module uses.
 */
export const FORECAST_METHODS: Readonly<
  Record<string, (utilization: number, elapsedShare: number) => number>
> = {
  hold: (u) => u,
  linear: (u, share) => (share > 0 ? u / share : u),
  damped: dampedProjection,
};

/** Settings of {@link checkForecast}. */
export interface ForecastCheckOptions {
  /**
   * A period counts only when its last reading lies at or past this share
   * of the window: that reading stands for the use at the reset.
   */
  truthShare?: number;
  /** Readings later than this share of the window are not asked about. */
  latestShare?: number;
}

/** Defaults of {@link ForecastCheckOptions}. */
export const DEFAULT_TRUTH_SHARE = 0.8;
export const DEFAULT_LATEST_SHARE = 0.75;

/** Reset times within this of each other belong to the same period. */
const PERIOD_ROUNDING_MS = 600_000;

/**
 * Compare the forecast methods with what the window-burn log shows
 * happened: for each reading in the earlier part of a window, each method
 * projects the use at the reset, and the last reading before the reset is
 * the truth. Periods without a reading near their end are left out, so a
 * short log gives few periods; the count is part of the result.
 */
export function checkForecast(
  samples: readonly ForecastSample[],
  options: ForecastCheckOptions = {},
): ForecastCheck[] {
  const truthShare = options.truthShare ?? DEFAULT_TRUTH_SHARE;
  const latestShare = options.latestShare ?? DEFAULT_LATEST_SHARE;
  interface Period {
    window: string;
    length: number;
    resetsAt: number;
    readings: ForecastSample[];
  }
  const periods = new Map<string, Period>();
  for (const sample of samples) {
    const length = windowLengthMs(sample.window);
    if (length === undefined || sample.resetsAt === undefined) {
      continue;
    }
    const key = `${sample.account}|${sample.window}|${Math.round(sample.resetsAt / PERIOD_ROUNDING_MS)}`;
    let period = periods.get(key);
    if (!period) {
      period = {
        window: sample.window,
        length,
        resetsAt: sample.resetsAt,
        readings: [],
      };
      periods.set(key, period);
    }
    period.readings.push(sample);
  }
  const share = (p: Period, ts: number): number =>
    Math.min(1, Math.max(0, 1 - (p.resetsAt - ts) / p.length));
  const sums = new Map<
    string,
    {
      periods: number;
      methods: Record<string, { n: number; sum: number; max: number }>;
    }
  >();
  for (const period of periods.values()) {
    period.readings.sort((a, b) => a.ts - b.ts);
    const last = period.readings[period.readings.length - 1];
    if (share(period, last.ts) < truthShare) {
      continue;
    }
    let entry = sums.get(period.window);
    if (!entry) {
      entry = { periods: 0, methods: {} };
      sums.set(period.window, entry);
    }
    entry.periods += 1;
    for (const reading of period.readings.slice(0, -1)) {
      const elapsed = share(period, reading.ts);
      if (elapsed > latestShare) {
        continue;
      }
      for (const [name, method] of Object.entries(FORECAST_METHODS)) {
        const error = Math.abs(
          method(reading.utilization, elapsed) - last.utilization,
        );
        const m = (entry.methods[name] ??= { n: 0, sum: 0, max: 0 });
        m.n += 1;
        m.sum += error;
        m.max = Math.max(m.max, error);
      }
    }
  }
  return [...sums.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([window, entry]) => ({
      window,
      periods: entry.periods,
      methods: Object.fromEntries(
        Object.entries(entry.methods).map(([name, m]) => [
          name,
          { readings: m.n, meanError: m.sum / m.n, maxError: m.max },
        ]),
      ),
    }));
}

/** Report lines for the forecast check. */
export function forecastCheckLines(checks: readonly ForecastCheck[]): string[] {
  if (checks.length === 0) {
    return [
      'No window in the log has a reading near its end yet, so there is',
      'nothing to compare the forecast with.',
    ];
  }
  const pts = (n: number): string => `${(n * 100).toFixed(1)} points`;
  const lines = [
    'Forecast of the use at the reset, against the last reading before it.',
    'Error in points of the window (10 points: 60% forecast, 70% happened).',
  ];
  for (const check of checks) {
    lines.push(`${check.window}: ${check.periods} finished window(s)`);
    if (Object.keys(check.methods).length === 0) {
      lines.push('  no reading early enough in the window to forecast from');
    }
    for (const [name, m] of Object.entries(check.methods)) {
      lines.push(
        `  ${name.padEnd(7)} mean ${pts(m.meanError).padStart(12)}   worst ${pts(m.maxError).padStart(12)}   (${m.readings} readings)`,
      );
    }
  }
  lines.push(
    'aipp uses "damped". Few finished windows make these numbers rough.',
  );
  return lines;
}
