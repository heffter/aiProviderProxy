/**
 * Cross-protocol reasoning mapping for GLM (epic AIPP-9, subtask 9.3;
 * FR-PA-ZAI-005/006, resolves OQ-002 for GLM).
 *
 * GLM exposes reasoning as a `thinking` request control (plus `reasoning_effort`)
 * and a `reasoning_content` response field. This module maps an Anthropic
 * `thinking` request control to the first two. The answer's reasoning text is
 * read with the rest of it (protocols/canonical/read-response.ts).
 */

import type { GlmThinking } from './extensions.js';

/** GLM reasoning request controls to merge into a chat body. */
export interface GlmReasoningControls {
  thinking?: GlmThinking;
  reasoning_effort?: string;
  tool_stream?: boolean;
}

/**
 * Map an Anthropic `thinking` request control to GLM reasoning controls. The
 * Anthropic budget is bucketed into a GLM `reasoning_effort` band; `disabled`
 * (or absent) yields no controls.
 */
export function anthropicThinkingToGlm(
  thinking: unknown,
): GlmReasoningControls {
  if (!thinking || typeof thinking !== 'object') {
    return {};
  }
  const t = thinking as { type?: unknown; budget_tokens?: unknown };
  if (t.type !== 'enabled') {
    return {};
  }
  const controls: GlmReasoningControls = { thinking: { type: 'enabled' } };
  if (typeof t.budget_tokens === 'number') {
    controls.reasoning_effort = effortForBudget(t.budget_tokens);
  }
  return controls;
}

/** Bucket an Anthropic thinking budget (tokens) into a GLM reasoning effort. */
export function effortForBudget(budgetTokens: number): string {
  if (budgetTokens < 4_000) return 'low';
  if (budgetTokens < 16_000) return 'medium';
  return 'high';
}
