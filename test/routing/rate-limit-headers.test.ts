/**
 * Reading a provider's rate-limit headers (Task 106).
 */

import { describe, it, expect } from 'vitest';
import {
  parseDurationMs,
  retryAfterHeader,
  retryAfterMs,
} from '../../src/routing/rate-limit-headers.js';

const NOW = Date.parse('2026-12-23T10:00:00Z');

describe('retryAfterMs', () => {
  it('reads retry-after in seconds, whole or fractional', () => {
    expect(retryAfterMs({ 'retry-after': '12' }, NOW)).toBe(12_000);
    expect(retryAfterMs({ 'retry-after': ' 0.5 ' }, NOW)).toBe(500);
    expect(retryAfterMs({ 'retry-after': '0' }, NOW)).toBe(0);
  });

  it('reads retry-after as an HTTP date', () => {
    expect(
      retryAfterMs({ 'retry-after': 'Wed, 23 Dec 2026 10:01:30 GMT' }, NOW),
    ).toBe(90_000);
    // A date in the past is "now", never a negative wait.
    expect(
      retryAfterMs({ 'retry-after': 'Wed, 23 Dec 2026 09:00:00 GMT' }, NOW),
    ).toBe(0);
  });

  it('returns undefined when there is no signal', () => {
    expect(retryAfterMs({}, NOW)).toBeUndefined();
    expect(retryAfterMs({ 'retry-after': 'soon' }, NOW)).toBeUndefined();
  });

  it('reads the reset of an empty Anthropic bucket', () => {
    expect(
      retryAfterMs(
        {
          'anthropic-ratelimit-requests-remaining': '0',
          'anthropic-ratelimit-requests-reset': '2026-12-23T10:00:20Z',
        },
        NOW,
      ),
    ).toBe(20_000);
  });

  it('ignores the reset of a bucket that still has room', () => {
    expect(
      retryAfterMs(
        {
          'anthropic-ratelimit-requests-remaining': '41',
          'anthropic-ratelimit-requests-reset': '2026-12-23T10:00:20Z',
          'x-ratelimit-remaining-tokens': '9000',
          'x-ratelimit-reset-tokens': '6m0s',
        },
        NOW,
      ),
    ).toBeUndefined();
  });

  it('waits for the latest reset when several buckets are empty', () => {
    expect(
      retryAfterMs(
        {
          'anthropic-ratelimit-requests-remaining': '0',
          'anthropic-ratelimit-requests-reset': '2026-12-23T10:00:05Z',
          'anthropic-ratelimit-input-tokens-remaining': '0',
          'anthropic-ratelimit-input-tokens-reset': '2026-12-23T10:00:40Z',
          'anthropic-ratelimit-output-tokens-remaining': '12',
          'anthropic-ratelimit-output-tokens-reset': '2026-12-23T10:59:00Z',
        },
        NOW,
      ),
    ).toBe(40_000);
  });

  it('reads the reset of an empty OpenAI-style bucket', () => {
    expect(
      retryAfterMs(
        {
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '1s',
          'x-ratelimit-remaining-tokens': '0',
          'x-ratelimit-reset-tokens': '6m0s',
        },
        NOW,
      ),
    ).toBe(360_000);
  });

  it('prefers retry-after over the bucket headers', () => {
    expect(
      retryAfterMs(
        {
          'retry-after': '3',
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '6m0s',
        },
        NOW,
      ),
    ).toBe(3_000);
  });

  it('skips a reset it cannot read', () => {
    expect(
      retryAfterMs(
        {
          'anthropic-ratelimit-tokens-remaining': '0',
          'anthropic-ratelimit-tokens-reset': 'not a time',
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': 'later',
        },
        NOW,
      ),
    ).toBeUndefined();
    expect(
      retryAfterMs({ 'x-ratelimit-remaining-requests': '0' }, NOW),
    ).toBeUndefined();
  });
});

describe('parseDurationMs', () => {
  it('reads the forms OpenAI sends', () => {
    expect(parseDurationMs('1s')).toBe(1_000);
    expect(parseDurationMs('6m0s')).toBe(360_000);
    expect(parseDurationMs('250ms')).toBe(250);
    expect(parseDurationMs('1h2m3s')).toBe(3_723_000);
    expect(parseDurationMs('1.5s')).toBe(1_500);
    expect(parseDurationMs('2m30.5s')).toBe(150_500);
  });

  it('reads a bare number as seconds', () => {
    expect(parseDurationMs('30')).toBe(30_000);
  });

  it('rejects what is not a duration', () => {
    expect(parseDurationMs('')).toBeUndefined();
    expect(parseDurationMs('soon')).toBeUndefined();
    expect(parseDurationMs('5 minutes')).toBeUndefined();
    expect(parseDurationMs('5x')).toBeUndefined();
  });
});

describe('retryAfterHeader', () => {
  it('rounds up to whole seconds, at least 1', () => {
    expect(retryAfterHeader(0)).toBe('1');
    expect(retryAfterHeader(1)).toBe('1');
    expect(retryAfterHeader(1_000)).toBe('1');
    expect(retryAfterHeader(1_001)).toBe('2');
    expect(retryAfterHeader(59_500)).toBe('60');
  });
});
