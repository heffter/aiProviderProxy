/**
 * The language-independent signals of a request (Task 111), read from its
 * structure on any of the three client surfaces.
 */

import type { RequestSignals } from './complexity.js';
import { requestFeatures } from './request-features.js';

/** Whether `value` is an object whose `key` equals `wanted`. */
function has(value: unknown, key: string, wanted: string): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as Record<string, unknown>)[key] === wanted
  );
}

/**
 * Tool results in a conversation: a Messages `tool_result` block, a Chat
 * `tool` message, a Responses `function_call_output` item.
 */
function countToolResults(conversation: unknown[]): number {
  let count = 0;
  for (const item of conversation) {
    if (
      has(item, 'role', 'tool') ||
      has(item, 'type', 'function_call_output')
    ) {
      count += 1;
      continue;
    }
    const content = (item as { content?: unknown } | null)?.content;
    if (Array.isArray(content)) {
      for (const block of content as unknown[]) {
        if (has(block, 'type', 'tool_result')) {
          count += 1;
        }
      }
    }
  }
  return count;
}

/**
 * The signals of a request body.
 *
 * @param estimateTokens Estimates the tokens of any part of a body; the
 *   gateway passes the estimator its budget uses, so the two agree.
 */
export function requestSignals(
  body: unknown,
  estimateTokens: (part: unknown) => number,
): RequestSignals {
  const b = (body ?? {}) as {
    messages?: unknown;
    input?: unknown;
    tools?: unknown;
  };
  const conversation: unknown[] = Array.isArray(b.messages)
    ? (b.messages as unknown[])
    : Array.isArray(b.input)
      ? (b.input as unknown[])
      : typeof b.input === 'string'
        ? [{ role: 'user', content: b.input }]
        : [];
  const features = requestFeatures(b as Record<string, unknown>);
  return {
    conversationTokens: estimateTokens({ messages: conversation }),
    toolCount: Array.isArray(b.tools) ? b.tools.length : 0,
    toolResults: countToolResults(conversation),
    reasoning: features.reasoning,
    attachments: features.vision || features.documents,
    messageCount: conversation.length,
  };
}
