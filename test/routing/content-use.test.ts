/**
 * Content-use guard (Task 80): only `no-training` is dispatched on aipp's
 * configured keys; `unknown` is refused like `training`.
 */
import { describe, it, expect } from 'vitest';
import {
  checkContentUse,
  BUILTIN_CONTENT_USE,
  type ContentUseRecord,
} from '../../src/routing/content-use.js';

const configured = (provider: string, account = 'default') => ({
  provider,
  account,
  credential: 'configured' as const,
});

describe('checkContentUse', () => {
  it('allows the built-in no-training providers', () => {
    for (const provider of ['anthropic', 'openai', 'bedrock']) {
      const d = checkContentUse([], configured(provider));
      expect(d).toMatchObject({ allowed: true, use: 'no-training' });
      expect(d.reason).toBe(`content-use:no-training:${provider}/default`);
    }
  });

  it('refuses Google, built in as training, on every account', () => {
    expect(checkContentUse([], configured('google'))).toMatchObject({
      allowed: false,
      use: 'training',
      reason: 'content-use:training:google/default',
    });
    expect(checkContentUse([], configured('google', 'work')).allowed).toBe(
      false,
    );
  });

  it('refuses a provider nobody has recorded, as unknown', () => {
    for (const provider of ['zai', 'deepseek', 'together', 'openrouter']) {
      const d = checkContentUse([], configured(provider));
      expect(d).toMatchObject({
        allowed: false,
        use: 'unknown',
        reason: `content-use:unknown:${provider}/default`,
      });
      expect(d.record).toBeUndefined();
    }
  });

  it('lets a configured record mark one billed Google account no-training', () => {
    const records: ContentUseRecord[] = [
      {
        provider: 'google',
        account: 'billed',
        use: 'no-training',
        evidence: 'Cloud Billing on',
      },
    ];
    expect(
      checkContentUse(records, configured('google', 'billed')),
    ).toMatchObject({ allowed: true, use: 'no-training' });
    // Other Google accounts keep the built-in training record.
    expect(checkContentUse(records, configured('google')).allowed).toBe(false);
  });

  it('prefers the most specific configured record', () => {
    const records: ContentUseRecord[] = [
      { provider: '*', account: '*', use: 'no-training' },
      { provider: 'zai', use: 'training' },
    ];
    expect(checkContentUse(records, configured('zai')).allowed).toBe(false);
    expect(checkContentUse(records, configured('deepseek')).allowed).toBe(true);
  });

  it('lets a configured record withdraw a built-in no-training provider', () => {
    const d = checkContentUse(
      [{ provider: 'openai', account: '*', use: 'unknown' }],
      configured('openai'),
    );
    expect(d).toMatchObject({ allowed: false, use: 'unknown' });
  });

  it('treats an explicit unknown record like a missing one', () => {
    const d = checkContentUse(
      [{ provider: 'zai', use: 'unknown' }],
      configured('zai'),
    );
    expect(d.allowed).toBe(false);
    expect(d.record).toEqual({ provider: 'zai', use: 'unknown' });
  });

  it("exempts the client's own credential and the subscription", () => {
    for (const credential of ['client', 'subscription'] as const) {
      const d = checkContentUse([], {
        provider: 'google',
        account: 'default',
        credential,
      });
      expect(d.allowed).toBe(true);
      expect(d.use).toBeUndefined();
      expect(d.reason).toBe(`content-use:exempt:google/default/${credential}`);
    }
  });

  it('cites evidence on every built-in record', () => {
    for (const record of BUILTIN_CONTENT_USE) {
      expect(record.evidence?.length ?? 0).toBeGreaterThan(20);
    }
  });
});
