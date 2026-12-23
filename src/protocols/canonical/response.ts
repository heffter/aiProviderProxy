/**
 * The canonical response model (Task 131, decision D-024 stage 2).
 *
 * A complete answer on a translated route passes through this form: a
 * reader turns what one upstream protocol answered into it, and a writer
 * turns it into what one client protocol expects. It is the counterpart of
 * the canonical request (model.ts).
 */

import type { CanonSource } from './model.js';

/** Why the model stopped. */
export type CanonStop =
  /** It was done, or met a stop string. */
  | 'end'
  /** The output cap was reached. */
  | 'length'
  /** It waits for the results of its tool calls. */
  | 'tool_calls'
  /** The provider withheld or cut the answer. */
  | 'filtered';

/** One part of an answer, in the model's order. */
export type CanonAnswerPart =
  | { type: 'text'; text: string }
  /** `argumentsText` is JSON as text, as the model wrote it. */
  | { type: 'tool_call'; id: string; name: string; argumentsText: string }
  /** `text` is absent when the vendor sent the reasoning encrypted. */
  | { type: 'thinking'; issuer: CanonSource; text?: string };

/** Token counts, with the cached and reasoning tokens inside the totals. */
export interface CanonUsage {
  /** The whole prompt, cached tokens included. */
  inputTokens: number;
  /** Everything billed as output, reasoning included. */
  outputTokens: number;
  /** As the provider reported it, when it did. */
  totalTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

/** A complete answer. */
export interface CanonResponse {
  id?: string;
  parts: CanonAnswerPart[];
  stop: CanonStop;
  usage?: CanonUsage;
}

/** The answer's text, its pieces joined. */
export function answerText(response: CanonResponse): string {
  return response.parts
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');
}

/** The tool calls of an answer, in order. */
export function answerCalls(
  response: CanonResponse,
): Array<Extract<CanonAnswerPart, { type: 'tool_call' }>> {
  return response.parts.filter((part) => part.type === 'tool_call');
}
