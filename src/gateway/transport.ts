/**
 * Default HTTP transport for the gateway (epic AIPP-6, subtask 6.2; streaming
 * added in Task 17, subtask 17.1).
 *
 * A thin fetch-based implementation of the provider {@link Transport}: it issues
 * the request the adapter serialized and reads the response body as text. It is
 * injectable so the gateway is tested against mock upstreams without real
 * network access.
 *
 * When the caller asks for a streaming body ({@link TransportOptions.stream})
 * and the upstream answers with a successful event-stream response, the body is
 * exposed as an async iterable of decoded text chunks instead of being pre-read.
 * Everything else -- notably every error status -- stays fully buffered, which
 * is what keeps error classification and pre-stream retry unchanged: the gateway
 * cannot have emitted a byte to the client before it has seen the status.
 *
 * Task 104: the caller's timeouts are applied to the socket. A streamed
 * request waits `firstByteMs` for the response headers and `streamIdleMs`
 * between chunks; a request that is not streamed waits `requestMs` for
 * both, because the provider answers only once the whole reply exists.
 *
 * Task 30: requests go through the socket-level egress guard
 * ({@link createEgressFetch}); redirects are never followed, and an upstream
 * 3xx becomes a 502 so its Location is never relayed to the client.
 */

import type { Transport } from '../providers/types.js';
import { defaultEgressFetch, type EgressFetch } from '../net/egress.js';

/** Content type that marks a body worth streaming rather than buffering. */
const EVENT_STREAM = 'text/event-stream';

/**
 * Yield a response body's chunks as they arrive, undecoded (Task 107), for
 * a provider whose stream is binary. Cancels the upstream on an early exit,
 * like {@link decodeTextChunks}.
 */
async function* readByteChunks(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.length > 0) {
        yield value;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Already errored or closed; nothing left to cancel.
    }
    reader.releaseLock();
  }
}

/**
 * Decode a byte stream into text chunks, yielding each chunk as it arrives.
 *
 * Uses a streaming {@link TextDecoder} so a multi-byte UTF-8 character split
 * across two network chunks is reassembled rather than corrupted.
 *
 * @param body The response byte stream.
 * @returns Decoded text chunks in arrival order.
 */
async function* decodeTextChunks(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const text = decoder.decode(value, { stream: true });
      if (text.length > 0) {
        yield text;
      }
    }
    // Flush any character left pending in the decoder's internal state.
    const tail = decoder.decode();
    if (tail.length > 0) {
      yield tail;
    }
  } finally {
    // Cancel before releasing (Task 104). On an early exit (client
    // disconnect, downstream throw) releasing alone left the upstream body
    // unread: the socket stayed checked out, and the provider kept
    // generating, until the upstream closed it. After a complete read, or a
    // failed one, the cancel is a no-op.
    try {
      await reader.cancel();
    } catch {
      // Already errored or closed; nothing left to cancel.
    }
    reader.releaseLock();
  }
}

/** The body of the 502 that replaces an upstream redirect. */
function redirectRefused(status: number): string {
  return JSON.stringify({
    type: 'error',
    error: {
      type: 'api_error',
      message: `upstream answered with redirect ${status}; redirects are not followed`,
    },
  });
}

/**
 * Build a provider transport over an egress fetch.
 *
 * @param egressFetch The guarded fetch (see {@link createEgressFetch}).
 */
export function createHttpTransport(egressFetch: EgressFetch): Transport {
  return async (request, options) => {
    const t = options?.timeouts;
    const response = await egressFetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: options?.signal,
      ...(t
        ? {
            timeouts: options.stream
              ? {
                  connectMs: t.connectMs,
                  headersMs: t.firstByteMs,
                  bodyMs: t.streamIdleMs,
                }
              : {
                  connectMs: t.connectMs,
                  headersMs: t.requestMs,
                  bodyMs: t.requestMs,
                },
          }
        : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      // Drain and drop the redirect body; nothing of it reaches the client.
      await response.body?.cancel();
      return {
        status: 502,
        headers: { 'content-type': 'application/json' },
        body: redirectRefused(response.status),
      };
    }
    return readResponse(
      response,
      options?.stream === true,
      options?.byteStreamType,
    );
  };
}

/** Provider transport over the default guarded fetch (no private origins). */
export const httpTransport: Transport = (request, options) =>
  createHttpTransport(defaultEgressFetch())(request, options);

/** The largest unstreamed answer held in memory (Task 142): 64 MiB. */
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;

/** The body as text, or undefined when it passes the bound. */
async function boundedText(response: Response): Promise<string | undefined> {
  if (!response.body) {
    return response.text();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      // Leaving the loop cancels the rest of the body.
      return undefined;
    }
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** One JSON object per line: how Ollama streams. */
const NDJSON = 'application/x-ndjson';

/**
 * End every line of an NDJSON stream with a blank line, so that the SSE
 * framing the pipelines share hands each one to the adapter as it arrives
 * (Task 141). A line break never occurs inside a JSON line.
 */
async function* linesAsFrames(
  chunks: AsyncIterable<string>,
): AsyncIterable<string> {
  for await (const chunk of chunks) {
    yield chunk.replaceAll('\n', '\n\n');
  }
}

/** Convert a fetch response into a transport response. */
async function readResponse(
  response: Response,
  wantStream: boolean,
  byteStreamType?: string,
): Promise<Awaited<ReturnType<Transport>>> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const contentType = headers['content-type'] ?? '';
  const lines = contentType.includes(NDJSON);
  const streamable =
    wantStream &&
    response.ok &&
    response.body !== null &&
    (contentType.includes(EVENT_STREAM) || lines);
  if (streamable) {
    const text = decodeTextChunks(response.body as ReadableStream<Uint8Array>);
    return {
      status: response.status,
      headers,
      body: '',
      stream: lines ? linesAsFrames(text) : text,
    };
  }
  if (
    wantStream &&
    byteStreamType !== undefined &&
    response.ok &&
    response.body !== null &&
    (headers['content-type'] ?? '').includes(byteStreamType)
  ) {
    return {
      status: response.status,
      headers,
      body: '',
      bytes: readByteChunks(response.body as ReadableStream<Uint8Array>),
    };
  }
  const body = await boundedText(response);
  return body === undefined
    ? {
        status: 502,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          error: {
            message: `the provider's answer is larger than ${MAX_ANSWER_BYTES} bytes`,
            type: 'upstream_error',
          },
        }),
      }
    : { status: response.status, headers, body };
}
