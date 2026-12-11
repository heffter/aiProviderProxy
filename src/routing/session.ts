/**
 * Session binding store (Task 38, PRD s7.3).
 *
 * In the model-switching routing modes (`complexity`, `auto`, `cascade`) the
 * router may pick a different model on every request. A session that started
 * on one model is kept there: switching mid-conversation throws away the
 * provider's prompt cache and can strand provider-bound state (signed
 * thinking, encrypted reasoning). Explicit and passthrough routing is never
 * pinned (OD-6).
 *
 * The store also remembers, for every session, the provider and account that
 * served its last turn. That is the origin of any bound state the next turn
 * carries, and it keeps the session on that account.
 *
 * Bindings live in memory, bounded by a TTL and an entry cap (least recently
 * used is evicted first). A restart forgets them: the next turn of a session
 * is routed afresh and pinned again, and the continuation guard still refuses
 * replay of bound state on the wrong provider.
 */

import { createHash } from 'node:crypto';

/** The routing modes in which sessions are pinned. */
export const PINNING_MODES: ReadonlySet<string> = new Set([
  'complexity',
  'auto',
  'cascade',
]);

/** The hop a session is pinned to. */
export interface SessionPin {
  provider: string;
  model: string;
  /** Why the pin was taken (the routing reason of the first turn). */
  reason: string;
}

/** Where a session's last turn was served. */
export interface ServedBy {
  provider: string;
  account?: string;
  /** The credential class that served the turn (Task 56). */
  credential?: string;
}

/** Everything the gateway remembers about one session. */
export interface SessionBinding {
  /** Present only in a pinning mode. */
  pin?: SessionPin;
  lastServed?: ServedBy;
  /** The API surface the binding belongs to. */
  surface: string;
  /** Routing configuration the pin was taken under. */
  policyVersion: string;
  /** Messages in the last turn, to recognize a compaction. */
  messageCount: number;
  createdAt: number;
  lastUsedAt: number;
}

/** Store limits. */
export interface SessionStoreOptions {
  ttlMs: number;
  maxEntries: number;
  now?: () => number;
}

/**
 * The binding key. A session's bindings are separate per surface and per
 * requested model, so an explicit model switch by the client (for example
 * `/model` in Claude Code) starts a new binding instead of being overridden.
 */
export function sessionKey(
  sessionId: string,
  surface: string,
  requestedModel: string,
): string {
  return `${surface}\u0000${requestedModel}\u0000${sessionId}`;
}

/**
 * The key of a session's origin record: where its last turn was served,
 * whatever model it asked for (Task 55). Bound state follows the provider
 * that served the turn, so a model switch must not forget it.
 */
export function originKey(sessionId: string, surface: string): string {
  return `${surface}\u0000\u0001origin\u0000${sessionId}`;
}

/**
 * A short, stable version of the routing configuration. A pin taken under a
 * different configuration is discarded, so editing routing rules takes
 * effect on running sessions at their next turn.
 */
export function policyVersion(...parts: unknown[]): string {
  return createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, 16);
}

/** In-memory session bindings with TTL and LRU eviction. */
export class SessionBindingStore {
  private readonly entries = new Map<string, SessionBinding>();
  private readonly now: () => number;

  constructor(private readonly options: SessionStoreOptions) {
    this.now = options.now ?? Date.now;
  }

  /** The live binding for `key`, refreshed as most recently used. */
  get(key: string): SessionBinding | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    if (this.now() - entry.lastUsedAt > this.options.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Re-insert to move it to the end of the iteration (LRU) order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  /** Store or replace a binding, evicting the least recently used. */
  set(key: string, binding: SessionBinding): void {
    this.entries.delete(key);
    this.entries.set(key, binding);
    while (this.entries.size > this.options.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }

  /** Current time from the injected clock. */
  timestamp(): number {
    return this.now();
  }
}
