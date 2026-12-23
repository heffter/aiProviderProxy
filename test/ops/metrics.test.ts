/** Local metrics: registry, text format and the usage-event sink (Task 115). */

import { describe, it, expect } from 'vitest';
import {
  MetricsRegistry,
  MetricsSink,
  OVERFLOW_LABEL,
} from '../../src/ops/metrics/metrics.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

const HELP = 'help text';

describe('MetricsRegistry counters', () => {
  it('adds up per label set and writes HELP, TYPE and the value', () => {
    const m = new MetricsRegistry();
    m.inc('aipp_x_total', HELP, { provider: 'openai', outcome: 'success' });
    m.inc('aipp_x_total', HELP, { provider: 'openai', outcome: 'success' }, 2);
    m.inc('aipp_x_total', HELP, { provider: 'zai', outcome: 'success' });
    expect(m.render()).toBe(
      [
        '# HELP aipp_x_total help text',
        '# TYPE aipp_x_total counter',
        'aipp_x_total{provider="openai",outcome="success"} 3',
        'aipp_x_total{provider="zai",outcome="success"} 1',
        '',
      ].join('\n'),
    );
  });

  it('treats the same labels in another order as the same series', () => {
    const m = new MetricsRegistry();
    m.inc('c_total', HELP, { a: '1', b: '2' });
    m.inc('c_total', HELP, { b: '2', a: '1' });
    expect(m.counterValue('c_total', { a: '1', b: '2' })).toBe(2);
    expect(
      m
        .render()
        .split('\n')
        .filter((l) => l.startsWith('c_total')),
    ).toHaveLength(1);
  });

  it('writes a counter without labels without braces', () => {
    const m = new MetricsRegistry();
    m.inc('plain_total', HELP);
    expect(m.render()).toContain('\nplain_total 1\n');
  });

  it('ignores a negative or non-numeric amount', () => {
    const m = new MetricsRegistry();
    m.inc('c_total', HELP, {}, 5);
    m.inc('c_total', HELP, {}, -3);
    m.inc('c_total', HELP, {}, Number.NaN);
    expect(m.counterValue('c_total')).toBe(5);
  });

  it('escapes label values and help text', () => {
    const m = new MetricsRegistry();
    m.inc('c_total', 'line one\nback\\slash', { v: 'a"b\\c\nd' });
    const text = m.render();
    expect(text).toContain('# HELP c_total line one\\nback\\\\slash');
    expect(text).toContain('c_total{v="a\\"b\\\\c\\nd"} 1');
  });

  it('counts label sets past the limit under "other"', () => {
    const m = new MetricsRegistry({ maxSeries: 2 });
    m.inc('c_total', HELP, { p: 'a' });
    m.inc('c_total', HELP, { p: 'b' });
    m.inc('c_total', HELP, { p: 'c' });
    m.inc('c_total', HELP, { p: 'd' });
    // A series that already exists still counts under its own labels.
    m.inc('c_total', HELP, { p: 'a' });
    expect(m.counterValue('c_total', { p: 'a' })).toBe(2);
    expect(m.counterValue('c_total', { p: 'c' })).toBe(0);
    expect(m.counterValue('c_total', { p: OVERFLOW_LABEL })).toBe(2);
    expect(
      m
        .render()
        .split('\n')
        .filter((l) => l.startsWith('c_total{')),
    ).toHaveLength(3);
  });

  it('refuses to use one name as two kinds', () => {
    const m = new MetricsRegistry();
    m.inc('thing', HELP);
    expect(() => m.observe('thing', HELP, [1], {}, 1)).toThrow(/counter/);
    expect(() => m.gauge('thing', HELP, () => [])).toThrow(/counter/);
    m.observe('hist', HELP, [1], {}, 1);
    expect(() => m.inc('hist', HELP)).toThrow(/histogram/);
  });
});

describe('MetricsRegistry histograms', () => {
  it('writes cumulative buckets, +Inf, sum and count', () => {
    const m = new MetricsRegistry();
    for (const v of [0.05, 0.5, 0.5, 2, 99]) {
      m.observe('d_seconds', HELP, [0.1, 1, 10], { s: 'chat' }, v);
    }
    expect(m.render()).toBe(
      [
        '# HELP d_seconds help text',
        '# TYPE d_seconds histogram',
        'd_seconds_bucket{s="chat",le="0.1"} 1',
        'd_seconds_bucket{s="chat",le="1"} 3',
        'd_seconds_bucket{s="chat",le="10"} 4',
        'd_seconds_bucket{s="chat",le="+Inf"} 5',
        'd_seconds_sum{s="chat"} 102.05',
        'd_seconds_count{s="chat"} 5',
        '',
      ].join('\n'),
    );
  });

  it('puts a value equal to a bound in that bucket', () => {
    const m = new MetricsRegistry();
    m.observe('d', HELP, [1, 2], {}, 1);
    expect(m.render()).toContain('d_bucket{le="1"} 1\n');
  });

  it('sorts the bounds, drops repeats, and ignores values that are not numbers', () => {
    const m = new MetricsRegistry();
    m.observe('d', HELP, [5, 1, 5], {}, 3);
    m.observe('d', HELP, [5, 1, 5], {}, Number.NaN);
    m.observe('d', HELP, [5, 1, 5], {}, Number.POSITIVE_INFINITY);
    const lines = m.render().split('\n');
    expect(lines.filter((l) => l.startsWith('d_bucket'))).toEqual([
      'd_bucket{le="1"} 0',
      'd_bucket{le="5"} 1',
      'd_bucket{le="+Inf"} 1',
    ]);
    expect(lines).toContain('d_count 1');
  });
});

describe('MetricsRegistry gauges', () => {
  it('reads the values when the metrics are written', () => {
    const m = new MetricsRegistry();
    let n = 1;
    m.gauge('g', HELP, () => [{ value: n }, { labels: { k: 'v' }, value: 7 }]);
    expect(m.render()).toContain('# TYPE g gauge\ng 1\ng{k="v"} 7\n');
    n = 4;
    expect(m.render()).toContain('\ng 4\n');
  });

  it('keeps writing the other metrics when one reader throws', () => {
    const m = new MetricsRegistry();
    m.gauge('broken', HELP, () => {
      throw new Error('no');
    });
    m.inc('c_total', HELP);
    const text = m.render();
    expect(text).toContain('# TYPE broken gauge\n# HELP c_total');
    expect(text).toContain('c_total 1');
  });

  it('writes nothing at all when there are no metrics', () => {
    expect(new MetricsRegistry().render()).toBe('');
  });
});

function event(over: Partial<CanonicalUsageEvent>): CanonicalUsageEvent {
  return {
    schemaVersion: 1,
    eventId: 'e',
    logicalRequestId: 'l',
    attemptId: 'a',
    eventKind: 'attempt',
    finality: 'final',
    sequence: 0,
    timestampStarted: '2026-12-23T00:00:00.000Z',
    timestampCompleted: '2026-12-23T00:00:02.000Z',
    clientProtocol: 'openai_chat',
    upstreamProtocol: 'openai_chat',
    provider: 'openai',
    requestedModel: 'secret-model-name',
    routedModel: 'secret-model-name',
    nativeModel: 'secret-model-name',
    sessionId: 'session-should-not-appear',
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 5,
    cacheWriteShortTokens: null,
    cacheWriteLongTokens: 0,
    success: true,
    outcome: 'success',
    latencyMs: 2000,
    streaming: true,
    toolCallCount: 0,
    routing: { attemptIndex: 0 },
    provenance: {} as CanonicalUsageEvent['provenance'],
    extra: {},
    ...over,
  };
}

describe('MetricsSink', () => {
  const buckets = { duration: [1, 5], firstToken: [0.5, 1] };

  it('counts an attempt with its duration, first token and tokens', () => {
    const m = new MetricsRegistry();
    const sink = new MetricsSink(m, buckets);
    sink.onAttemptFinal(event({ timeToFirstTokenMs: 400 }));
    expect(
      m.counterValue('aipp_attempts_total', {
        provider: 'openai',
        outcome: 'success',
      }),
    ).toBe(1);
    const text = m.render();
    expect(text).toContain(
      'aipp_attempt_duration_seconds_bucket{provider="openai",le="5"} 1',
    );
    expect(text).toContain(
      'aipp_attempt_duration_seconds_bucket{provider="openai",le="1"} 0',
    );
    expect(text).toContain(
      'aipp_attempt_duration_seconds_sum{provider="openai"} 2',
    );
    expect(text).toContain(
      'aipp_time_to_first_token_seconds_bucket{provider="openai",le="0.5"} 1',
    );
    expect(
      m.counterValue('aipp_tokens_total', {
        provider: 'openai',
        kind: 'input',
      }),
    ).toBe(100);
    expect(
      m.counterValue('aipp_tokens_total', {
        provider: 'openai',
        kind: 'output',
      }),
    ).toBe(20);
    expect(
      m.counterValue('aipp_tokens_total', {
        provider: 'openai',
        kind: 'cache_read',
      }),
    ).toBe(5);
    // Unknown (null) and zero counts make no series.
    expect(text).not.toContain('cache_write');
  });

  it('records no first-token time when the event has none', () => {
    const m = new MetricsRegistry();
    new MetricsSink(m, buckets).onAttemptFinal(event({}));
    expect(m.render()).not.toContain('aipp_time_to_first_token_seconds');
  });

  it('counts a client request by surface and outcome, and its last attempt', () => {
    const m = new MetricsRegistry();
    const sink = new MetricsSink(m, buckets);
    sink.onLogicalRequestFinal(
      event({ eventKind: 'logical_request', latencyMs: 500 }),
    );
    sink.onLogicalRequestFinal(
      event({
        eventKind: 'logical_request',
        clientProtocol: 'anthropic_messages',
        provider: 'anthropic',
        success: false,
        outcome: 'budget_exceeded',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
      }),
    );
    expect(
      m.counterValue('aipp_requests_total', {
        surface: 'openai_chat',
        outcome: 'success',
      }),
    ).toBe(1);
    expect(
      m.counterValue('aipp_requests_total', {
        surface: 'anthropic_messages',
        outcome: 'budget_exceeded',
      }),
    ).toBe(1);
    expect(m.render()).toContain(
      'aipp_request_duration_seconds_bucket{surface="openai_chat",le="1"} 1',
    );
    // The request's own event is also its last attempt.
    expect(
      m.counterValue('aipp_attempts_total', {
        provider: 'openai',
        outcome: 'success',
      }),
    ).toBe(1);
    expect(
      m.counterValue('aipp_attempts_total', {
        provider: 'anthropic',
        outcome: 'budget_exceeded',
      }),
    ).toBe(1);
    expect(
      m.counterValue('aipp_tokens_total', {
        provider: 'openai',
        kind: 'input',
      }),
    ).toBe(100);
    // A refused request used no tokens: no series for it.
    expect(m.render()).not.toContain('aipp_tokens_total{provider="anthropic"');
  });

  it('adds the replaced attempts to the duration of their request', () => {
    const m = new MetricsRegistry();
    const sink = new MetricsSink(m, { duration: [1, 5, 10], firstToken: [1] });
    // Two failed attempts of 2 s each, then a success of 3 s: 7 s in all.
    for (const provider of ['zai', 'openai']) {
      sink.onAttemptFinal(
        event({
          logicalRequestId: 'r1',
          provider,
          success: false,
          outcome: 'provider_error',
          latencyMs: 2000,
        }),
      );
    }
    expect(sink.pendingRequests).toBe(1);
    sink.onLogicalRequestFinal(
      event({
        eventKind: 'logical_request',
        logicalRequestId: 'r1',
        provider: 'anthropic',
        latencyMs: 3000,
      }),
    );
    expect(sink.pendingRequests).toBe(0);
    const text = m.render();
    expect(text).toContain(
      'aipp_request_duration_seconds_sum{surface="openai_chat"} 7',
    );
    expect(text).toContain(
      'aipp_request_duration_seconds_bucket{surface="openai_chat",le="5"} 0',
    );
    expect(text).toContain(
      'aipp_request_duration_seconds_bucket{surface="openai_chat",le="10"} 1',
    );
    // Three attempts, one request.
    expect(text).toContain(
      'aipp_attempts_total{provider="zai",outcome="provider_error"} 1',
    );
    expect(text).toContain(
      'aipp_attempts_total{provider="anthropic",outcome="success"} 1',
    );
    expect(
      m.counterValue('aipp_requests_total', {
        surface: 'openai_chat',
        outcome: 'success',
      }),
    ).toBe(1);
    // Another request is not affected by the first.
    sink.onLogicalRequestFinal(
      event({
        eventKind: 'logical_request',
        logicalRequestId: 'r2',
        latencyMs: 500,
      }),
    );
    expect(m.render()).toContain(
      'aipp_request_duration_seconds_sum{surface="openai_chat"} 7.5',
    );
  });

  it('forgets the oldest running request past its limit', () => {
    const m = new MetricsRegistry();
    const sink = new MetricsSink(
      m,
      { duration: [100], firstToken: [1] },
      { maxPendingRequests: 2 },
    );
    const sum = () =>
      Number(
        /aipp_request_duration_seconds_sum\{surface="openai_chat"\} (\S+)/.exec(
          m.render(),
        )?.[1],
      );
    const finish = (id: string) =>
      sink.onLogicalRequestFinal(
        event({
          eventKind: 'logical_request',
          logicalRequestId: id,
          latencyMs: 500,
        }),
      );
    for (const id of ['a', 'b', 'c']) {
      sink.onAttemptFinal(event({ logicalRequestId: id, latencyMs: 1000 }));
    }
    expect(sink.pendingRequests).toBe(2);
    // Another attempt of a request that is already remembered takes no new
    // place, so it must not push "b" out even though the map is full.
    sink.onAttemptFinal(event({ logicalRequestId: 'c', latencyMs: 1000 }));
    expect(sink.pendingRequests).toBe(2);
    // "a" was forgotten: its duration is its last attempt alone.
    finish('a');
    expect(sum()).toBe(0.5);
    // "b" is still remembered: 1 s before, 0.5 s now.
    finish('b');
    expect(sum()).toBe(2);
    // "c" had two earlier attempts.
    finish('c');
    expect(sum()).toBe(4.5);
    expect(sink.pendingRequests).toBe(0);
  });

  it('never writes a model name or a session id', () => {
    const m = new MetricsRegistry();
    const sink = new MetricsSink(m, buckets);
    sink.onAttemptFinal(event({ timeToFirstTokenMs: 10 }));
    sink.onLogicalRequestFinal(event({ eventKind: 'logical_request' }));
    const text = m.render();
    expect(text).not.toContain('secret-model-name');
    expect(text).not.toContain('session-should-not-appear');
  });

  it('names an attempt without a provider "unknown"', () => {
    const m = new MetricsRegistry();
    new MetricsSink(m, buckets).onAttemptFinal(event({ provider: '' }));
    expect(
      m.counterValue('aipp_attempts_total', {
        provider: 'unknown',
        outcome: 'success',
      }),
    ).toBe(1);
  });
});
