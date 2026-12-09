/**
 * Session binding store (Task 38): keys, TTL, LRU bound, policy version.
 */

import { describe, it, expect } from 'vitest';
import {
  SessionBindingStore,
  policyVersion,
  sessionKey,
  type SessionBinding,
} from '../../src/routing/session.js';

function binding(at: number): SessionBinding {
  return {
    surface: 'anthropic_messages',
    policyVersion: 'v',
    messageCount: 1,
    createdAt: at,
    lastUsedAt: at,
  };
}

describe('SessionBindingStore', () => {
  it('expires a binding after the TTL since its last use', () => {
    let now = 0;
    const store = new SessionBindingStore({
      ttlMs: 100,
      maxEntries: 10,
      now: () => now,
    });
    store.set('k', binding(0));
    now = 100;
    expect(store.get('k')).toBeDefined();
    now = 101;
    expect(store.get('k')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('evicts the least recently used entry beyond the cap', () => {
    const store = new SessionBindingStore({
      ttlMs: 1e9,
      maxEntries: 2,
      now: () => 0,
    });
    store.set('a', binding(0));
    store.set('b', binding(0));
    store.get('a'); // a is now the most recently used
    store.set('c', binding(0));
    expect(store.get('b')).toBeUndefined();
    expect(store.get('a')).toBeDefined();
    expect(store.get('c')).toBeDefined();
  });

  it('deletes and reports the clock', () => {
    const store = new SessionBindingStore({
      ttlMs: 1,
      maxEntries: 1,
      now: () => 42,
    });
    store.set('a', binding(42));
    store.delete('a');
    expect(store.size).toBe(0);
    expect(store.timestamp()).toBe(42);
  });
});

describe('sessionKey and policyVersion', () => {
  it('separates surfaces and requested models', () => {
    const keys = new Set([
      sessionKey('s', 'anthropic_messages', 'claude-sonnet-4-5'),
      sessionKey('s', 'openai_chat', 'claude-sonnet-4-5'),
      sessionKey('s', 'anthropic_messages', 'claude-opus-4-6'),
      sessionKey('t', 'anthropic_messages', 'claude-sonnet-4-5'),
    ]);
    expect(keys.size).toBe(4);
  });

  it('changes when the routing configuration changes', () => {
    expect(policyVersion({ mode: 'complexity' })).toBe(
      policyVersion({ mode: 'complexity' }),
    );
    expect(policyVersion({ mode: 'complexity' })).not.toBe(
      policyVersion({ mode: 'auto' }),
    );
  });
});
