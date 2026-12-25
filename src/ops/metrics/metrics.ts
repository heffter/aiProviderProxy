/**
 * Local metrics (Task 115): counters, histograms and gauges held in memory
 * and written in the Prometheus text exposition format (version 0.0.4),
 * which every common collector reads.
 *
 * Nothing here sends anything anywhere: the gateway serves the text on
 * `GET /metrics` to whoever is authorized to ask, and that is all.
 *
 * Label values are kept to small, closed sets (surface, provider, outcome).
 * Model names a client sent, session ids and the like are never labels:
 * each distinct value is a series held in memory for as long as the
 * process runs. As a backstop a metric stops creating series at
 * {@link MetricsOptions.maxSeries} and counts the rest under `other`.
 */

import {
  uncachedInputTokens,
  type CanonicalUsageEvent,
} from '../../lifecycle/usage-event.js';
import type { UsageEventSink } from '../../lifecycle/event-sinks.js';

/** Label names and values of one series. */
export type Labels = Readonly<Record<string, string>>;

/** One value a gauge reports when it is read. */
export interface GaugeSample {
  labels?: Labels;
  value: number;
}

/** Settings of a {@link MetricsRegistry}. */
export interface MetricsOptions {
  /** The most series one counter or histogram keeps. Default 1000. */
  maxSeries?: number;
}

/** Default for {@link MetricsOptions.maxSeries}. */
export const DEFAULT_MAX_SERIES = 1000;

/** The label value that stands for every series past the limit. */
export const OVERFLOW_LABEL = 'other';

interface CounterMetric {
  kind: 'counter';
  help: string;
  series: Map<string, { labels: Labels; value: number }>;
}

interface HistogramMetric {
  kind: 'histogram';
  help: string;
  /** Upper bounds, ascending, without +Inf. */
  buckets: readonly number[];
  series: Map<
    string,
    { labels: Labels; counts: number[]; sum: number; count: number }
  >;
}

interface GaugeMetric {
  kind: 'gauge';
  help: string;
  collect: () => readonly GaugeSample[];
}

type Metric = CounterMetric | HistogramMetric | GaugeMetric;

/** Escape a label value: backslash, double quote and line feed. */
function escapeLabel(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
}

/** Escape a HELP text: backslash and line feed. */
function escapeHelp(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function labelText(labels: Labels | undefined, extra?: string): string {
  const parts = Object.entries(labels ?? {}).map(
    ([name, value]) => `${name}="${escapeLabel(value)}"`,
  );
  if (extra) {
    parts.push(extra);
  }
  return parts.length > 0 ? `{${parts.join(',')}}` : '';
}

/** A number as the exposition format writes it. */
function numberText(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? '+Inf' : '-Inf';
  }
  return String(value);
}

/** Label names sorted, so the same labels always make the same key. */
function seriesKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((name) => `${name}\u0000${labels[name]}`)
    .join('\u0001');
}

/**
 * The metrics of one gateway process.
 *
 * A metric is created on first use; using one name as two kinds throws,
 * because that is a programming error and the output would be invalid.
 */
export class MetricsRegistry {
  private readonly metrics = new Map<string, Metric>();
  private readonly maxSeries: number;

  constructor(options: MetricsOptions = {}) {
    this.maxSeries = options.maxSeries ?? DEFAULT_MAX_SERIES;
  }

  /** Add to a counter. `by` must not be negative; such a call is ignored. */
  inc(name: string, help: string, labels: Labels = {}, by = 1): void {
    if (!(by >= 0)) {
      return;
    }
    const metric = this.metric(name, (): CounterMetric => {
      return { kind: 'counter', help, series: new Map() };
    });
    if (metric.kind !== 'counter') {
      throw new Error(`metric ${name} is a ${metric.kind}, not a counter`);
    }
    const kept = this.bounded(metric.series, labels);
    const key = seriesKey(kept);
    const series = metric.series.get(key);
    if (series) {
      series.value += by;
    } else {
      metric.series.set(key, { labels: kept, value: by });
    }
  }

  /**
   * Record one observation in a histogram. The buckets are fixed by the
   * first call for the name. A value that is not a finite number is
   * ignored.
   */
  observe(
    name: string,
    help: string,
    buckets: readonly number[],
    labels: Labels,
    value: number,
  ): void {
    if (!Number.isFinite(value)) {
      return;
    }
    const metric = this.metric(name, (): HistogramMetric => {
      return {
        kind: 'histogram',
        help,
        buckets: [...new Set(buckets)]
          .filter((b) => Number.isFinite(b))
          .sort((a, b) => a - b),
        series: new Map(),
      };
    });
    if (metric.kind !== 'histogram') {
      throw new Error(`metric ${name} is a ${metric.kind}, not a histogram`);
    }
    const kept = this.bounded(metric.series, labels);
    const key = seriesKey(kept);
    let series = metric.series.get(key);
    if (!series) {
      series = {
        labels: kept,
        counts: metric.buckets.map(() => 0),
        sum: 0,
        count: 0,
      };
      metric.series.set(key, series);
    }
    // counts[i] holds the observations in bucket i alone; render adds them up.
    const index = metric.buckets.findIndex((bound) => value <= bound);
    if (index >= 0) {
      series.counts[index] += 1;
    }
    series.sum += value;
    series.count += 1;
  }

  /**
   * Register a gauge whose values are read when the metrics are written.
   * Registering the same name again replaces the earlier reader.
   */
  gauge(
    name: string,
    help: string,
    collect: () => readonly GaugeSample[],
  ): void {
    const existing = this.metrics.get(name);
    if (existing && existing.kind !== 'gauge') {
      throw new Error(`metric ${name} is a ${existing.kind}, not a gauge`);
    }
    this.metrics.set(name, { kind: 'gauge', help, collect });
  }

  /** The current value of a counter series; 0 when it does not exist. */
  counterValue(name: string, labels: Labels = {}): number {
    const metric = this.metrics.get(name);
    return metric?.kind === 'counter'
      ? (metric.series.get(seriesKey(labels))?.value ?? 0)
      : 0;
  }

  /** Every metric in the text exposition format, ending with a line feed. */
  render(): string {
    const lines: string[] = [];
    for (const [name, metric] of this.metrics) {
      lines.push(`# HELP ${name} ${escapeHelp(metric.help)}`);
      lines.push(`# TYPE ${name} ${metric.kind}`);
      if (metric.kind === 'counter') {
        for (const series of metric.series.values()) {
          lines.push(
            `${name}${labelText(series.labels)} ${numberText(series.value)}`,
          );
        }
      } else if (metric.kind === 'histogram') {
        for (const series of metric.series.values()) {
          let cumulative = 0;
          metric.buckets.forEach((bound, i) => {
            cumulative += series.counts[i];
            lines.push(
              `${name}_bucket${labelText(series.labels, `le="${numberText(bound)}"`)} ${cumulative}`,
            );
          });
          lines.push(
            `${name}_bucket${labelText(series.labels, 'le="+Inf"')} ${series.count}`,
          );
          lines.push(
            `${name}_sum${labelText(series.labels)} ${numberText(series.sum)}`,
          );
          lines.push(
            `${name}_count${labelText(series.labels)} ${series.count}`,
          );
        }
      } else {
        let samples: readonly GaugeSample[];
        try {
          samples = metric.collect();
        } catch {
          // A reader that fails leaves its gauge without values; the other
          // metrics are still written.
          samples = [];
        }
        for (const sample of samples) {
          lines.push(
            `${name}${labelText(sample.labels)} ${numberText(sample.value)}`,
          );
        }
      }
    }
    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
  }

  private metric<T extends Metric>(name: string, create: () => T): Metric {
    let metric = this.metrics.get(name);
    if (!metric) {
      metric = create();
      this.metrics.set(name, metric);
    }
    return metric;
  }

  /**
   * The labels to count under: the given ones while the metric has room
   * for a new series, otherwise every value replaced by `other`.
   */
  private bounded(
    series: ReadonlyMap<string, unknown>,
    labels: Labels,
  ): Labels {
    if (series.size < this.maxSeries || series.has(seriesKey(labels))) {
      return labels;
    }
    return Object.fromEntries(
      Object.keys(labels).map((name) => [name, OVERFLOW_LABEL]),
    );
  }
}

/** The histogram buckets of a {@link MetricsSink}, in seconds. */
export interface MetricsBuckets {
  /** For whole requests and single attempts. */
  duration: readonly number[];
  /** For the time to the first token of a streamed answer. */
  firstToken: readonly number[];
}

/** What {@link MetricsSink} counts tokens as. */
const TOKEN_KINDS = [
  ['input', 'inputTokens'],
  ['output', 'outputTokens'],
  ['cache_read', 'cacheReadTokens'],
  ['cache_write_short', 'cacheWriteShortTokens'],
  ['cache_write_long', 'cacheWriteLongTokens'],
] as const;

/** Default for the requests a {@link MetricsSink} tracks at once. */
export const DEFAULT_MAX_PENDING_REQUESTS = 10_000;

/**
 * Feeds the registry from the gateway's usage events. It keeps nothing of
 * an event but numbers and the three labels: no model name, no session,
 * no content.
 *
 * The gateway reports every attempt of a request once: an attempt that a
 * fallback replaced as an attempt event, the last one on the request's own
 * event. A request refused before any upstream call (budget, policy, a
 * cache hit) still has that one event; its outcome says so.
 *
 * - `aipp_requests_total{surface,outcome}`: one per client request.
 *   Errors by category are the outcomes other than `success`.
 * - `aipp_request_duration_seconds{surface}`: the durations of the
 *   request's attempts added up. Waiting between attempts is not in it.
 * - `aipp_attempts_total{provider,outcome}`,
 *   `aipp_attempt_duration_seconds{provider}` and
 *   `aipp_time_to_first_token_seconds{provider}`: one per attempt.
 * - `aipp_tokens_total{provider,kind}`: tokens the providers reported.
 */
export class MetricsSink implements UsageEventSink {
  readonly name = 'metrics';
  /** Time spent in the replaced attempts of requests still running, in ms. */
  private readonly earlier = new Map<string, number>();
  private readonly maxPending: number;

  /**
   * @param options.maxPendingRequests The most running requests whose
   *   earlier attempts are remembered. Past it the oldest is forgotten,
   *   and its duration then counts its last attempt only.
   */
  constructor(
    private readonly registry: MetricsRegistry,
    private readonly buckets: MetricsBuckets,
    options: { maxPendingRequests?: number } = {},
  ) {
    this.maxPending =
      options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
  }

  onAttemptFinal(event: CanonicalUsageEvent): void {
    this.attempt(event);
    const id = event.logicalRequestId;
    const before = this.earlier.get(id);
    if (before === undefined && this.earlier.size >= this.maxPending) {
      // Maps keep insertion order: the first key is the oldest request.
      const oldest = this.earlier.keys().next();
      if (!oldest.done) {
        this.earlier.delete(oldest.value);
      }
    }
    this.earlier.set(id, (before ?? 0) + event.latencyMs);
  }

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    this.attempt(event);
    const before = this.earlier.get(event.logicalRequestId) ?? 0;
    this.earlier.delete(event.logicalRequestId);
    const surface = event.clientProtocol;
    this.registry.inc(
      'aipp_requests_total',
      'Client requests, by surface and outcome.',
      { surface, outcome: event.outcome },
    );
    this.registry.observe(
      'aipp_request_duration_seconds',
      'Duration of one client request: its attempts added up.',
      this.buckets.duration,
      { surface },
      (before + event.latencyMs) / 1000,
    );
  }

  /** Requests whose earlier attempts are remembered; for tests. */
  get pendingRequests(): number {
    return this.earlier.size;
  }

  private attempt(event: CanonicalUsageEvent): void {
    const provider = event.provider || 'unknown';
    this.registry.inc(
      'aipp_attempts_total',
      'Attempts of client requests, by provider and outcome.',
      { provider, outcome: event.outcome },
    );
    this.registry.observe(
      'aipp_attempt_duration_seconds',
      'Duration of one attempt.',
      this.buckets.duration,
      { provider },
      event.latencyMs / 1000,
    );
    if (event.timeToFirstTokenMs !== undefined) {
      this.registry.observe(
        'aipp_time_to_first_token_seconds',
        'Time from the start of an attempt to its first token.',
        this.buckets.firstToken,
        { provider },
        event.timeToFirstTokenMs / 1000,
      );
    }
    for (const [kind, field] of TOKEN_KINDS) {
      const counted = event[field];
      // The kinds add up to all tokens (Task 146): `input` is without what
      // was read from the cache, also for a provider that counts it in.
      const tokens =
        kind === 'input' && typeof counted === 'number'
          ? uncachedInputTokens(
              event.provider,
              event.nativeModel ?? '',
              counted,
              event.cacheReadTokens ?? 0,
            )
          : counted;
      if (typeof tokens === 'number' && tokens > 0) {
        this.registry.inc(
          'aipp_tokens_total',
          'Tokens the providers reported, by provider and kind.',
          { provider, kind },
          tokens,
        );
      }
    }
  }
}
