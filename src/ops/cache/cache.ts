/**
 * Response cache (epic AIPP-11, subtask 11.4; FR-IDENT-006, NFR-PRIV-003).
 *
 * Exact-match caching keyed by a SHA-256 over the canonical request fields that
 * affect the response (model, system, messages, tools, sampling params). The
 * cached body is gzip-compressed and stored in a SQLite index with a TTL and a
 * size budget (LRU-ish eviction of the oldest entries). Only deterministic
 * requests are cached (an explicit temperature 0; unset temperature only when
 * `unsetTemperatureIsDeterministic` is opted in), so a cache hit is a faithful
 * replay. A cache hit consumed no provider tokens, so the caller emits a
 * local-only event that is excluded from Tokemetry export.
 *
 * Task 29 (OD-4): the cache is OFF by default, and the key includes the request
 * scope (a fingerprint of the upstream credential, the anthropic-beta and
 * anthropic-version headers) so a response is never replayed to another
 * account or to a request with different beta features.
 */

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import type Database from 'better-sqlite3';
import { applySqlitePragmas, migrate, openDb, pingDb } from '../sqlite.js';
import { dataFile } from '../trackers/paths.js';

/**
 * Request context outside the body that changes what the upstream returns, or
 * who may see it. `credential` must be a non-secret fingerprint (see
 * {@link credentialFingerprint}), never the credential itself.
 */
export interface CacheScope {
  credential?: string;
  anthropicBeta?: string;
  anthropicVersion?: string;
  /**
   * The tools the tool policy stripped, if any (Task 54.10): requests with
   * the same body but different tool decisions must not share an answer.
   */
  toolsDenied?: string;
  /**
   * The client surface, when it is not `/v1/messages` (Task 108). The same
   * JSON can be a valid Messages body and a valid Chat Completions body;
   * their answers differ in format and must not be shared. Left out for
   * Messages so that keys stored before this field existed still match.
   */
  surface?: string;
  /** The `provider/model` that answers (Task 141); not always the body's. */
  servedBy?: string;
}

/** A one-way, non-reversible fingerprint of a credential for cache scoping. */
export function credentialFingerprint(secret: string): string {
  return createHash('sha256')
    .update(`aipp-cache-scope:${secret}`)
    .digest('hex');
}

/**
 * SHA-256 cache key over the whole request body (top-level keys sorted) plus
 * the request scope. Every field is keyed (Task 54.10): an allowlist missed
 * fields that change the answer, such as `output_format` or `mcp_servers`,
 * and a field the gateway does not know costs at most a cache miss.
 */
export function computeCacheKey(
  body: Record<string, unknown>,
  scope: CacheScope = {},
): string {
  const ordered: Record<string, unknown> = {};
  for (const k of Object.keys(body).sort()) {
    if (body[k] !== undefined) {
      ordered[k] = body[k];
    }
  }
  const scoped = {
    body: ordered,
    scope: {
      credential: scope.credential ?? null,
      anthropicBeta: scope.anthropicBeta ?? null,
      anthropicVersion: scope.anthropicVersion ?? null,
      toolsDenied: scope.toolsDenied ?? null,
      ...(scope.surface ? { surface: scope.surface } : {}),
      ...(scope.servedBy ? { servedBy: scope.servedBy } : {}),
    },
  };
  return createHash('sha256').update(JSON.stringify(scoped)).digest('hex');
}

/**
 * True when a request is deterministic: an explicit temperature of 0. An unset
 * temperature means the provider default (usually 1), so it counts only when
 * `unsetIsDeterministic` is opted in.
 */
export function isDeterministic(
  body: Record<string, unknown>,
  unsetIsDeterministic = false,
): boolean {
  const temp = body.temperature;
  if (temp === undefined || temp === null) {
    return unsetIsDeterministic;
  }
  return temp === 0;
}

/** Response-cache configuration. */
export interface CacheConfig {
  enabled: boolean;
  /** Maximum on-disk cache size in MB before eviction. */
  maxSizeMb: number;
  /** Default entry TTL in seconds. */
  defaultTtlSeconds: number;
  /** Cache only deterministic requests (explicit temperature 0). */
  onlyWhenDeterministic: boolean;
  /** Also treat an unset temperature as deterministic (opt-in, Task 29). */
  unsetTemperatureIsDeterministic?: boolean;
}

/** The default cache configuration (disabled, Task 29 / OD-4). */
export const DEFAULT_CACHE_CONFIG: CacheConfig = {
  enabled: false,
  maxSizeMb: 100,
  defaultTtlSeconds: 3600,
  onlyWhenDeterministic: true,
};

/** Cache counters. */
export interface CacheStats {
  entries: number;
  hits: number;
  misses: number;
  sizeBytes: number;
}

export interface ResponseCacheOptions {
  dir?: string;
  database?: Database.Database;
  now?: () => number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cache_entries (
  hash TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  body BLOB NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cache_created ON cache_entries(created_at);`;

export class ResponseCache {
  private config: CacheConfig;
  private readonly db: Database.Database;
  private readonly now: () => number;
  private hits = 0;
  private misses = 0;

  constructor(
    config: CacheConfig = DEFAULT_CACHE_CONFIG,
    options: ResponseCacheOptions = {},
  ) {
    this.config = config;
    this.now = options.now ?? Date.now;
    if (options.database) {
      this.db = applySqlitePragmas(options.database);
    } else {
      const path = dataFile('cache/index.db', options.dir);
      mkdirSync(dirname(path), { recursive: true });
      this.db = openDb(path);
    }
    migrate(this.db, 'response cache', [
      { name: 'response cache tables', up: (db) => db.exec(SCHEMA) },
    ]);
  }

  updateConfig(config: CacheConfig): void {
    this.config = config;
  }

  /**
   * Whether a request should skip the cache entirely: disabled, or a
   * non-deterministic request when only deterministic caching is allowed.
   */
  shouldBypass(body: Record<string, unknown>): boolean {
    if (!this.config.enabled) {
      return true;
    }
    return (
      this.config.onlyWhenDeterministic &&
      !isDeterministic(
        body,
        this.config.unsetTemperatureIsDeterministic ?? false,
      )
    );
  }

  /** A cached response body for a key, or undefined on miss/expiry. */
  get(key: string): unknown | undefined {
    const row = this.db
      .prepare('SELECT body, expires_at FROM cache_entries WHERE hash = ?')
      .get(key) as { body: Buffer; expires_at: number } | undefined;
    if (!row || row.expires_at <= this.now()) {
      if (row) {
        this.db.prepare('DELETE FROM cache_entries WHERE hash = ?').run(key);
      }
      this.misses += 1;
      return undefined;
    }
    this.db
      .prepare(
        'UPDATE cache_entries SET hit_count = hit_count + 1 WHERE hash = ?',
      )
      .run(key);
    this.hits += 1;
    return JSON.parse(gunzipSync(row.body).toString('utf8')) as unknown;
  }

  /** Store a response body under a key, then evict to the size budget. */
  set(key: string, model: string, body: unknown, ttlSeconds?: number): void {
    if (!this.config.enabled) {
      return;
    }
    const gz = gzipSync(Buffer.from(JSON.stringify(body), 'utf8'));
    const nowMs = this.now();
    const ttl = (ttlSeconds ?? this.config.defaultTtlSeconds) * 1000;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO cache_entries
           (hash, model, body, size, created_at, expires_at, hit_count)
         VALUES (?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(key, model, gz, gz.length, nowMs, nowMs + ttl);
    this.evict();
  }

  private evict(): void {
    const budget = this.config.maxSizeMb * 1_000_000;
    let total = this.totalSize();
    if (total <= budget) {
      return;
    }
    const rows = this.db
      .prepare('SELECT hash, size FROM cache_entries ORDER BY created_at ASC')
      .all() as Array<{ hash: string; size: number }>;
    for (const row of rows) {
      if (total <= budget) {
        break;
      }
      this.db.prepare('DELETE FROM cache_entries WHERE hash = ?').run(row.hash);
      total -= row.size;
    }
  }

  private totalSize(): number {
    const { s } = this.db
      .prepare('SELECT COALESCE(SUM(size), 0) AS s FROM cache_entries')
      .get() as { s: number };
    return s;
  }

  getStats(): CacheStats {
    const { c } = this.db
      .prepare('SELECT COUNT(*) AS c FROM cache_entries')
      .get() as { c: number };
    return {
      entries: c,
      hits: this.hits,
      misses: this.misses,
      sizeBytes: this.totalSize(),
    };
  }

  /** Remove every entry. */
  clear(): void {
    this.db.prepare('DELETE FROM cache_entries').run();
  }

  /** Throws unless the database answers a query (readiness, Task 115). */
  ping(): void {
    pingDb(this.db);
  }

  close(): void {
    this.db.close();
  }
}
