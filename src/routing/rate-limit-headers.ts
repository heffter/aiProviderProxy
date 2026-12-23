/**
 * Reading a provider's "come back later" signals (Task 106).
 *
 * Three sources, in the order they are trusted:
 *
 * 1. `retry-after`: seconds, or an HTTP date. Standard, and what Anthropic
 *    and OpenAI both send with a 429.
 * 2. Anthropic's `anthropic-ratelimit-<bucket>-remaining` and `-reset`
 *    (an RFC 3339 time).
 * 3. OpenAI's `x-ratelimit-remaining-<bucket>` and `x-ratelimit-reset-<bucket>`
 *    (a duration such as `1s`, `6m0s` or `250ms`), which most
 *    OpenAI-compatible providers copy.
 *
 * For 2 and 3 only a bucket whose `remaining` is zero counts: the reset time
 * of a bucket that still has room says nothing about when to come back.
 * When several buckets are empty the latest reset wins, because the call
 * needs all of them.
 */

/** Response headers with lower-case names. */
export type HeaderBag = Readonly<Record<string, string | undefined>>;

const ANTHROPIC_BUCKETS = [
  'requests',
  'tokens',
  'input-tokens',
  'output-tokens',
] as const;

const OPENAI_BUCKETS = ['requests', 'tokens'] as const;

/** `retry-after` as milliseconds from `now`; undefined when absent or bad. */
function fromRetryAfter(
  value: string | undefined,
  now: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) {
    return Number(text) * 1000;
  }
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** A Go-style duration (`6m0s`, `1.5s`, `250ms`, `1h2m`) in milliseconds. */
export function parseDurationMs(value: string): number | undefined {
  const text = value.trim();
  if (text === '') {
    return undefined;
  }
  if (/^\d+(\.\d+)?$/.test(text)) {
    return Number(text) * 1000; // a bare number is seconds
  }
  const unitMs: Record<string, number> = {
    h: 3_600_000,
    m: 60_000,
    s: 1000,
    ms: 1,
  };
  let total = 0;
  let rest = text;
  const part = /^(\d+(?:\.\d+)?)(ms|h|m|s)/;
  while (rest.length > 0) {
    const match = part.exec(rest);
    if (!match) {
      return undefined;
    }
    total += Number(match[1]) * unitMs[match[2]];
    rest = rest.slice(match[0].length);
  }
  return total;
}

/** True for a `remaining` header that says the bucket is empty. */
function isEmpty(remaining: string | undefined): boolean {
  return remaining !== undefined && Number(remaining.trim()) === 0;
}

/**
 * How long the provider asks the caller to wait, in milliseconds from `now`.
 *
 * @returns undefined when the headers carry no such signal. The caller then
 *   uses its own default.
 */
export function retryAfterMs(
  headers: HeaderBag,
  now: number = Date.now(),
): number | undefined {
  const direct = fromRetryAfter(headers['retry-after'], now);
  if (direct !== undefined) {
    return direct;
  }
  let wait: number | undefined;
  const consider = (ms: number | undefined): void => {
    if (
      ms !== undefined &&
      Number.isFinite(ms) &&
      (wait === undefined || ms > wait)
    ) {
      wait = Math.max(0, ms);
    }
  };
  for (const bucket of ANTHROPIC_BUCKETS) {
    if (isEmpty(headers[`anthropic-ratelimit-${bucket}-remaining`])) {
      const reset = Date.parse(
        headers[`anthropic-ratelimit-${bucket}-reset`] ?? '',
      );
      consider(Number.isNaN(reset) ? undefined : reset - now);
    }
  }
  for (const bucket of OPENAI_BUCKETS) {
    if (isEmpty(headers[`x-ratelimit-remaining-${bucket}`])) {
      const reset = headers[`x-ratelimit-reset-${bucket}`];
      consider(reset === undefined ? undefined : parseDurationMs(reset));
    }
  }
  return wait;
}

/**
 * The value of a `retry-after` response header for a wait: whole seconds,
 * rounded up, at least 1.
 */
export function retryAfterHeader(waitMs: number): string {
  return String(Math.max(1, Math.ceil(waitMs / 1000)));
}
