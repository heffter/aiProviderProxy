/** Prompt-cache health per session (Task 118): the rules, on token counts. */

import { describe, it, expect } from 'vitest';
import {
  CACHE_LONG_TTL_MS,
  CACHE_SHORT_TTL_MS,
  CacheHealthTracker,
  cacheAlertText,
  cacheHealthLines,
  cacheHealthReports,
  cacheObservation,
  likelyCause,
  promptShape,
  promptTokens,
  type CacheHealthSettings,
  type CacheObservation,
} from '../../src/ops/cache-health/cache-health.js';
import { CacheHealthMonitor } from '../../src/ops/cache-health/monitor.js';
import { configSchema, defaultConfig } from '../../src/config/schema.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

const SETTINGS: CacheHealthSettings = {
  minPromptTokens: 20_000,
  windowRequests: 6,
  minRequests: 5,
  minReadShare: 0.4,
  activeMinutes: 120,
};
const T0 = Date.parse('2026-12-23T08:00:00Z');
const MIN = 60_000;

/** A request `minute` minutes in: a hit reads the prompt, a miss writes it. */
function obs(
  minute: number,
  kind: 'hit' | 'miss',
  over: Partial<CacheObservation> = {},
): CacheObservation {
  return {
    at: T0 + minute * MIN,
    sessionId: 'session-aaaaaaaa-1111',
    model: 'claude-fable-5-2',
    inputTokens: 10,
    cacheReadTokens: kind === 'hit' ? 100_000 : 0,
    cacheWriteTokens: kind === 'hit' ? 1000 : 100_000,
    cacheWriteLongTokens: kind === 'hit' ? 1000 : 100_000,
    ...over,
  };
}

function feed(tracker: CacheHealthTracker, list: CacheObservation[]) {
  return list.map((o) => tracker.observe(o));
}

describe('promptShape', () => {
  it('is the same for the same tools and system, and differs otherwise', () => {
    const tools = [{ name: 'Read', input_schema: { type: 'object' } }];
    const a = promptShape({ tools, system: 'You are helpful.' });
    expect(a).toEqual(promptShape({ tools, system: 'You are helpful.' }));
    expect(a?.tools).toMatch(/^[0-9a-f]{12}$/);
    expect(a?.system).toMatch(/^[0-9a-f]{12}$/);
    const otherTools = promptShape({
      tools: [...tools, { name: 'Write' }],
      system: 'You are helpful.',
    });
    expect(otherTools?.tools).not.toBe(a?.tools);
    expect(otherTools?.system).toBe(a?.system);
    const otherSystem = promptShape({
      tools,
      system: [{ type: 'text', text: 'You are terse.' }],
    });
    expect(otherSystem?.system).not.toBe(a?.system);
    expect(otherSystem?.tools).toBe(a?.tools);
  });

  it('keeps no text, and is absent without tools and system', () => {
    const shape = promptShape({ system: 'the secret plan', tools: [] });
    expect(JSON.stringify(shape)).not.toContain('secret');
    expect(shape).toEqual({ system: expect.any(String) as string });
    expect(promptShape({ messages: [] })).toBeUndefined();
    expect(promptShape({ system: '', tools: [] })).toBeUndefined();
  });
});

describe('cacheObservation', () => {
  const entry = {
    timestamp: '2026-12-23T08:00:00.000Z',
    success: true,
    sessionId: 's1',
    provider: 'anthropic',
    nativeModel: 'm',
    inputTokens: 5,
    cacheReadTokens: 70,
    cacheWriteTokens: 30,
    cacheWriteShortTokens: 10,
    cacheWriteLongTokens: 20,
  };

  it('reads a history entry', () => {
    const o = cacheObservation({ ...entry, promptShape: { tools: 'abc' } });
    expect(o).toEqual({
      at: T0,
      sessionId: 's1',
      model: 'm',
      inputTokens: 5,
      cacheReadTokens: 70,
      cacheWriteTokens: 30,
      cacheWriteLongTokens: 20,
      shape: { tools: 'abc' },
    });
    expect(o && promptTokens(o)).toBe(105);
  });

  it('takes cached tokens out of a count that includes them (Task 146)', () => {
    const o = cacheObservation({
      ...entry,
      provider: 'openai',
      inputTokens: 10_000,
      cacheReadTokens: 6_000,
      cacheWriteTokens: 0,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 0,
    });
    // 6000 of 10000 were read from the cache: 60%, not 6000 of 16000.
    expect(o && o.cacheReadTokens / promptTokens(o)).toBeCloseTo(0.6);
  });

  it('uses the total of an entry written before the split existed', () => {
    const {
      cacheWriteShortTokens: _s,
      cacheWriteLongTokens: _l,
      ...old
    } = entry;
    void _s;
    void _l;
    const o = cacheObservation(old);
    expect(o?.cacheWriteTokens).toBe(30);
    expect(o && 'cacheWriteLongTokens' in o).toBe(false);
  });

  it('skips what says nothing about the cache', () => {
    expect(cacheObservation({ ...entry, success: false })).toBeUndefined();
    expect(
      cacheObservation({ ...entry, sessionId: undefined }),
    ).toBeUndefined();
    expect(cacheObservation({ ...entry, inputTokens: null })).toBeUndefined();
    expect(
      cacheObservation({ ...entry, cacheReadTokens: null }),
    ).toBeUndefined();
    expect(cacheObservation({ ...entry, timestamp: 'never' })).toBeUndefined();
  });
});

describe('CacheHealthTracker', () => {
  it('calls a session healthy when its prompt is read from cache', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    const updates = feed(tracker, [
      obs(0, 'miss'),
      obs(1, 'hit'),
      obs(2, 'hit'),
      obs(3, 'hit'),
      obs(4, 'hit'),
    ]);
    expect(updates.map((u) => u?.report.state)).toEqual([
      'warming',
      'warming',
      'warming',
      'warming',
      'healthy',
    ]);
    expect(updates.every((u) => u?.transition === undefined)).toBe(true);
    const report = updates[4]?.report;
    expect(report?.requests).toBe(5);
    expect(report?.misses).toBe(1);
    expect(report?.readShare).toBeCloseTo(400_000 / 504_050, 5);
    expect(report?.rewrittenTokens).toBe(104_000);
  });

  it('does not alert on one miss in a healthy run', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    const updates = feed(tracker, [
      ...[0, 1, 2, 3, 4, 5].map((m) => obs(m, 'hit')),
      obs(200, 'miss'),
      obs(201, 'hit'),
    ]);
    expect(updates.some((u) => u?.transition)).toBe(false);
    expect(updates.at(-1)?.report.state).toBe('healthy');
  });

  it('reports the moment the cache stops being reused, once', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    const updates = feed(tracker, [
      ...[0, 1, 2, 3, 4, 5].map((m) => obs(m, 'hit')),
      ...[6, 7, 8, 9, 10, 11].map((m) => obs(m, 'miss')),
    ]);
    const transitions = updates.map((u) => u?.transition);
    // Six requests of equal size: the share falls below 40% at the fourth
    // miss (2 of 6 read), not before (3 of 6 read).
    expect(transitions.slice(0, 9)).toEqual(Array(9).fill(undefined));
    expect(transitions[9]).toBe('degraded');
    expect(transitions.slice(10)).toEqual([undefined, undefined]);
    expect(updates[9]?.report.state).toBe('degraded');
    expect(updates[9]?.report.misses).toBe(4);
  });

  it('reports the recovery, and alerts again on the next episode', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    const run = (from: number, kind: 'hit' | 'miss') =>
      feed(
        tracker,
        [0, 1, 2, 3, 4, 5].map((m) => obs(from + m, kind)),
      ).map((u) => u?.transition);
    expect(run(0, 'miss').filter(Boolean)).toEqual(['degraded']);
    expect(run(10, 'hit').filter(Boolean)).toEqual(['recovered']);
    expect(run(20, 'miss').filter(Boolean)).toEqual(['degraded']);
  });

  it('judges at exactly the minimum number of requests and share', () => {
    const tracker = new CacheHealthTracker({ ...SETTINGS, minReadShare: 0.5 });
    const half = {
      inputTokens: 0,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 50_000,
    };
    const updates = feed(
      tracker,
      [0, 1, 2, 3, 4].map((m) => obs(m, 'hit', half)),
    );
    // Exactly half is read: not below the minimum.
    expect(updates[3]?.report.state).toBe('warming');
    expect(updates[4]?.report.state).toBe('healthy');
  });

  it('ignores small prompts and requests that did not use the cache', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    expect(
      tracker.observe(
        obs(0, 'miss', { inputTokens: 0, cacheWriteTokens: 19_999 }),
      ),
    ).toBeUndefined();
    expect(
      tracker.observe(
        obs(0, 'miss', { inputTokens: 0, cacheWriteTokens: 20_000 }),
      ),
    ).toBeDefined();
    // A big prompt sent without caching is the client's choice, not a miss.
    expect(
      tracker.observe(
        obs(1, 'miss', { inputTokens: 90_000, cacheWriteTokens: 0 }),
      ),
    ).toBeUndefined();
    expect(tracker.reports(T0 + MIN)[0].requests).toBe(1);
  });

  it('keeps sessions and models apart', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    for (let m = 0; m < 6; m += 1) {
      tracker.observe(obs(m, 'miss'));
      tracker.observe(obs(m, 'hit', { model: 'claude-opus-5-5' }));
      tracker.observe(obs(m, 'hit', { sessionId: 'session-bbbbbbbb' }));
    }
    const reports = tracker.reports(T0 + 6 * MIN);
    expect(reports.map((r) => [r.sessionId, r.model, r.state])).toEqual([
      // The session that is not reusing its cache is listed first.
      ['session-aaaaaaaa-1111', 'claude-fable-5-2', 'degraded'],
      ['session-aaaaaaaa-1111', 'claude-opus-5-5', 'healthy'],
      ['session-bbbbbbbb', 'claude-fable-5-2', 'healthy'],
    ]);
  });

  it('leaves out sessions quiet for longer than activeMinutes', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    tracker.observe(obs(0, 'hit'));
    expect(tracker.reports(T0 + 120 * MIN)).toHaveLength(1);
    expect(tracker.reports(T0 + 120 * MIN + 1)).toHaveLength(0);
  });

  it('forgets the least recently used session past its limit', () => {
    const tracker = new CacheHealthTracker(SETTINGS, 2);
    tracker.observe(obs(0, 'hit', { sessionId: 'a' }));
    tracker.observe(obs(1, 'hit', { sessionId: 'b' }));
    tracker.observe(obs(2, 'hit', { sessionId: 'a' }));
    tracker.observe(obs(3, 'hit', { sessionId: 'c' }));
    expect(
      tracker
        .reports(T0 + 4 * MIN)
        .map((r) => r.sessionId)
        .sort(),
    ).toEqual(['a', 'c']);
  });
});

describe('the cause of a miss', () => {
  const causesAfter = (list: CacheObservation[]) => {
    const tracker = new CacheHealthTracker(SETTINGS);
    return feed(tracker, list).at(-1)?.report.causes;
  };
  const shapeA = { tools: 't1', system: 's1' };

  it('is a break longer than the one-hour lifetime', () => {
    const at = CACHE_LONG_TTL_MS / MIN;
    expect(causesAfter([obs(0, 'hit'), obs(at, 'miss')])).toEqual({
      unknown: 1,
    });
    expect(causesAfter([obs(0, 'hit'), obs(at + 1, 'miss')])).toEqual({
      idle: 1,
    });
  });

  it('is a break longer than five minutes for a client using short writes', () => {
    const short = { cacheWriteLongTokens: 0 };
    const at = CACHE_SHORT_TTL_MS / MIN;
    expect(causesAfter([obs(0, 'hit'), obs(at, 'miss', short)])).toEqual({
      unknown: 1,
    });
    expect(causesAfter([obs(0, 'hit'), obs(at + 1, 'miss', short)])).toEqual({
      idle: 1,
    });
    // With one-hour writes, six minutes is not a lapse.
    expect(causesAfter([obs(0, 'hit'), obs(at + 1, 'miss')])).toEqual({
      unknown: 1,
    });
  });

  it('is a changed tool list or system prompt', () => {
    expect(
      causesAfter([
        obs(0, 'hit', { shape: shapeA }),
        obs(1, 'miss', { shape: { tools: 't2', system: 's1' } }),
      ]),
    ).toEqual({ 'tools-changed': 1 });
    expect(
      causesAfter([
        obs(0, 'hit', { shape: shapeA }),
        obs(1, 'miss', { shape: { tools: 't1', system: 's2' } }),
      ]),
    ).toEqual({ 'system-changed': 1 });
    // Same fingerprint: neither.
    expect(
      causesAfter([
        obs(0, 'hit', { shape: shapeA }),
        obs(1, 'miss', { shape: { ...shapeA } }),
      ]),
    ).toEqual({ unknown: 1 });
    // No fingerprint on one side: nothing to compare.
    expect(
      causesAfter([obs(0, 'hit'), obs(1, 'miss', { shape: shapeA })]),
    ).toEqual({ unknown: 1 });
  });

  it('is a new or compacted conversation when the prompt shrank by half', () => {
    expect(
      causesAfter([
        obs(0, 'hit'),
        obs(1, 'miss', { inputTokens: 0, cacheWriteTokens: 50_000 }),
      ]),
    ).toEqual({ 'new-context': 1 });
    expect(
      causesAfter([
        obs(0, 'hit'),
        obs(1, 'miss', { inputTokens: 0, cacheWriteTokens: 51_000 }),
      ]),
    ).toEqual({ unknown: 1 });
    // Exactly half is not "shrank by half".
    const before = obs(0, 'hit', {
      inputTokens: 0,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 0,
    });
    const after = (tokens: number) =>
      obs(1, 'miss', { inputTokens: 0, cacheWriteTokens: tokens });
    expect(causesAfter([before, after(50_000)])).toEqual({ unknown: 1 });
    expect(causesAfter([before, after(49_999)])).toEqual({
      'new-context': 1,
    });
    // The first request of a session is a new conversation.
    expect(causesAfter([obs(0, 'miss')])).toEqual({ 'new-context': 1 });
  });

  it('is a changed model, right after a request of another model', () => {
    expect(
      causesAfter([
        obs(0, 'hit'),
        obs(1, 'miss', { model: 'claude-opus-5-5' }),
      ]),
    ).toEqual({ 'model-changed': 1 });
    expect(
      causesAfter([
        obs(0, 'hit'),
        obs(61, 'miss', { model: 'claude-opus-5-5' }),
      ]),
    ).toEqual({ 'new-context': 1 });
  });

  it('names the cause seen most often', () => {
    const tracker = new CacheHealthTracker(SETTINGS);
    const last = feed(tracker, [
      obs(0, 'miss', { shape: shapeA }),
      obs(1, 'miss', { shape: { tools: 't2', system: 's1' } }),
      obs(2, 'miss', { shape: { tools: 't3', system: 's1' } }),
      obs(3, 'miss', { shape: { tools: 't3', system: 's9' } }),
      obs(4, 'miss', { shape: { tools: 't4', system: 's9' } }),
    ]).at(-1);
    expect(last?.report.causes).toEqual({
      'new-context': 1,
      'tools-changed': 3,
      'system-changed': 1,
    });
    expect(last && likelyCause(last.report)).toBe(
      'the tool list changed between turns',
    );
    expect(last && cacheAlertText(last.report)).toBe(
      'Prompt cache is not being reused in session session- (claude-fable-5-2): ' +
        '0% of the prompt read from cache over the last 5 requests, ' +
        '500k tokens rewritten. Likely cause: the tool list changed between turns.',
    );
  });
});

describe('cacheHealthReports and its text', () => {
  it('takes requests in any order', () => {
    const list = [
      ...[0, 1, 2, 3, 4, 5].map((m) => obs(m, 'hit')),
      ...[6, 7, 8, 9].map((m) => obs(m, 'miss')),
    ];
    const reports = cacheHealthReports(
      [...list].reverse(),
      SETTINGS,
      T0 + 10 * MIN,
    );
    expect(reports).toHaveLength(1);
    expect(reports[0].state).toBe('degraded');
    expect(reports[0].causes).toEqual({ unknown: 4 });
  });

  it('prints one line per session, and nothing without sessions', () => {
    expect(cacheHealthLines([], SETTINGS)).toEqual([]);
    const reports = cacheHealthReports(
      [
        ...[0, 1, 2, 3, 4].map((m) => obs(m, 'miss')),
        ...[0, 1, 2, 3, 4].map((m) =>
          obs(m, 'hit', {
            sessionId: 'bbbbbbbbbbbb',
            inputTokens: 0,
            cacheWriteTokens: 0,
          }),
        ),
        obs(4, 'hit', { sessionId: 'cc', model: 'claude-opus-5-5' }),
      ],
      SETTINGS,
      T0 + 5 * MIN,
    );
    expect(cacheHealthLines(reports, SETTINGS)).toEqual([
      'Prompt cache (sessions active in the last 120 min):',
      '  session-  claude-fable-5-2  0% read from cache over 5 requests, 500k tokens rewritten  NOT REUSED: no cause visible in the token counts',
      '  bbbbbbbb  claude-fable-5-2  100% read from cache over 5 requests  ok',
      '  cc        claude-opus-5-5  99% read from cache over 1 request  too few to judge',
    ]);
  });
});

describe('CacheHealthMonitor', () => {
  function event(
    minute: number,
    over: Partial<CanonicalUsageEvent> = {},
  ): CanonicalUsageEvent {
    return {
      timestampCompleted: new Date(T0 + minute * MIN).toISOString(),
      success: true,
      sessionId: 'session-aaaaaaaa',
      nativeModel: 'claude-fable-5-2',
      inputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 100_000,
      extra: {},
      ...over,
    } as CanonicalUsageEvent;
  }

  it('tells its owner once when a session degrades, and when it recovers', () => {
    const degraded: string[] = [];
    const recovered: string[] = [];
    const monitor = new CacheHealthMonitor({
      settings: SETTINGS,
      onDegraded: (r) => degraded.push(`${r.sessionId} ${r.model}`),
      onRecovered: (r) => recovered.push(r.sessionId),
    });
    expect(monitor.name).toBe('cache-health');
    for (let m = 0; m < 4; m += 1) {
      monitor.onLogicalRequestFinal(event(m));
    }
    expect(degraded).toEqual([]);
    monitor.onLogicalRequestFinal(event(4));
    monitor.onLogicalRequestFinal(event(5));
    expect(degraded).toEqual(['session-aaaaaaaa claude-fable-5-2']);
    for (let m = 6; m < 12; m += 1) {
      monitor.onLogicalRequestFinal(
        event(m, { cacheReadTokens: 100_000, cacheWriteLongTokens: 500 }),
      );
    }
    expect(recovered).toEqual(['session-aaaaaaaa']);
    expect(monitor.reports(T0 + 12 * MIN)[0].state).toBe('healthy');
  });

  it('uses the fingerprint the gateway took', () => {
    const monitor = new CacheHealthMonitor({ settings: SETTINGS });
    monitor.onLogicalRequestFinal(
      event(0, { extra: { promptShape: { tools: 't1', system: 's1' } } }),
    );
    monitor.onLogicalRequestFinal(
      event(1, { extra: { promptShape: { tools: 't2', system: 's1' } } }),
    );
    // A fingerprint that is not an object is ignored.
    monitor.onLogicalRequestFinal(event(2, { extra: { promptShape: 'x' } }));
    expect(monitor.reports(T0 + 3 * MIN)[0].causes).toEqual({
      'new-context': 1,
      'tools-changed': 1,
      unknown: 1,
    });
  });

  it('skips failures, unknown usage and requests without a session', () => {
    const monitor = new CacheHealthMonitor({ settings: SETTINGS });
    monitor.onLogicalRequestFinal(event(0, { success: false }));
    monitor.onLogicalRequestFinal(event(1, { inputTokens: null }));
    monitor.onLogicalRequestFinal(event(2, { sessionId: undefined }));
    expect(monitor.reports(T0 + 3 * MIN)).toEqual([]);
  });
});

describe('cacheHealth settings', () => {
  it('default to the values set from recorded sessions', () => {
    expect(defaultConfig().cacheHealth).toEqual({
      enabled: true,
      minPromptTokens: 20_000,
      windowRequests: 6,
      minRequests: 5,
      minReadShare: 0.4,
      activeMinutes: 120,
    });
  });

  it('refuse a minimum larger than the window, and unknown keys', () => {
    const parse = (cacheHealth: unknown) =>
      configSchema.safeParse({ cacheHealth }).success;
    expect(parse({ windowRequests: 4, minRequests: 4 })).toBe(true);
    expect(parse({ windowRequests: 4, minRequests: 5 })).toBe(false);
    expect(parse({ minReadShare: 1 })).toBe(false);
    expect(parse({ minReadShare: 0 })).toBe(false);
    expect(parse({ treshold: 1 })).toBe(false);
  });
});
