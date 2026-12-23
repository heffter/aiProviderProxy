/**
 * Small helpers every part of the gateway uses on a request or a response
 * (moved out of server.ts unchanged, Task 108).
 */

import type { ChatErrorEnvelope } from '../protocols/openai-chat/index.js';
import type { GatewayResponse } from './server.js';

/** A header's value, by case-insensitive name. */
export function header(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/** A JSON response with the given status. */
export function json(status: number, body: unknown): GatewayResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** Query-string value from a URL, or undefined. */
export function queryParam(url: string, name: string): string | undefined {
  const q = url.split('?')[1];
  if (!q) {
    return undefined;
  }
  for (const pair of q.split('&')) {
    const [k, v] = pair.split('=');
    if (k === name) {
      try {
        return v ? decodeURIComponent(v) : '';
      } catch {
        // Malformed percent-encoding: treat as absent, never a 500.
        return undefined;
      }
    }
  }
  return undefined;
}

/** An OpenAI-shaped error response for the Chat surface. */
export function chatErrorResponse(
  status: number,
  envelope: ChatErrorEnvelope,
): GatewayResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
  };
}
