/**
 * Prompt-cache health per session (Task 118).
 *
 * A long session is cheap because most of each prompt is read from the
 * provider's prompt cache. When that stops, every turn rewrites the whole
 * prompt and a subscription window drains several times faster, with
 * nothing on screen to say so. This module notices it from token counts
 * alone: no prompt or answer is read.
 *
 * The measure is the share of prompt tokens read from cache over the last
 * few cached requests of one session and model. A single miss is normal
 * (a break longer than the cache lifetime, a compaction, a subagent
 * starting), so one miss in a healthy run does not alert; a run of them
 * does. The defaults come from recorded sessions; see
 * docs/cache-health.md.
 */

import { uncachedInputTokens } from '../../lifecycle/usage-event.js';
import { createHash } from 'node:crypto';

/** Thresholds, from the `cacheHealth` section of the configuration. */
export interface CacheHealthSettings {
  /** Smaller prompts are ignored: there is little to cache or to lose. */
  minPromptTokens: number;
  /** Cached requests the share is taken over. */
  windowRequests: number;
  /** Requests needed before a session and model are judged. */
  minRequests: number;
  /** Below this share of prompt tokens read from cache, the cache is not reused. */
  minReadShare: number;
  /** Sessions quiet for longer than this are left out of reports. */
  activeMinutes: number;
}

/**
 * A fingerprint of the parts of a request that sit at the front of the
 * prompt. Two requests with different fingerprints cannot share a cache.
 * Each value is a short hash; the text itself is not kept.
 */
export interface PromptShape {
  tools?: string;
  system?: string;
}

/** One request, as far as cache health needs it. */
export interface CacheObservation {
  /** Completion time, epoch ms. */
  at: number;
  sessionId: string;
  model: string;
  /** Prompt tokens neither read from nor written to the cache. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of the writes with the one-hour lifetime, when known. */
  cacheWriteLongTokens?: number;
  shape?: PromptShape;
}

/** Why a request read little from the cache, as far as the numbers show. */
export type CacheMissCause =
  | 'idle'
  | 'tools-changed'
  | 'system-changed'
  | 'new-context'
  | 'model-changed'
  | 'unknown';

/** The state of one session and model. */
export interface CacheHealthReport {
  sessionId: string;
  model: string;
  /**
   * `warming`: too few requests to judge. `degraded`: the cache is not
   * being reused.
   */
  state: 'healthy' | 'degraded' | 'warming';
  /** Cached requests in the window. */
  requests: number;
  /** Share of the window's prompt tokens read from cache, 0..1. */
  readShare: number;
  /** Prompt tokens in the window. */
  promptTokens: number;
  /** Tokens written to the cache in the window. */
  rewrittenTokens: number;
  /** Requests in the window that read less than the minimum share. */
  misses: number;
  /** How often each cause was seen among the misses. */
  causes: Partial<Record<CacheMissCause, number>>;
  /** Time of the latest request, epoch ms. */
  lastAt: number;
}

/** Anthropic's two cache lifetimes; a longer break loses the cache. */
export const CACHE_SHORT_TTL_MS = 5 * 60_000;
export const CACHE_LONG_TTL_MS = 60 * 60_000;

/**
 * A prompt this much smaller than the one before it is another
 * conversation: a compaction, a new chat, or a subagent in the same
 * session.
 */
export const NEW_CONTEXT_RATIO = 0.5;

/** Session and model pairs remembered when no limit is given. */
export const DEFAULT_MAX_STREAMS = 1000;

/** Characters of each fingerprint hash. */
const SHAPE_HASH_CHARS = 12;

function shortHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex')
    .slice(0, SHAPE_HASH_CHARS);
}

/**
 * The fingerprint of a Messages request body: its tool list and its
 * system prompt, each as a short hash.
 *
 * @param body The request body as the client sent it.
 * @returns The fingerprint, or undefined when the body has neither part.
 */
export function promptShape(
  body: Record<string, unknown>,
): PromptShape | undefined {
  const shape: PromptShape = {};
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    shape.tools = shortHash(body.tools);
  }
  if (
    (typeof body.system === 'string' && body.system !== '') ||
    (Array.isArray(body.system) && body.system.length > 0)
  ) {
    shape.system = shortHash(body.system);
  }
  return shape.tools === undefined && shape.system === undefined
    ? undefined
    : shape;
}

/** What a usage event or a history entry gives. */
export interface CacheObservationSource {
  timestamp: string;
  success: boolean;
  sessionId?: string;
  provider: string;
  nativeModel: string;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens?: number | null;
  cacheWriteShortTokens?: number | null;
  cacheWriteLongTokens?: number | null;
  promptShape?: PromptShape;
}

/**
 * Turn a finished request into an observation.
 *
 * @returns Undefined for a request that says nothing about the cache: a
 *   failure, one without a session, or one whose usage is unknown.
 */
export function cacheObservation(
  source: CacheObservationSource,
): CacheObservation | undefined {
  const at = Date.parse(source.timestamp);
  if (
    !source.success ||
    !source.sessionId ||
    source.inputTokens === null ||
    source.cacheReadTokens === null ||
    !Number.isFinite(at)
  ) {
    return undefined;
  }
  const split =
    typeof source.cacheWriteShortTokens === 'number' ||
    typeof source.cacheWriteLongTokens === 'number';
  const written = split
    ? (source.cacheWriteShortTokens ?? 0) + (source.cacheWriteLongTokens ?? 0)
    : (source.cacheWriteTokens ?? 0);
  return {
    at,
    sessionId: source.sessionId,
    model: source.nativeModel,
    // Without the cached tokens, which most providers count in (Task 146);
    // added to them again, a share of 60% read as 38%.
    inputTokens: uncachedInputTokens(
      source.provider,
      source.nativeModel,
      source.inputTokens,
      source.cacheReadTokens,
    ),
    cacheReadTokens: source.cacheReadTokens,
    cacheWriteTokens: written,
    ...(typeof source.cacheWriteLongTokens === 'number'
      ? { cacheWriteLongTokens: source.cacheWriteLongTokens }
      : {}),
    ...(source.promptShape ? { shape: source.promptShape } : {}),
  };
}

/** All prompt tokens of a request: uncached, read and written. */
export function promptTokens(o: CacheObservation): number {
  return o.inputTokens + o.cacheReadTokens + o.cacheWriteTokens;
}

interface WindowItem {
  o: CacheObservation;
  cause?: CacheMissCause;
}

interface Stream {
  sessionId: string;
  model: string;
  items: WindowItem[];
  degraded: boolean;
}

/** What one observation changed. */
export interface CacheHealthUpdate {
  report: CacheHealthReport;
  /** Set when this request moved the state into or out of `degraded`. */
  transition?: 'degraded' | 'recovered';
}

/**
 * Follows the cache health of sessions, one request at a time.
 * Observations must arrive in time order.
 */
export class CacheHealthTracker {
  private readonly streams = new Map<string, Stream>();
  /** The latest counted request of each session, whatever its model. */
  private readonly lastOfSession = new Map<string, CacheObservation>();

  constructor(
    private readonly settings: CacheHealthSettings,
    private readonly maxStreams = DEFAULT_MAX_STREAMS,
  ) {}

  /**
   * Take one request into account.
   *
   * @returns Undefined when the request does not count: its prompt is
   *   small, or it neither read nor wrote the cache, which is a request
   *   that did not ask for caching.
   */
  observe(o: CacheObservation): CacheHealthUpdate | undefined {
    const prompt = promptTokens(o);
    if (
      prompt < this.settings.minPromptTokens ||
      o.cacheReadTokens + o.cacheWriteTokens <= 0
    ) {
      return undefined;
    }
    const key = `${o.sessionId}\n${o.model}`;
    let stream = this.streams.get(key);
    if (stream) {
      // Re-inserted below, so the map stays ordered by latest use.
      this.streams.delete(key);
    } else {
      stream = {
        sessionId: o.sessionId,
        model: o.model,
        items: [],
        degraded: false,
      };
    }
    this.streams.set(key, stream);
    const item: WindowItem = { o };
    if (o.cacheReadTokens / prompt < this.settings.minReadShare) {
      item.cause = this.causeOf(
        o,
        stream.items.at(-1)?.o,
        this.lastOfSession.get(o.sessionId),
      );
    }
    stream.items.push(item);
    while (stream.items.length > this.settings.windowRequests) {
      stream.items.shift();
    }
    this.lastOfSession.delete(o.sessionId);
    this.lastOfSession.set(o.sessionId, o);
    this.evict();

    const report = this.reportOf(stream);
    let transition: CacheHealthUpdate['transition'];
    if (report.state === 'degraded' && !stream.degraded) {
      stream.degraded = true;
      transition = 'degraded';
    } else if (report.state === 'healthy' && stream.degraded) {
      stream.degraded = false;
      transition = 'recovered';
    }
    return { report, ...(transition ? { transition } : {}) };
  }

  /**
   * The sessions with a request in the last `activeMinutes`, the ones
   * whose cache is not reused first, then the most recent first.
   */
  reports(now: number): CacheHealthReport[] {
    const since = now - this.settings.activeMinutes * 60_000;
    return [...this.streams.values()]
      .map((s) => this.reportOf(s))
      .filter((r) => r.lastAt >= since)
      .sort(
        (a, b) =>
          Number(b.state === 'degraded') - Number(a.state === 'degraded') ||
          b.lastAt - a.lastAt,
      );
  }

  private evict(): void {
    while (this.streams.size > this.maxStreams) {
      const oldest = this.streams.keys().next().value as string;
      this.streams.delete(oldest);
    }
    while (this.lastOfSession.size > this.maxStreams) {
      const oldest = this.lastOfSession.keys().next().value as string;
      this.lastOfSession.delete(oldest);
    }
  }

  private causeOf(
    o: CacheObservation,
    previous: CacheObservation | undefined,
    lastOfSession: CacheObservation | undefined,
  ): CacheMissCause {
    if (!previous) {
      // The first request of this model in the session. Right after a
      // request of another model, it is the model that changed.
      return lastOfSession &&
        lastOfSession.model !== o.model &&
        o.at - lastOfSession.at <= CACHE_LONG_TTL_MS
        ? 'model-changed'
        : 'new-context';
    }
    const gap = o.at - previous.at;
    // The write of this request shows which lifetime the client asks for.
    const shortLived = o.cacheWriteLongTokens === 0 && o.cacheWriteTokens > 0;
    if (gap > CACHE_LONG_TTL_MS || (shortLived && gap > CACHE_SHORT_TTL_MS)) {
      return 'idle';
    }
    if (o.shape && previous.shape) {
      if (o.shape.tools !== previous.shape.tools) {
        return 'tools-changed';
      }
      if (o.shape.system !== previous.shape.system) {
        return 'system-changed';
      }
    }
    if (promptTokens(o) < promptTokens(previous) * NEW_CONTEXT_RATIO) {
      return 'new-context';
    }
    return 'unknown';
  }

  private reportOf(stream: Stream): CacheHealthReport {
    let read = 0;
    let prompt = 0;
    let rewritten = 0;
    let misses = 0;
    const causes: Partial<Record<CacheMissCause, number>> = {};
    for (const { o, cause } of stream.items) {
      read += o.cacheReadTokens;
      prompt += promptTokens(o);
      rewritten += o.cacheWriteTokens;
      if (cause) {
        misses += 1;
        causes[cause] = (causes[cause] ?? 0) + 1;
      }
    }
    const readShare = prompt > 0 ? read / prompt : 0;
    return {
      sessionId: stream.sessionId,
      model: stream.model,
      state:
        stream.items.length < this.settings.minRequests
          ? 'warming'
          : readShare < this.settings.minReadShare
            ? 'degraded'
            : 'healthy',
      requests: stream.items.length,
      readShare,
      promptTokens: prompt,
      rewrittenTokens: rewritten,
      misses,
      causes,
      lastAt: stream.items.at(-1)?.o.at ?? 0,
    };
  }
}

/**
 * The cache health of the sessions in a set of requests, in any order.
 *
 * @param observations Requests, for example from the history log.
 * @param now Epoch ms; sessions quiet for `activeMinutes` are left out.
 */
export function cacheHealthReports(
  observations: readonly CacheObservation[],
  settings: CacheHealthSettings,
  now: number,
): CacheHealthReport[] {
  const tracker = new CacheHealthTracker(settings);
  for (const o of [...observations].sort((a, b) => a.at - b.at)) {
    tracker.observe(o);
  }
  return tracker.reports(now);
}

const CAUSE_TEXT: Record<CacheMissCause, string> = {
  idle: 'a break longer than the cache lifetime',
  'tools-changed': 'the tool list changed between turns',
  'system-changed': 'the system prompt changed between turns',
  'new-context': 'a new or compacted conversation',
  'model-changed': 'the model changed',
  unknown: 'no cause visible in the token counts',
};

/** The cause seen most often among a report's misses, in words. */
export function likelyCause(report: CacheHealthReport): string | undefined {
  const top = (
    Object.entries(report.causes) as Array<[CacheMissCause, number]>
  ).sort((a, b) => b[1] - a[1])[0];
  return top ? CAUSE_TEXT[top[0]] : undefined;
}

/** A token count as people read it: 950, 12k, 1.3M. */
function tokensText(n: number): string {
  return n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);
}

/** The characters of a session id shown in reports. */
export const SESSION_LABEL_CHARS = 8;

/** One sentence for an alert or a notification. */
export function cacheAlertText(report: CacheHealthReport): string {
  const cause = likelyCause(report);
  return (
    `Prompt cache is not being reused in session ` +
    `${report.sessionId.slice(0, SESSION_LABEL_CHARS)} (${report.model}): ` +
    `${Math.round(report.readShare * 100)}% of the prompt read from cache ` +
    `over the last ${report.requests} requests, ` +
    `${tokensText(report.rewrittenTokens)} tokens rewritten` +
    (cause ? `. Likely cause: ${cause}.` : '.')
  );
}

/**
 * The lines `aipp quota status` prints. Empty when no session has cached
 * requests, so a setup that does not use a prompt cache sees nothing.
 */
export function cacheHealthLines(
  reports: readonly CacheHealthReport[],
  settings: CacheHealthSettings,
): string[] {
  if (reports.length === 0) {
    return [];
  }
  const lines = [
    `Prompt cache (sessions active in the last ${settings.activeMinutes} min):`,
  ];
  for (const r of reports) {
    const head =
      `  ${r.sessionId.slice(0, SESSION_LABEL_CHARS).padEnd(SESSION_LABEL_CHARS)}  ${r.model}  ` +
      `${Math.round(r.readShare * 100)}% read from cache over ${r.requests} ` +
      `request${r.requests === 1 ? '' : 's'}`;
    if (r.state === 'degraded') {
      const cause = likelyCause(r);
      lines.push(
        `${head}, ${tokensText(r.rewrittenTokens)} tokens rewritten  NOT REUSED` +
          (cause ? `: ${cause}` : ''),
      );
    } else {
      lines.push(
        `${head}  ${r.state === 'warming' ? 'too few to judge' : 'ok'}`,
      );
    }
  }
  return lines;
}
