/**
 * Sessions sink (epic AIPP-3, subtask 3.4).
 *
 * Upserts per-session aggregates into sessions.db (SQLite) keyed by session id
 * (X-Claude-Code-Session-Id or an upstream-assigned synthetic id, already
 * resolved onto the event). Events without a session id are ignored. No prompt
 * content is stored.
 *
 * Unknown usage (Task 32: a provider that reports no token counts) is never
 * summed as zero: known counts are added, and each request with an unknown
 * count is counted in `unknown_usage_count`, so the token totals of such a
 * session are a lower bound (Task 86).
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type Database from 'better-sqlite3';
import {
  addColumnIfMissing,
  applySqlitePragmas,
  migrate,
  openDb,
  type Migration,
  pingDb,
} from '../sqlite.js';
import type { UsageEventSink } from '../../lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../../lifecycle/usage-event.js';
import { dataFile, DATA_FILES } from './paths.js';

/** Aggregated per-session row. */
export interface SessionRow {
  session_id: string;
  first_seen: string;
  last_seen: string;
  request_count: number;
  input_tokens: number;
  output_tokens: number;
  /** Requests whose input or output token count was unknown (Task 86). */
  unknown_usage_count: number;
}

export interface SessionsSinkOptions {
  dir?: string;
  /** Inject an open database (e.g. `new Database(':memory:')`) for tests. */
  database?: Database.Database;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  unknown_usage_count INTEGER NOT NULL DEFAULT 0
);`;

const UPSERT = `
INSERT INTO sessions (session_id, first_seen, last_seen, request_count, input_tokens, output_tokens, unknown_usage_count)
VALUES (@session_id, @ts, @ts, 1, @input, @output, @unknown)
ON CONFLICT(session_id) DO UPDATE SET
  last_seen = @ts,
  request_count = request_count + 1,
  input_tokens = input_tokens + @input,
  output_tokens = output_tokens + @output,
  unknown_usage_count = unknown_usage_count + @unknown;`;

/** The sessions schema, step by step (Task 114). */
const MIGRATIONS: readonly Migration[] = [
  { name: 'sessions table', up: (db) => db.exec(SCHEMA) },
  {
    // A sessions.db created before Task 86 lacks the column. Adding it
    // with a default keeps every row.
    name: 'sessions.unknown_usage_count',
    up: (db) => {
      addColumnIfMissing(
        db,
        'sessions',
        'unknown_usage_count',
        'INTEGER NOT NULL DEFAULT 0',
      );
    },
  },
];

export class SessionsSink implements UsageEventSink {
  readonly name = 'sessions';
  private readonly db: Database.Database;

  constructor(options: SessionsSinkOptions = {}) {
    if (options.database) {
      this.db = applySqlitePragmas(options.database);
    } else {
      const path = dataFile(DATA_FILES.sessions, options.dir);
      mkdirSync(dirname(path), { recursive: true });
      this.db = openDb(path);
    }
    migrate(this.db, 'sessions', MIGRATIONS);
  }

  /** Remove sessions last seen before a time, ms (Task 143). */
  prune(before: number): void {
    this.db
      .prepare('DELETE FROM sessions WHERE last_seen < ?')
      .run(new Date(before).toISOString());
  }

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    if (!event.sessionId) {
      return;
    }
    this.db.prepare(UPSERT).run({
      session_id: event.sessionId,
      ts: event.timestampCompleted,
      input: event.inputTokens ?? 0,
      output: event.outputTokens ?? 0,
      unknown:
        event.inputTokens === null ||
        event.inputTokens === undefined ||
        event.outputTokens === null ||
        event.outputTokens === undefined
          ? 1
          : 0,
    });
  }

  /** Read a session row (for tests/diagnostics). */
  read(sessionId: string): SessionRow | undefined {
    return this.db
      .prepare('SELECT * FROM sessions WHERE session_id = ?')
      .get(sessionId) as SessionRow | undefined;
  }

  /** Throws unless the database answers a query (readiness, Task 115). */
  ping(): void {
    pingDb(this.db);
  }

  close(): void {
    this.db.close();
  }
}
