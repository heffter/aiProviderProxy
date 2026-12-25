/**
 * A fetch for calls of aipp's own commands to the running gateway (Task 147).
 *
 * Node's fetch gives up when no answer has begun after five minutes. A council
 * or a long answer that is not streamed can take longer, and its cost is spent
 * by then. The gateway has its own limits; the command waits for it.
 */

import { Agent, fetch as undiciFetch } from 'undici';

/** No limit: the gateway has its own. */
export const LOCAL_FETCH_LIMIT_MS = 0;

/** @param limitMs Longest wait for an answer and between its parts; 0: none. */
export function createLocalFetch(limitMs = LOCAL_FETCH_LIMIT_MS): typeof fetch {
  const dispatcher = new Agent({
    headersTimeout: limitMs,
    bodyTimeout: limitMs,
  });
  return ((url: string, init?: Parameters<typeof undiciFetch>[1]) =>
    undiciFetch(url, { ...init, dispatcher })) as unknown as typeof fetch;
}
