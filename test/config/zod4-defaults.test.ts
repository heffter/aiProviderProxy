/**
 * Zod 4 migration regression (Task 49).
 *
 * In zod 4, `.default(value)` returns `value` as-is without parsing it, so an
 * object section declared `.default({})` would lose every nested default. The
 * schema uses `.prefault({})`, which parses the value like zod 3 did. These
 * tests fail if a section stops filling in its nested defaults. The full
 * default config was also compared byte for byte against the zod 3 schema
 * during the migration.
 */

import { describe, it, expect } from 'vitest';
import { configSchema } from '../../src/config/schema.js';

describe('nested defaults survive the zod 4 migration', () => {
  it('fills every nested default from an empty config', () => {
    const c = configSchema.parse({});
    expect(c.server).toMatchObject({ port: 4100, host: '127.0.0.1' });
    expect(c.routing.mode).toBe('standard');
    expect(c.routing.session).toEqual({
      ttlMinutes: 120,
      maxSessions: 2000,
      breakOnCompaction: false,
    });
    expect(c.routing.continuation).toEqual({ onBoundState: 'reject' });
    expect(c.routing.retry.maxRetries).toBe(2);
    expect(c.budget.onBreach).toBe('block');
    expect(c.budget.admission).toEqual({
      charsPerToken: 3,
      defaultMaxOutputTokens: 4096,
      imageTokens: 1600,
    });
    expect(c.storage.sqlite).toEqual({
      synchronous: 'full',
      busyTimeoutMs: 1000,
    });
  });

  it('fills nested defaults inside a section given as {}', () => {
    const c = configSchema.parse({ routing: {}, budget: {}, storage: {} });
    expect(c.routing.session.ttlMinutes).toBe(120);
    expect(c.routing.crossProviderCascade.triggerStatuses).toEqual([
      429, 529, 503,
    ]);
    expect(c.budget.admission.charsPerToken).toBe(3);
    expect(c.storage.sqlite.synchronous).toBe('full');
  });

  it('keeps explicit values over defaults', () => {
    const c = configSchema.parse({
      routing: { session: { ttlMinutes: 5 } },
      budget: { onBreach: 'warn' },
    });
    expect(c.routing.session).toMatchObject({
      ttlMinutes: 5,
      maxSessions: 2000,
    });
    expect(c.budget.onBreach).toBe('warn');
  });

  it('still rejects unknown keys in strict sections, with a path', () => {
    const r = configSchema.safeParse({ routing: { session: { nope: 1 } } });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0].path).toEqual(['routing', 'session']);
    expect(r.error?.issues[0].message).toContain('nope');
  });
});
