/**
 * Amazon Ergo reasoning controls for translated Anthropic requests (Task 53).
 *
 * Claude Code asks for reasoning with an Anthropic `thinking` budget. Ergo, on
 * Bedrock's Chat Completions, takes `reasoning_effort` instead, with the same
 * budget buckets aipp uses for GLM. Ergo's reasoning cannot be turned off
 * (`reasoning_effort: "none"` is a 400, per the model card), so a request
 * without thinking sends nothing and Ergo keeps its default. The accepted
 * values are not listed on the model card: the owner's live run (task 39.2)
 * confirms them.
 */

import { effortForBudget } from '../zai/reasoning.js';

/**
 * Map an Anthropic `thinking` block onto Ergo's `reasoning_effort`.
 *
 * @param thinking - The request's `thinking` field, as sent by the client.
 * @returns The fields to merge into the Chat Completions body (possibly none).
 */
export function anthropicThinkingToErgo(thinking: unknown): {
  reasoning_effort?: string;
} {
  if (!thinking || typeof thinking !== 'object') {
    return {};
  }
  const t = thinking as { type?: unknown; budget_tokens?: unknown };
  if (t.type !== 'enabled' || typeof t.budget_tokens !== 'number') {
    return {};
  }
  return { reasoning_effort: effortForBudget(t.budget_tokens) };
}
