/**
 * Chat-to-Anthropic stream usage (Task 53).
 *
 * A chat upstream counts cached tokens inside prompt_tokens. An Anthropic
 * client reads input_tokens without cache reads, so the translator must split
 * them or the client counts cached tokens twice.
 */

import { describe, it, expect } from 'vitest';
import { ChatToAnthropicTranslator } from '../../../src/protocols/anthropic/stream-translate.js';

describe('ChatToAnthropicTranslator usage', () => {
  it('splits cached tokens out of the prompt count', () => {
    const t = new ChatToAnthropicTranslator('us.amazon.ergo-1.0');
    t.push({ type: 'start' });
    t.push({
      type: 'usage',
      usage: { promptTokens: 1000, completionTokens: 5, cachedTokens: 900 },
    });
    expect(t.anthropicUsage).toEqual({
      inputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 900,
    });
  });

  it('keeps the prompt count as input when nothing was cached', () => {
    const t = new ChatToAnthropicTranslator('glm-5.2');
    t.push({
      type: 'usage',
      usage: { promptTokens: 40, completionTokens: 2 },
    });
    expect(t.anthropicUsage).toEqual({ inputTokens: 40, outputTokens: 2 });
  });
});
