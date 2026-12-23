/**
 * Claude on Amazon Bedrock with the Anthropic Messages body (Task 107).
 *
 * `POST /model/{id}/invoke` answers with the Anthropic message JSON.
 * `POST /model/{id}/invoke-with-response-stream` answers with an AWS event
 * stream (see eventstream.ts): every message of type `event` carries
 * `{"bytes":"<base64>"}`, and the decoded bytes are one Anthropic stream
 * event. This module rebuilds the server-sent events a Messages client
 * reads, so the rest of the gateway handles a Bedrock stream exactly like
 * an Anthropic one.
 */

import {
  BEDROCK_ANTHROPIC_VERSION,
  forwardedBetas,
  headerOf,
  platformMessagesBody,
} from '../anthropic/platform-body.js';
import type { CanonicalProviderRequest, TransportRequest } from '../types.js';
import { EventStreamDecoder } from './eventstream.js';

/** The content type of `invoke-with-response-stream` answers. */
export const AWS_EVENT_STREAM = 'application/vnd.amazon.eventstream';

/** The key Bedrock adds to the last stream event with its own counters. */
const INVOCATION_METRICS = 'amazon-bedrock-invocationMetrics';

/**
 * The Bedrock Runtime root for a base URL. `providers.bedrock.baseUrl` and
 * the default both name the OpenAI-compatible path (`.../openai/v1`); the
 * native actions live at the host root.
 */
export function bedrockRuntimeRoot(baseUrl: string): string {
  return baseUrl.replace(/\/openai\/v1\/?$/, '').replace(/\/$/, '');
}

/** Build the InvokeModel request for a Messages body. No credential yet. */
export function serializeBedrockClaude(
  request: CanonicalProviderRequest,
  baseUrl: string,
  dropBetas?: readonly string[],
): TransportRequest {
  const action = request.stream ? 'invoke-with-response-stream' : 'invoke';
  const body = platformMessagesBody(request.body, BEDROCK_ANTHROPIC_VERSION, {
    dropStream: true,
    betas: forwardedBetas(
      headerOf(request.headers, 'anthropic-beta'),
      dropBetas,
    ),
  });
  return {
    // The id is one path segment: an ARN's "/" and a version's ":" are
    // percent-encoded.
    url: `${bedrockRuntimeRoot(baseUrl)}/model/${encodeURIComponent(
      request.model,
    )}/${action}`,
    method: 'POST',
    // No client header travels to AWS: not the credential, not the
    // version or beta headers (both are in the body here).
    headers: {
      'content-type': 'application/json',
      accept: request.stream ? AWS_EVENT_STREAM : 'application/json',
      ...(request.stream
        ? { 'x-amzn-bedrock-accept': 'application/json' }
        : {}),
    },
    body: JSON.stringify(body),
  };
}

/** The Anthropic error type for a Bedrock stream exception. */
const EXCEPTION_TYPES: Readonly<Record<string, string>> = {
  throttlingException: 'rate_limit_error',
  serviceUnavailableException: 'overloaded_error',
  modelTimeoutException: 'timeout_error',
  validationException: 'invalid_request_error',
  modelStreamErrorException: 'api_error',
  internalServerException: 'api_error',
};

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Turn a Bedrock event stream into Anthropic server-sent events.
 *
 * - A chunk becomes `event: <type>` with the event JSON as data. Bedrock's
 *   own counters on the last event are removed: the usage a Messages
 *   client reads is in `message_start` and `message_delta`, as always.
 * - An exception message becomes an Anthropic `error` event, which the
 *   gateway's stream handling reports as a failed stream.
 * - Bytes left over when the stream ends are a cut message; the decoder
 *   has no terminal event to give, and the gateway's own check for a
 *   missing `message_stop` reports the truncation.
 */
export async function* bedrockClaudeSse(
  bytes: AsyncIterable<Uint8Array>,
): AsyncIterable<string> {
  const decoder = new EventStreamDecoder();
  const text = new TextDecoder();
  for await (const chunk of bytes) {
    let out = '';
    for (const message of decoder.push(chunk)) {
      const payload = text.decode(message.payload);
      if (message.headers[':message-type'] === 'exception') {
        const name = message.headers[':exception-type'] ?? 'exception';
        let detail: string | undefined;
        try {
          detail = (JSON.parse(payload) as { message?: string }).message;
        } catch {
          detail = undefined;
        }
        out += sse('error', {
          type: 'error',
          error: {
            type: EXCEPTION_TYPES[name] ?? 'api_error',
            message: detail ? `${name}: ${detail}` : name,
          },
        });
        continue;
      }
      let event: Record<string, unknown> | undefined;
      try {
        const wrapped = JSON.parse(payload) as { bytes?: unknown };
        event =
          typeof wrapped.bytes === 'string'
            ? (JSON.parse(
                Buffer.from(wrapped.bytes, 'base64').toString('utf8'),
              ) as Record<string, unknown>)
            : undefined;
      } catch {
        event = undefined;
      }
      // Like the official SDK: a frame without a typed event is skipped.
      if (!event || typeof event.type !== 'string') {
        continue;
      }
      if (INVOCATION_METRICS in event) {
        const { [INVOCATION_METRICS]: _metrics, ...rest } = event;
        event = rest;
      }
      out += sse(event.type as string, event);
    }
    if (out !== '') {
      yield out;
    }
  }
}
