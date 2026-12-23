/**
 * Subscription-window tracker tests (Task 67). The header set is the one a
 * live subscription response carried on 2026-12-11.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SubscriptionWindowTracker,
  parseUnifiedHeaders,
  readWindowSnapshots,
  untilReset,
  windowReportLines,
  type WindowAlert,
} from '../../src/ops/subscription/windows.js';

/** Captured from a real Claude Code subscription response. */
const LIVE = {
  'anthropic-ratelimit-unified-5h-reset': '1797021600',
  'anthropic-ratelimit-unified-5h-status': 'allowed',
  'anthropic-ratelimit-unified-5h-utilization': '0.4',
  'anthropic-ratelimit-unified-7d-pace': 'fast',
  'anthropic-ratelimit-unified-7d-reset': '1797440400',
  'anthropic-ratelimit-unified-7d-status': 'allowed',
  'anthropic-ratelimit-unified-7d-utilization': '0.7',
  'anthropic-ratelimit-unified-fallback-percentage': '0.5',
  'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
  'anthropic-ratelimit-unified-overage-status': 'rejected',
  'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  'anthropic-ratelimit-unified-reset': '1797021600',
  'anthropic-ratelimit-unified-status': 'allowed',
  'content-type': 'application/json',
};

function headers(u5: number, u7: number, reset5 = '1797021600') {
  return {
    ...LIVE,
    'anthropic-ratelimit-unified-5h-utilization': String(u5),
    'anthropic-ratelimit-unified-7d-utilization': String(u7),
    'anthropic-ratelimit-unified-5h-reset': reset5,
  };
}

describe('parseUnifiedHeaders', () => {
  it('reads both windows and the overall state from a live header set', () => {
    const s = parseUnifiedHeaders(LIVE, 'acct', 1000);
    expect(s).toEqual({
      account: 'acct',
      observedAt: 1000,
      status: 'allowed',
      representativeClaim: 'five_hour',
      overageStatus: 'rejected',
      windows: [
        {
          window: '5h',
          utilization: 0.4,
          resetsAt: 1797021600000,
          status: 'allowed',
        },
        {
          window: '7d',
          utilization: 0.7,
          resetsAt: 1797440400000,
          status: 'allowed',
          pace: 'fast',
        },
      ],
    });
  });

  it('matches header names case-insensitively and takes the first of a list', () => {
    const s = parseUnifiedHeaders(
      { 'Anthropic-RateLimit-Unified-5h-Utilization': ['0.25', '0.9'] },
      'a',
      0,
    );
    expect(s?.windows).toEqual([{ window: '5h', utilization: 0.25 }]);
  });

  it('returns undefined for a response without window utilization', () => {
    expect(
      parseUnifiedHeaders(
        {
          'anthropic-ratelimit-requests-limit': '50',
          'anthropic-ratelimit-unified-overage-status': 'rejected',
          'anthropic-ratelimit-unified-status': 'allowed',
        },
        'a',
        0,
      ),
    ).toBeUndefined();
  });

  it('skips a window whose utilization is not a number', () => {
    const s = parseUnifiedHeaders(
      {
        'anthropic-ratelimit-unified-5h-utilization': 'n/a',
        'anthropic-ratelimit-unified-7d-utilization': '0.5',
        'anthropic-ratelimit-unified-7d-reset': 'soon',
      },
      'a',
      0,
    );
    expect(s?.windows).toEqual([{ window: '7d', utilization: 0.5 }]);
  });
});

describe('SubscriptionWindowTracker', () => {
  let dir: string;
  let file: string;
  let now: number;
  let alerts: WindowAlert[];
  const make = () =>
    new SubscriptionWindowTracker({
      file,
      thresholds: [80, 95],
      now: () => now,
      onThreshold: (a) => alerts.push(a),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-windows-'));
    file = join(dir, 'subscription-windows.json');
    now = 1_797_000_000_000;
    alerts = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('alerts once per window and threshold, and again after a reset', () => {
    const t = make();
    t.observe(headers(0.5, 0.85), 'acct');
    expect(alerts.map((a) => [a.window, a.threshold])).toEqual([['7d', 80]]);
    t.observe(headers(0.5, 0.86), 'acct');
    expect(alerts).toHaveLength(1);
    t.observe(headers(0.5, 0.96), 'acct');
    expect(alerts.map((a) => [a.window, a.threshold])).toEqual([
      ['7d', 80],
      ['7d', 95],
    ]);
    // The 5h window resets: a crossing in the new window is a new alert.
    t.observe(headers(0.81, 0.96), 'acct');
    t.observe(headers(0.82, 0.96, '1797039600'), 'acct');
    expect(alerts.filter((a) => a.window === '5h')).toHaveLength(2);
  });

  it('raises only the highest threshold on a first reading past both', () => {
    make().observe(headers(0.97, 0.1), 'acct');
    expect(alerts.map((a) => a.threshold)).toEqual([95]);
  });

  it('keeps accounts apart', () => {
    const t = make();
    t.observe(headers(0.9, 0.1), 'one');
    t.observe(headers(0.9, 0.1), 'two');
    expect(alerts.map((a) => a.account)).toEqual(['one', 'two']);
    expect(
      t
        .snapshots()
        .map((s) => s.account)
        .sort(),
    ).toEqual(['one', 'two']);
  });

  it('persists readings and raised alerts across a restart', async () => {
    const first = make();
    first.observe(headers(0.85, 0.1), 'acct');
    await first.flush();
    expect(readWindowSnapshots(file)[0].windows[0]).toMatchObject({
      window: '5h',
      utilization: 0.85,
    });
    alerts = [];
    const again = make();
    expect(again.snapshots()).toHaveLength(1);
    again.observe(headers(0.86, 0.1), 'acct');
    expect(alerts).toEqual([]);
  });

  it('forgets a raised alert once its window has reset', () => {
    const t = make();
    t.observe(headers(0.85, 0.1), 'acct');
    now = 1797021600000 + 1;
    // Same reset value as before, but it now lies in the past.
    t.observe(headers(0.85, 0.1), 'acct');
    expect(alerts).toHaveLength(2);
  });

  it('does not rewrite unchanged readings on every response', async () => {
    const t = new SubscriptionWindowTracker({
      file,
      thresholds: [80],
      now: () => now,
      writeIntervalMs: 60_000,
    });
    t.observe(headers(0.1, 0.2), 'acct');
    await t.flush();
    const first = readFileSync(file, 'utf8');
    now += 1000;
    t.observe(headers(0.1, 0.2), 'acct');
    await t.flush();
    expect(readFileSync(file, 'utf8')).toBe(first);
    now += 1000;
    t.observe(headers(0.15, 0.2), 'acct');
    await t.flush();
    expect(readFileSync(file, 'utf8')).not.toBe(first);
  });

  it('files a rotated token under its organization, not a new account', () => {
    const t = make();
    const org = (h: Record<string, string>) => ({
      ...h,
      'anthropic-organization-id': 'org-uuid-1',
    });
    t.observe(org(headers(0.85, 0.1)), 'token-a');
    // The OAuth token refreshed: same organization, new credential.
    t.observe(org(headers(0.86, 0.1)), 'token-b');
    expect(t.snapshots()).toHaveLength(1);
    expect(t.snapshots()[0].account).toMatch(/^[0-9a-f]{16}$/);
    expect(t.snapshots()[0].account).not.toContain('org-uuid-1');
    // One alert for the window, not one per token.
    expect(alerts.map((a) => a.threshold)).toEqual([80]);
    // Either credential finds the organization's latest reading.
    expect(t.snapshotFor('token-a')?.windows[0].utilization).toBe(0.86);
    expect(t.snapshotFor('token-b')?.windows[0].utilization).toBe(0.86);
    expect(t.snapshotFor('token-c')).toBeUndefined();
  });

  it('keeps the credential account when no organization is named', () => {
    const t = make();
    t.observe(headers(0.5, 0.1), 'acct');
    expect(t.snapshotFor('acct')?.account).toBe('acct');
  });

  it('remembers which organization a credential belongs to across a restart', async () => {
    const first = make();
    first.observe(
      { ...headers(0.5, 0.1), 'anthropic-organization-id': 'org-uuid-1' },
      'token-a',
    );
    await first.flush();
    expect(make().snapshotFor('token-a')?.windows[0].utilization).toBe(0.5);
  });

  it('never throws, even when the file cannot be written', async () => {
    const t = new SubscriptionWindowTracker({
      file: join(dir, 'missing', 'x.json'),
      thresholds: [80],
    });
    // The reading is kept in memory and returned; only the file is missing.
    // (Before Task 113 a failed write also threw the reading away.)
    expect(t.observe(headers(0.1, 0.2), 'acct')?.account).toBe('acct');
    expect(t.snapshots()).toHaveLength(1);
    await expect(t.flush()).resolves.toBeUndefined();
    expect(existsSync(join(dir, 'missing'))).toBe(false);
  });

  it('ignores a response without readings', () => {
    const t = make();
    expect(t.observe({ 'content-type': 'x' }, 'acct')).toBeUndefined();
    expect(t.snapshots()).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it('reads a corrupt file as empty', () => {
    writeFileSync(file, '{not json');
    expect(readWindowSnapshots(file)).toEqual([]);
    expect(make().snapshots()).toEqual([]);
  });
});

describe('report lines', () => {
  it('describes time to reset', () => {
    expect(untilReset(undefined, 0)).toBe('reset unknown');
    expect(untilReset(25 * 60_000, 0)).toBe('resets in 25m');
    expect(untilReset(200 * 60_000, 0)).toBe('resets in 3h 20m');
    expect(untilReset((2 * 1440 + 90) * 60_000, 0)).toBe('resets in 2d 1h');
  });

  it('marks windows at or past the lowest threshold', () => {
    const s = parseUnifiedHeaders(headers(0.4, 0.82), 'abcdef0123456789', 0);
    const lines = windowReportLines([s!], [80, 95], 1797000000000);
    expect(lines[0]).toBe('Subscription windows:');
    expect(lines[1]).toContain(
      'account abcdef01  status allowed  binding five_hour',
    );
    expect(lines[2]).toBe('    5h    40%  resets in 6h 0m');
    expect(lines[3]).toContain('82%');
    expect(lines[3]).toContain('pace fast');
    expect(lines[3]).toContain('<-- high');
  });

  it('says when nothing was read yet', () => {
    expect(windowReportLines([], [80], 0)[0]).toContain('no reading yet');
  });
});

describe('snapshots recorded from elsewhere (Task 47)', () => {
  const codex = (used: number) => ({
    account: 'codex-fp',
    provider: 'openai',
    observedAt: 1,
    windows: [{ window: '5h', utilization: used, resetsAt: 9_000_000 }],
  });

  it('records them and alerts with the provider and its own thresholds', () => {
    const alerts: WindowAlert[] = [];
    const tracker = new SubscriptionWindowTracker({
      thresholds: [50],
      providerThresholds: { openai: [90] },
      now: () => 5,
      onThreshold: (a) => alerts.push(a),
    });
    tracker.observeSnapshot(codex(0.6));
    // 60% passes the default 50 but not Codex's own 90.
    expect(alerts).toEqual([]);
    expect(tracker.snapshots()[0].provider).toBe('openai');
    tracker.observeSnapshot(codex(0.95));
    expect(alerts).toEqual([
      {
        account: 'codex-fp',
        provider: 'openai',
        window: '5h',
        threshold: 90,
        utilization: 0.95,
        resetsAt: 9_000_000,
      },
    ]);
  });

  it('keeps the default thresholds for Claude readings', () => {
    const alerts: WindowAlert[] = [];
    const tracker = new SubscriptionWindowTracker({
      thresholds: [50],
      providerThresholds: { openai: [90] },
      now: () => 5,
      onThreshold: (a) => alerts.push(a),
    });
    tracker.observeSnapshot({
      account: 'claude-fp',
      observedAt: 1,
      windows: [{ window: '5h', utilization: 0.6 }],
    });
    expect(alerts.map((a) => a.threshold)).toEqual([50]);
    expect(alerts[0].provider).toBeUndefined();
  });
});

describe('snapshot listener (Task 67.3)', () => {
  it('hands every recorded snapshot on, and survives a throwing listener', () => {
    const seen: string[] = [];
    let calls = 0;
    const tracker = new SubscriptionWindowTracker({
      thresholds: [],
      onSnapshot: (s) => {
        calls++;
        seen.push(s.account);
        if (calls === 1) {
          throw new Error('listener failed');
        }
      },
    });
    tracker.observeSnapshot({
      account: 'a',
      observedAt: 1,
      windows: [{ window: '5h', utilization: 0.1 }],
    });
    expect(tracker.observe(LIVE, 'b')?.account).toBe('b');
    expect(seen).toEqual(['a', 'b']);
    expect(tracker.snapshots()).toHaveLength(2);
  });
});
