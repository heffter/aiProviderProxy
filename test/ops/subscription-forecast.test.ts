/** Where a subscription window is heading (Task 116). */

import { describe, it, expect } from 'vitest';
import {
  checkForecast,
  dampedProjection,
  durationText,
  forecastCheckLines,
  forecastSnapshot,
  forecastText,
  forecastWindow,
  windowLengthMs,
  type ForecastSample,
} from '../../src/ops/subscription/forecast.js';
import {
  windowReportLines,
  type WindowSnapshot,
} from '../../src/ops/subscription/windows.js';

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse('2026-12-23T12:00:00Z');

describe('windowLengthMs', () => {
  it('reads hours and days, with or without a suffix', () => {
    expect(windowLengthMs('5h')).toBe(5 * H);
    expect(windowLengthMs('7d')).toBe(7 * D);
    expect(windowLengthMs('7d_oi')).toBe(7 * D);
    expect(windowLengthMs('seven_day_opus')).toBeUndefined();
    expect(windowLengthMs('7dx')).toBeUndefined();
    expect(windowLengthMs('')).toBeUndefined();
  });
});

describe('dampedProjection', () => {
  it('doubles at the start and converges on the reading at the end', () => {
    expect(dampedProjection(0.3, 0)).toBeCloseTo(0.6);
    expect(dampedProjection(0.3, 0.5)).toBeCloseTo(0.45);
    expect(dampedProjection(0.3, 1)).toBeCloseTo(0.3);
  });

  it('keeps the share inside 0..1', () => {
    expect(dampedProjection(0.3, -1)).toBeCloseTo(0.6);
    expect(dampedProjection(0.3, 4)).toBeCloseTo(0.3);
  });
});

describe('forecastWindow', () => {
  const at = (
    window: string,
    utilization: number,
    leftMs: number,
    extra: object = {},
  ) =>
    forecastWindow(
      { window, utilization, resetsAt: NOW + leftMs, ...extra },
      NOW,
      NOW,
    );

  it('says a window holds when the projection stays under 100%', () => {
    // Half of a 5-hour window gone, 40% used: 0.4 * 1.5 = 60% at reset.
    const f = at('5h', 0.4, 2.5 * H);
    expect(f.state).toBe('holds');
    expect(f.elapsedShare).toBeCloseTo(0.5);
    expect(f.projectedAtReset).toBeCloseTo(0.6);
    expect(f.exhaustsAt).toBeUndefined();
    expect(f.pace).toBeCloseTo(0.8);
  });

  it('says when a window runs out, and when', () => {
    // 4 of 7 days gone, 91% used: 0.91 * (2 - 4/7) = 130%.
    const f = at('7d', 0.91, 3 * D);
    expect(f.state).toBe('runs-out');
    expect(f.projectedAtReset).toBeCloseTo(0.91 * (2 - 4 / 7));
    // The damped rate is used/length: 9% more takes 0.09 * 7d / 0.91.
    expect(f.exhaustsAt).toBeCloseTo(NOW + (0.09 * 7 * D) / 0.91, -3);
    expect(f.exhaustsAt).toBeLessThan(NOW + 3 * D);
  });

  it('turns from holds to runs-out exactly at 100% projected', () => {
    // Half gone: projected = used * 1.5, so 2/3 used is the boundary.
    expect(at('5h', 0.66, 2.5 * H).state).toBe('holds');
    expect(at('5h', 0.67, 2.5 * H).state).toBe('runs-out');
  });

  it('never puts the end after the reset', () => {
    const f = at('5h', 0.67, 2.5 * H);
    expect(f.exhaustsAt).toBeLessThanOrEqual(NOW + 2.5 * H);
  });

  it('calls a full or refused window exhausted', () => {
    expect(at('5h', 1, H).state).toBe('exhausted');
    expect(at('5h', 1.2, H).state).toBe('exhausted');
    expect(at('5h', 0.5, H, { status: 'rejected' }).state).toBe('exhausted');
    expect(at('5h', 0.99, 0.1 * H).state).not.toBe('exhausted');
  });

  it('says when the window has reset since the reading', () => {
    const f = forecastWindow(
      { window: '5h', utilization: 0.9, resetsAt: NOW - 1 },
      NOW - H,
      NOW,
    );
    expect(f.state).toBe('reset');
    expect(f.projectedAtReset).toBeUndefined();
    // Even a full window is only history once it has reset.
    expect(
      forecastWindow(
        { window: '5h', utilization: 1, resetsAt: NOW },
        NOW - H,
        NOW,
      ).state,
    ).toBe('reset');
  });

  it('does not guess for an unknown label or a missing reset', () => {
    expect(at('seven_day_opus', 0.5, D).state).toBe('unknown');
    expect(
      forecastWindow({ window: '5h', utilization: 0.5 }, NOW, NOW).state,
    ).toBe('unknown');
  });

  it('does not project when the reset is further away than the window is long', () => {
    expect(at('5h', 0.4, 6 * H).state).toBe('unknown');
    expect(at('5h', 0.4, 5 * H).state).toBe('holds');
  });

  it('projects from the time of the reading, not from now', () => {
    // Read an hour ago, when half the window was gone.
    const f = forecastWindow(
      { window: '5h', utilization: 0.8, resetsAt: NOW + 1.5 * H },
      NOW - H,
      NOW,
    );
    expect(f.elapsedShare).toBeCloseTo(0.5);
    expect(f.state).toBe('runs-out');
    expect(f.exhaustsAt).toBeCloseTo(NOW - H + (0.2 * 5 * H) / 0.8, -3);
  });

  it('gives no pace at the very start of a window and holds at 0%', () => {
    const start = at('7d', 0.01, 7 * D - 60_000);
    expect(start.pace).toBeUndefined();
    const zero = at('5h', 0, H);
    expect(zero.state).toBe('holds');
    expect(zero.projectedAtReset).toBe(0);
  });
});

describe('forecastText and durationText', () => {
  it('words a length of time', () => {
    expect(durationText(25 * 60_000)).toBe('25m');
    expect(durationText(200 * 60_000)).toBe('3h 20m');
    expect(durationText((2 * 1440 + 90) * 60_000)).toBe('2d 1h');
    expect(durationText(-5)).toBe('0m');
  });

  it('words each state', () => {
    const f = (state: string, extra: object = {}) =>
      forecastText(
        { window: '5h', utilization: 0.4, state, ...extra } as never,
        NOW,
      );
    expect(f('holds', { projectedAtReset: 0.6 })).toBe('about 60% at reset');
    expect(f('runs-out', { exhaustsAt: NOW + 200 * 60_000 })).toBe(
      'runs out in about 3h 20m at this pace',
    );
    expect(f('exhausted')).toBe('used up');
    expect(f('reset')).toBe('has reset since this reading');
    expect(f('unknown')).toBe('');
  });
});

describe('the quota report', () => {
  const snapshot = (windows: WindowSnapshot['windows']): WindowSnapshot => ({
    account: 'abcdef0123456789',
    observedAt: NOW,
    status: 'allowed',
    windows,
  });

  it('adds the forecast to each window and says it is an estimate', () => {
    const lines = windowReportLines(
      [
        snapshot([
          { window: '5h', utilization: 0.4, resetsAt: NOW + 2.5 * H },
          { window: '7d', utilization: 0.91, resetsAt: NOW + 3 * D },
        ]),
      ],
      [80, 95],
      NOW,
    );
    expect(lines[2]).toBe(
      '    5h    40%  resets in 2h 30m  about 60% at reset',
    );
    expect(lines[3]).toBe(
      '    7d    91%  resets in 3d 0h  runs out in about 16h 37m at this pace  <-- high',
    );
    expect(lines.at(-1)).toBe(
      '  Forecasts are estimates from the use so far in each window.',
    );
  });

  it('names a window the provider did not report', () => {
    const lines = windowReportLines(
      [snapshot([{ window: '7d', utilization: 0.2, resetsAt: NOW + 3 * D }])],
      [80],
      NOW,
    );
    expect(lines).toContain(
      "    5h      -  not in the provider's last response",
    );
    expect(lines.join('\n')).not.toMatch(/7d {6}-/);
  });

  it('does not show an old reading as the state of a window that has reset', () => {
    const lines = windowReportLines(
      [
        {
          ...snapshot([
            { window: '5h', utilization: 0.9, resetsAt: NOW - H },
            { window: '7d', utilization: 0.2, resetsAt: NOW + 3 * D },
          ]),
          observedAt: NOW - 2 * H,
        },
      ],
      [80],
      NOW,
    );
    expect(lines[2]).toContain('has reset since this reading');
    expect(lines[2]).not.toContain('resets in');
  });

  it('adds no estimate note when nothing was projected', () => {
    const lines = windowReportLines(
      [snapshot([{ window: 'seven_day_opus', utilization: 0.2 }])],
      [80],
      NOW,
    );
    expect(lines.join('\n')).not.toContain('Forecasts are estimates');
  });
});

describe('forecastSnapshot', () => {
  it('forecasts every window in order', () => {
    const f = forecastSnapshot(
      {
        account: 'a',
        observedAt: NOW,
        windows: [
          { window: '5h', utilization: 0.4, resetsAt: NOW + 2.5 * H },
          { window: '7d', utilization: 0.91, resetsAt: NOW + 3 * D },
        ],
      },
      NOW,
    );
    expect(f.map((x) => [x.window, x.state])).toEqual([
      ['5h', 'holds'],
      ['7d', 'runs-out'],
    ]);
  });
});

describe('checkForecast', () => {
  const reset = NOW + 5 * H;
  const sample = (hoursIn: number, utilization: number): ForecastSample => ({
    ts: NOW + hoursIn * H,
    account: 'a',
    window: '5h',
    utilization,
    resetsAt: reset,
  });

  it('measures each method against the last reading before the reset', () => {
    // 20% after 1 h, 30% after 2.5 h, 40% at 4.5 h (the truth).
    const [check] = checkForecast([
      sample(1, 0.2),
      sample(2.5, 0.3),
      sample(4.5, 0.4),
    ]);
    expect(check.window).toBe('5h');
    expect(check.periods).toBe(1);
    expect(check.methods.hold.readings).toBe(2);
    // hold: |0.2-0.4| and |0.3-0.4|.
    expect(check.methods.hold.meanError).toBeCloseTo(0.15);
    expect(check.methods.hold.maxError).toBeCloseTo(0.2);
    // linear: 0.2/0.2 = 1.0 and 0.3/0.5 = 0.6.
    expect(check.methods.linear.meanError).toBeCloseTo((0.6 + 0.2) / 2);
    // damped: 0.2*1.8 = 0.36 and 0.3*1.5 = 0.45.
    expect(check.methods.damped.meanError).toBeCloseTo((0.04 + 0.05) / 2);
    expect(check.methods.damped.maxError).toBeCloseTo(0.05);
  });

  it('leaves out a window with no reading near its end', () => {
    expect(checkForecast([sample(1, 0.2), sample(2, 0.3)])).toEqual([]);
  });

  it('does not ask about readings late in the window', () => {
    const [check] = checkForecast([
      sample(1, 0.2),
      sample(4, 0.35), // 80% in: too late to be a forecast
      sample(4.5, 0.4),
    ]);
    expect(check.methods.hold.readings).toBe(1);
  });

  it('keeps accounts and windows apart and joins reset times that jitter', () => {
    const checks = checkForecast([
      sample(1, 0.2),
      { ...sample(4.5, 0.4), resetsAt: reset + 2000 },
      { ...sample(1, 0.5), account: 'b' },
      { ...sample(4.6, 0.9), account: 'b' },
      { ...sample(1, 0.1), window: 'odd' },
    ]);
    expect(checks).toHaveLength(1);
    expect(checks[0].periods).toBe(2);
    expect(checks[0].methods.hold.readings).toBe(2);
  });

  it('honours its settings', () => {
    const samples = [sample(1, 0.2), sample(3, 0.3)];
    expect(checkForecast(samples)).toEqual([]);
    expect(checkForecast(samples, { truthShare: 0.6 })[0].periods).toBe(1);
    expect(
      checkForecast([sample(1, 0.2), sample(2.5, 0.3), sample(4.5, 0.4)], {
        latestShare: 0.3,
      })[0].methods.hold.readings,
    ).toBe(1);
  });
});

describe('forecastCheckLines', () => {
  it('says when there is nothing to compare', () => {
    expect(forecastCheckLines([]).join(' ')).toContain('nothing to compare');
  });

  it('says when a finished window had no early reading', () => {
    expect(
      forecastCheckLines([{ window: '7d', periods: 1, methods: {} }]),
    ).toContain('  no reading early enough in the window to forecast from');
  });

  it('prints the error of each method in points', () => {
    const lines = forecastCheckLines([
      {
        window: '5h',
        periods: 3,
        methods: {
          damped: { readings: 12, meanError: 0.082, maxError: 0.2 },
        },
      },
    ]);
    expect(lines).toContain('5h: 3 finished window(s)');
    expect(lines.join('\n')).toMatch(
      /damped {2}mean {3}8\.2 points {3}worst {2}20\.0 points {3}\(12 readings\)/,
    );
  });
});
