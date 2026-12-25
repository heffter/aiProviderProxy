/**
 * What a client is told when a streamed answer fails midway (Task 104).
 *
 * Once the first byte of a stream has gone out, the status line is committed
 * and nothing can be retried. Before this module a stream that broke -- the
 * upstream reset the connection, went silent past the idle timeout, or closed
 * without finishing -- simply ended the HTTP body. A client SDK then saw a
 * normal end of stream and could take the partial answer for a complete one.
 *
 * Now the stream's last frame is the surface's own error event, and the
 * relay then throws {@link UpstreamStreamError}, on which the HTTP layer
 * destroys the socket instead of ending the body cleanly. A client that
 * understands the error event reports the failure; one that does not still
 * sees a response cut short.
 *
 * Nothing about the upstream error is put in the frame beyond its kind: the
 * cause can carry hosts and internal messages.
 */

import { classifyConnectionError } from '../providers/errors.js';
import { SseFrameTooLargeError } from './sse.js';

/** The client surface a stream is being written in. */
export type StreamSurface = 'messages' | 'chat' | 'responses';

/** A stream that failed after output began; the socket must be destroyed. */
export class UpstreamStreamError extends Error {
  readonly code = 'AIPP_UPSTREAM_STREAM_FAILED';

  constructor(cause: unknown) {
    super('upstream stream failed after output began', { cause });
    this.name = 'UpstreamStreamError';
  }
}

/** The upstream closed its stream without sending the event that ends it. */
export class UpstreamTruncatedError extends Error {
  readonly code = 'AIPP_UPSTREAM_STREAM_TRUNCATED';

  constructor() {
    super('upstream closed the stream before the response was complete');
    this.name = 'UpstreamTruncatedError';
  }
}

/** The provider sent an error inside a stream it had started (Task 141). */
export class UpstreamReportedError extends Error {
  readonly code = 'AIPP_UPSTREAM_REPORTED_ERROR';

  constructor(message: string) {
    super(`upstream reported an error in the stream: ${message}`);
    this.name = 'UpstreamReportedError';
  }
}

/** What went wrong, as far as a client may know. */
type FailureKind =
  'timeout' | 'truncated' | 'oversized' | 'reported' | 'failed';

function kindOf(cause: unknown): FailureKind {
  if (cause instanceof UpstreamTruncatedError) {
    return 'truncated';
  }
  if (cause instanceof UpstreamReportedError) {
    return 'reported';
  }
  if (cause instanceof SseFrameTooLargeError) {
    return 'oversized';
  }
  return classifyConnectionError(cause) === 'provider_timeout'
    ? 'timeout'
    : 'failed';
}

const MESSAGES: Readonly<Record<FailureKind, string>> = {
  timeout:
    'The upstream provider stopped sending the response (stream idle timeout). The answer is incomplete.',
  truncated:
    'The upstream provider closed the stream before the response was complete.',
  oversized:
    'The upstream provider sent a stream event too large to relay. The answer is incomplete.',
  reported:
    'The upstream provider reported an error mid-response. The answer is incomplete.',
  failed:
    'The connection to the upstream provider failed mid-response. The answer is incomplete.',
};

/**
 * The SSE frame that tells a client its stream failed, in the surface's own
 * form:
 *
 * - Messages: an `error` event (`timeout_error` or `api_error`), as Anthropic
 *   sends it mid-stream.
 * - Chat Completions: a data chunk with an `error` object and no `[DONE]`.
 * - Responses: `response.failed` with a failed response object.
 */
export function streamFailureFrame(
  surface: StreamSurface,
  cause: unknown,
): string {
  const kind = kindOf(cause);
  const message = MESSAGES[kind];
  const code =
    kind === 'timeout' ? 'provider_timeout' : 'provider_stream_error';
  switch (surface) {
    case 'messages':
      return `event: error\ndata: ${JSON.stringify({
        type: 'error',
        error: {
          type: kind === 'timeout' ? 'timeout_error' : 'api_error',
          message,
        },
      })}\n\n`;
    case 'chat':
      return `data: ${JSON.stringify({
        error: { message, type: 'server_error', param: null, code },
      })}\n\n`;
    case 'responses':
      return `event: response.failed\ndata: ${JSON.stringify({
        type: 'response.failed',
        response: {
          object: 'response',
          status: 'failed',
          error: { code: 'server_error', message },
        },
      })}\n\n`;
  }
}

/**
 * Relay a client-ready stream. Calls `onFirstChunk` when the first chunk is
 * about to go out (time to first token), and turns a failure of the stream
 * into the surface's error frame followed by {@link UpstreamStreamError}.
 *
 * A consumer that stops reading (client disconnect) ends the relay without
 * an error frame: there is nobody to tell.
 */
export async function* relayWithFailure(
  surface: StreamSurface,
  stream: AsyncIterable<string>,
  onFirstChunk?: () => void,
): AsyncIterable<string> {
  let first = true;
  try {
    for await (const chunk of stream) {
      if (first) {
        first = false;
        onFirstChunk?.();
      }
      yield chunk;
    }
  } catch (cause) {
    yield streamFailureFrame(surface, cause);
    throw new UpstreamStreamError(cause);
  }
}
