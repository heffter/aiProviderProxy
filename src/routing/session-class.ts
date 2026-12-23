/**
 * Session classes (Task 119), shadow mode.
 *
 * A coding agent sends several kinds of request under one name: the main
 * conversation, short background calls (titles, summaries), subagents,
 * and turns with a very long context. A route per class would let the
 * cheap kinds go to a cheap model. This module recognises the class of a
 * request and records, once per session and class, where a configured
 * class route WOULD have sent it. It moves nothing: a later live mode is
 * to be built on what these records show.
 *
 * The class is decided from the first request of its kind in a session
 * and never again, because a session must not change model mid-way.
 */

import { JsonlLog } from '../ops/logfile/jsonl-log.js';

/** The classes, in the order they are tested. */
export const SESSION_CLASSES = [
  'probe',
  'background',
  'subagent',
  'longContext',
  'main',
] as const;
export type SessionClass = (typeof SESSION_CLASSES)[number];

/** The classes a route can be configured for. */
export const ROUTABLE_CLASSES = [
  'background',
  'subagent',
  'longContext',
] as const;
export type RoutableClass = (typeof ROUTABLE_CLASSES)[number];

/** The `routing.sessionClasses` settings. */
export interface SessionClassSettings {
  mode: 'off' | 'shadow';
  /** A request without tools that may answer at most this much is background. */
  backgroundMaxOutputTokens: number;
  /** A system prompt that starts with one of these is a subagent's. */
  subagentMarkers: readonly string[];
  /** A request estimated at this many input tokens or more is long-context. */
  longContextTokens: number;
  /** The model each class would be routed to. */
  routes: Partial<Record<RoutableClass, string>>;
}

/** The class of a request and what decided it. */
export interface SessionClassification {
  class: SessionClass;
  why: string;
}

/** The texts of a Messages request's system prompt, in order. */
function systemTexts(system: unknown): string[] {
  if (typeof system === 'string') {
    return [system];
  }
  if (!Array.isArray(system)) {
    return [];
  }
  return system.flatMap((block) => {
    const text = (block as { text?: unknown } | null)?.text;
    return typeof text === 'string' ? [text] : [];
  });
}

/**
 * The class of a Messages request that is cheap to recognise: everything
 * but the split between a long-context and an ordinary main turn, which
 * needs a token estimate.
 *
 * @returns Undefined for a main-conversation request of either length.
 */
export function quickClass(
  body: Record<string, unknown>,
  settings: SessionClassSettings,
): SessionClassification | undefined {
  const maxTokens = body.max_tokens;
  const tools = Array.isArray(body.tools) ? body.tools.length : 0;
  if (typeof maxTokens === 'number' && maxTokens <= 1) {
    return { class: 'probe', why: 'asks for at most one token' };
  }
  if (
    typeof maxTokens === 'number' &&
    maxTokens <= settings.backgroundMaxOutputTokens &&
    tools === 0
  ) {
    return {
      class: 'background',
      why: `no tools and at most ${maxTokens} output tokens`,
    };
  }
  const marker = settings.subagentMarkers.find(
    (m) =>
      m !== '' &&
      systemTexts(body.system).some((t) => t.trimStart().startsWith(m)),
  );
  if (marker !== undefined) {
    return {
      class: 'subagent',
      why: `system prompt starts with "${marker}"`,
    };
  }
  return undefined;
}

/**
 * The class of a Messages request.
 *
 * @param inputTokens Estimates the request's input tokens; called only
 *   when no cheaper sign decides the class.
 */
export function classifySession(
  body: Record<string, unknown>,
  inputTokens: () => number,
  settings: SessionClassSettings,
): SessionClassification {
  const quick = quickClass(body, settings);
  if (quick) {
    return quick;
  }
  const estimate = inputTokens();
  return estimate >= settings.longContextTokens
    ? {
        class: 'longContext',
        why: `about ${estimate} input tokens, at or over ${settings.longContextTokens}`,
      }
    : { class: 'main', why: 'none of the other classes' };
}

/** What a class route would have done to a request. */
export type ClassOutcome =
  /** No route is configured for the class. */
  | 'no-route'
  /** The configured route names no known model. */
  | 'unknown-model'
  /** The route is the model the request was going to anyway. */
  | 'same'
  /** The request would have gone to the class route. */
  | 'would-move'
  /**
   * The route leaves the provider of a subscription request. That is
   * never done by a class; only the overflow rule moves such traffic.
   */
  | 'refused-subscription';

/** A model as routing names it. */
export interface ClassTarget {
  provider: string;
  model: string;
}

/**
 * What the class route would have done.
 *
 * @param route The model configured for the class, if any.
 * @param resolve Resolves a model name; null for an unknown one.
 * @param planned Where the request is going.
 * @param subscription Whether it travels on a subscription credential.
 */
export function classOutcome(
  route: string | undefined,
  resolve: (name: string) => ClassTarget | null,
  planned: ClassTarget,
  subscription: boolean,
): { outcome: ClassOutcome; target?: ClassTarget } {
  if (route === undefined) {
    return { outcome: 'no-route' };
  }
  const target = resolve(route);
  if (!target) {
    return { outcome: 'unknown-model' };
  }
  if (target.provider === planned.provider && target.model === planned.model) {
    return { outcome: 'same', target };
  }
  if (subscription && target.provider !== planned.provider) {
    return { outcome: 'refused-subscription', target };
  }
  return { outcome: 'would-move', target };
}

/** The shadow log, in the aipp data directory. */
export const SESSION_CLASS_FILE = 'session-classes.jsonl';

/** One line of the shadow log: a class seen for the first time in a session. */
export interface SessionClassRecord {
  /** ISO time of the request. */
  ts: string;
  sessionId: string;
  class: SessionClass;
  why: string;
  /** The model the client asked for. */
  requested: string;
  /** `provider/model` the request went to. */
  planned: string;
  subscription: boolean;
  outcome: ClassOutcome;
  /** `provider/model` of the class route, when one is configured and known. */
  route?: string;
}

/** Options for {@link SessionClassRecorder}. */
export interface SessionClassRecorderOptions {
  file: string;
  /** Time a record waits in memory before it is written, ms. */
  flushIntervalMs?: number;
  /** How many session and class pairs to remember before starting over. */
  maxEntries?: number;
}

/** Appends one record per session and class to the shadow log. */
export class SessionClassRecorder {
  private readonly seen = new Set<string>();
  private readonly maxEntries: number;
  /** The log file, for retention. */
  readonly log: JsonlLog;

  constructor(options: SessionClassRecorderOptions) {
    this.maxEntries = options.maxEntries ?? 20_000;
    this.log = new JsonlLog({
      file: options.file,
      ...(options.flushIntervalMs !== undefined
        ? { flushIntervalMs: options.flushIntervalMs }
        : {}),
    });
  }

  /** Write the records accepted so far (shutdown, tests). Never rejects. */
  flush(): Promise<void> {
    return this.log.flush();
  }

  /** Whether this class was already recorded for the session. */
  has(sessionId: string, sessionClass: SessionClass): boolean {
    return this.seen.has(`${sessionId}\n${sessionClass}`);
  }

  /**
   * Whether the session's main conversation was already classed, as an
   * ordinary or a long-context one. It is classed once: a session that
   * grows long does not become another class.
   */
  hasConversation(sessionId: string): boolean {
    return this.has(sessionId, 'main') || this.has(sessionId, 'longContext');
  }

  /** Append a record. Never throws: a full disk must not fail a request. */
  record(rec: SessionClassRecord): void {
    if (this.seen.size >= this.maxEntries) {
      this.seen.clear();
    }
    this.seen.add(`${rec.sessionId}\n${rec.class}`);
    this.log.append(rec);
  }
}

/** Counts for one class in a report. */
export interface ClassCounts {
  class: SessionClass;
  /** Sessions the class was seen in. */
  sessions: number;
  outcomes: Partial<Record<ClassOutcome, number>>;
  /** The moves the route would have made, `from -> to`, most frequent first. */
  moves: Array<{ move: string; sessions: number }>;
}

/**
 * Summarise the shadow log.
 *
 * @param records The log's lines, in any order.
 * @param since Only records at or after this time count.
 */
export function buildSessionClassReport(
  records: readonly SessionClassRecord[],
  since: Date,
): ClassCounts[] {
  const first = new Map<string, SessionClassRecord>();
  for (const rec of [...records].sort((a, b) => a.ts.localeCompare(b.ts))) {
    if (Date.parse(rec.ts) < since.getTime()) {
      continue;
    }
    // A restart forgets what was recorded; the first record of a session
    // and class is the decision.
    const key = `${rec.sessionId}\n${rec.class}`;
    if (!first.has(key)) {
      first.set(key, rec);
    }
  }
  return SESSION_CLASSES.flatMap((sessionClass) => {
    const mine = [...first.values()].filter((r) => r.class === sessionClass);
    if (mine.length === 0) {
      return [];
    }
    const outcomes: Partial<Record<ClassOutcome, number>> = {};
    const moves = new Map<string, number>();
    for (const rec of mine) {
      outcomes[rec.outcome] = (outcomes[rec.outcome] ?? 0) + 1;
      if (rec.outcome === 'would-move' && rec.route) {
        const move = `${rec.planned} -> ${rec.route}`;
        moves.set(move, (moves.get(move) ?? 0) + 1);
      }
    }
    return [
      {
        class: sessionClass,
        sessions: mine.length,
        outcomes,
        moves: [...moves.entries()]
          .map(([move, sessions]) => ({ move, sessions }))
          .sort(
            (a, b) => b.sessions - a.sessions || a.move.localeCompare(b.move),
          ),
      },
    ];
  });
}

const OUTCOME_TEXT: Record<ClassOutcome, string> = {
  'no-route': 'no route configured',
  'unknown-model': 'route names an unknown model',
  same: 'already on the class route',
  'would-move': 'would move',
  'refused-subscription': 'would stay: the route leaves the subscription',
};

/** The words for an outcome. */
export function outcomeText(outcome: ClassOutcome): string {
  return OUTCOME_TEXT[outcome];
}

/** The lines `aipp policy classes` prints. */
export function sessionClassLines(
  report: readonly ClassCounts[],
  days: number,
): string[] {
  if (report.length === 0) {
    return [
      `No session classes recorded in the last ${days} day${days === 1 ? '' : 's'}. ` +
        'Set routing.sessionClasses.mode to "shadow" to record them.',
    ];
  }
  const lines = [
    `Session classes, last ${days} day${days === 1 ? '' : 's'} (shadow: nothing was moved):`,
  ];
  for (const entry of report) {
    const outcomes = (
      Object.entries(entry.outcomes) as Array<[ClassOutcome, number]>
    )
      .map(([outcome, count]) => `${count} ${OUTCOME_TEXT[outcome]}`)
      .join('; ');
    lines.push(
      `  ${entry.class.padEnd(11)} ${String(entry.sessions).padStart(5)} session${entry.sessions === 1 ? ' ' : 's'}  ${outcomes}`,
    );
    for (const { move, sessions } of entry.moves) {
      lines.push(`      ${String(sessions).padStart(5)}  ${move}`);
    }
  }
  return lines;
}
