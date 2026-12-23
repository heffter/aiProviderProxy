/**
 * Unit tests for GLM cross-protocol reasoning mapping (AIPP-9, 9.3).
 */

import { describe, it, expect } from 'vitest';
import {
  anthropicThinkingToGlm,
  effortForBudget,
} from '../../../src/providers/zai/reasoning.js';

describe('request-direction mapping', () => {
  it('maps an Anthropic thinking budget to GLM thinking + effort band', () => {
    expect(
      anthropicThinkingToGlm({ type: 'enabled', budget_tokens: 2_000 }),
    ).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'low' });
    expect(
      anthropicThinkingToGlm({ type: 'enabled', budget_tokens: 10_000 }),
    ).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'medium' });
    expect(
      anthropicThinkingToGlm({ type: 'enabled', budget_tokens: 30_000 }),
    ).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'high' });
  });

  it('buckets budgets into effort bands', () => {
    expect(effortForBudget(0)).toBe('low');
    expect(effortForBudget(3_999)).toBe('low');
    expect(effortForBudget(4_000)).toBe('medium');
    expect(effortForBudget(16_000)).toBe('high');
  });

  it('yields no controls when thinking is disabled or absent', () => {
    expect(anthropicThinkingToGlm({ type: 'disabled' })).toEqual({});
    expect(anthropicThinkingToGlm(undefined)).toEqual({});
  });
});
