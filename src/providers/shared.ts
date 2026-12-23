/**
 * What every provider adapter needs and each used to carry its own copy of
 * (Task 114): a header lookup, the SSE frame splitter, the JSON body parse
 * and the health probe.
 */

import type { Transport } from './types.js';

/** A header's value, whatever the case of its name. */
export function headerValue(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/** A body as JSON, or as the text it is when it is empty or not JSON. */
export function jsonOrText(text: string): unknown {
  if (text.length === 0) {
    return text;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** One server-sent event as it came: its `event:` name and `data:` text. */
export interface SseFrame {
  /** The `event:` field, empty when the frame has none. */
  event: string;
  /** The `data:` lines, trimmed and joined with a newline. */
  data: string;
}

/**
 * Split SSE text into frames. A frame ends at a blank line; LF and CRLF are
 * both accepted. Frames with neither an event name nor data (comments,
 * keep-alives) are left out. What a frame means is the caller's business.
 */
export function sseFrames(raw: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    let event = '';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    const data = dataLines.join('\n');
    if (data.length === 0 && event.length === 0) {
      continue;
    }
    frames.push({ event, data });
  }
  return frames;
}

/** The data value that ends an OpenAI-style stream. */
export const SSE_DONE = '[DONE]';

/**
 * Ask a provider a question that costs nothing (its model list) and say
 * whether it answered with success. The request carries the gateway's own
 * credential for that provider.
 *
 * Before Task 114 the probes sent no credential and counted every status
 * below 500 as healthy, so a provider that answered 401 to a missing or
 * revoked key was reported healthy. Now only a 2xx is: a provider the
 * gateway has no key for is not one it can call.
 */
export async function probeHealth(
  transport: Transport,
  url: string,
  headers: Record<string, string>,
): Promise<boolean> {
  try {
    const res = await transport({ url, method: 'GET', headers });
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}
