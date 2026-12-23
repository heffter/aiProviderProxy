/**
 * Data for the dashboard's second-generation views (Task 123): sessions
 * and their timelines, the route one request took, and the outbox's dead
 * letters. Read-only and local; nothing here performs network I/O.
 *
 * None of these views returns request or response content. Content is
 * shown by the run view alone (`getRun`), and only while content logging
 * is on.
 */

import { existsSync } from 'node:fs';
import type { TokemetryOutbox } from '../../integrations/tokemetry/outbox.js';
import type { HistoryEntry } from '../trackers/history-sink.js';
import type { RoutingLogRecord } from '../trackers/routing-log-sink.js';
import { HISTORY_CHUNK_BYTES, readHistory, scanBackward } from './data.js';

/** How many of the newest requests the session list is built from. */
export const SESSION_SCAN_RUNS = 5000;

/** Most sessions the list returns. */
export const SESSION_LIST_LIMIT = 50;

/** Most requests one session's timeline returns. */
export const SESSION_TIMELINE_LIMIT = 500;

/** Most dead letters the dead-letter view lists one by one. */
export const DEAD_LETTER_LIST_LIMIT = 50;

/**
 * How many lines without a match the route lookup reads on, once it has
 * found the request, before it stops. A request's attempts are written
 * close together; other requests' attempts can lie between them.
 */
export const ROUTE_SCAN_SLACK_LINES = 2000;

/** One session, as the session list shows it. */
export interface SessionSummary {
  sessionId: string;
  /** ISO time of its first and its last request among those scanned. */
  firstAt: string;
  lastAt: string;
  requests: number;
  failures: number;
  /** Estimated cost; requests without an estimate add nothing. */
  costUsd: number;
  /** Known token counts; requests with unknown usage add nothing. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Models and providers that served it, most used first. */
  models: string[];
  providers: string[];
  /** Local keys (Task 122) its requests presented. */
  clientKeys: string[];
}

/** Names by how often they were counted, most often first. */
function ranked(counts: Map<string, number>): string[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([name]) => name);
}

/**
 * The sessions seen in the newest requests, most recently active first.
 * Requests without a session id are not part of any session.
 */
export async function listSessions(
  historyPath: string,
  options: { scan?: number; limit?: number; chunkBytes?: number } = {},
): Promise<SessionSummary[]> {
  const runs = await readHistory(
    historyPath,
    options.scan ?? SESSION_SCAN_RUNS,
    { dropContent: true, chunkBytes: options.chunkBytes },
  );
  interface Building extends SessionSummary {
    modelCounts: Map<string, number>;
    providerCounts: Map<string, number>;
    keyCounts: Map<string, number>;
  }
  const sessions = new Map<string, Building>();
  // Newest first: a session's first sighting carries its last request.
  for (const run of runs) {
    if (!run.sessionId) {
      continue;
    }
    let s = sessions.get(run.sessionId);
    if (!s) {
      s = {
        sessionId: run.sessionId,
        firstAt: run.timestamp,
        lastAt: run.timestamp,
        requests: 0,
        failures: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        models: [],
        providers: [],
        clientKeys: [],
        modelCounts: new Map(),
        providerCounts: new Map(),
        keyCounts: new Map(),
      };
      sessions.set(run.sessionId, s);
    }
    s.firstAt = run.timestamp;
    s.requests += 1;
    if (!run.success) {
      s.failures += 1;
    }
    s.costUsd += run.costEstimateUsd ?? 0;
    s.inputTokens += run.inputTokens ?? 0;
    s.outputTokens += run.outputTokens ?? 0;
    s.cacheReadTokens += run.cacheReadTokens ?? 0;
    const bump = (counts: Map<string, number>, name: string | undefined) => {
      if (name) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    };
    bump(s.modelCounts, run.routedModel);
    bump(s.providerCounts, run.provider);
    bump(s.keyCounts, run.clientKey);
  }
  return [...sessions.values()]
    .slice(0, options.limit ?? SESSION_LIST_LIMIT)
    .map(({ modelCounts, providerCounts, keyCounts, ...s }) => ({
      ...s,
      models: ranked(modelCounts),
      providers: ranked(providerCounts),
      clientKeys: ranked(keyCounts),
    }));
}

/**
 * One session's requests, oldest first, without content. Looks through
 * the same newest requests as the session list, so every session the list
 * shows has a timeline.
 */
export async function sessionTimeline(
  historyPath: string,
  sessionId: string,
  options: { scan?: number; limit?: number; chunkBytes?: number } = {},
): Promise<HistoryEntry[]> {
  const runs = await readHistory(
    historyPath,
    options.scan ?? SESSION_SCAN_RUNS,
    { dropContent: true, chunkBytes: options.chunkBytes },
  );
  return runs
    .filter((run) => run.sessionId === sessionId)
    .slice(0, options.limit ?? SESSION_TIMELINE_LIMIT)
    .reverse();
}

/**
 * The attempts one request made, in order, from the routing log: where it
 * went, why, what was skipped and how each attempt ended.
 *
 * @returns Empty when the routing log has no record of the request.
 */
export async function routeOfRun(
  routingLogPath: string,
  logicalRequestId: string,
  options: { chunkBytes?: number; slackLines?: number } = {},
): Promise<RoutingLogRecord[]> {
  if (!existsSync(routingLogPath)) {
    return [];
  }
  const needle = Buffer.from(JSON.stringify(logicalRequestId), 'utf8');
  const slack = options.slackLines ?? ROUTE_SCAN_SLACK_LINES;
  const found: RoutingLogRecord[] = [];
  let sinceMatch = 0;
  await scanBackward(
    routingLogPath,
    (line) => {
      if (line.includes(needle)) {
        try {
          const record = JSON.parse(line.toString('utf8')) as RoutingLogRecord;
          // The id can also appear in another field of another request.
          if (record.logicalRequestId === logicalRequestId) {
            found.push(record);
            sinceMatch = 0;
            return true;
          }
        } catch {
          // A torn line is not a record.
        }
      }
      if (found.length > 0) {
        sinceMatch += 1;
      }
      return sinceMatch < slack;
    },
    options.chunkBytes ?? HISTORY_CHUNK_BYTES,
  );
  return found.sort((a, b) => a.attemptIndex - b.attemptIndex);
}

/** One dead letter, without its payload. */
export interface DeadLetterRow {
  id: number;
  eventId: string;
  attempts: number;
  lastError: string | null;
  /** ms since the epoch. */
  createdAt: number;
  deadAt: number | null;
  /** From the event, for telling rows apart; never content. */
  provider?: string;
  model?: string;
  logicalRequestId?: string;
}

/** The dead letters of the outbox, for the dashboard. */
export interface DeadLetterView {
  total: number;
  /** Dead rows by their last error, most frequent first. */
  byError: Array<{ error: string; count: number }>;
  /** The oldest rows, at most {@link DEAD_LETTER_LIST_LIMIT}. */
  rows: DeadLetterRow[];
}

/** What is dead-lettered and why. */
export function deadLetterView(
  outbox: Pick<TokemetryOutbox, 'deadLetters' | 'deadSummary'>,
  limit = DEAD_LETTER_LIST_LIMIT,
): DeadLetterView {
  const dead = outbox.deadLetters();
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
  return {
    total: dead.length,
    // Most frequent first, as the outbox returns them.
    byError: outbox
      .deadSummary()
      .map((d) => ({ error: d.error, count: d.count })),
    rows: dead.slice(0, limit).map((row) => {
      let event: Record<string, unknown> = {};
      try {
        event = (JSON.parse(row.payload) ?? {}) as Record<string, unknown>;
      } catch {
        // A payload that does not parse is still a dead letter.
      }
      const provider = text(event.provider);
      const model = text(event.routedModel);
      const logicalRequestId = text(event.logicalRequestId);
      return {
        id: row.id,
        eventId: row.event_id,
        attempts: row.attempts,
        lastError: row.last_error,
        createdAt: row.created_at,
        deadAt: row.dead_at,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(logicalRequestId ? { logicalRequestId } : {}),
      };
    }),
  };
}
