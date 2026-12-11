/**
 * The complexity router sees the prompt on every surface (Task 65): an agent
 * tool-result turn keeps the classification of the instruction that started
 * the loop, and Responses `input_text` parts and string inputs are scored.
 * Before the fix both arrived at the classifier as empty text and routed to
 * the simple tier.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';

const TASK =
  'Refactor the payment microservice architecture and migrate its schema';

function gateway() {
  const config = defaultConfig();
  config.routing.mode = 'complexity';
  const tiers = config.routing.complexity as Record<string, unknown>;
  tiers.enabled = true;
  tiers.simple = 'glm-4.7';
  tiers.moderate = 'glm-4.7';
  tiers.complex = 'glm-5.2';
  return createGateway({
    config,
    registry: buildProviderRegistry({
      env: { ZAI_API_KEY: 'zk' } as NodeJS.ProcessEnv,
    }),
    transport: async () => {
      throw new Error('never dispatched');
    },
  });
}

describe('complexity routing across surfaces (Task 65)', () => {
  it('routes a Messages tool-result turn like the instruction it continues', () => {
    const e = gateway().explain({
      surface: 'anthropic_messages',
      body: {
        model: 'claude-sonnet-4-6',
        max_tokens: 100,
        messages: [
          { role: 'user', content: TASK },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: 'file text' },
            ],
          },
        ],
      },
    });
    expect(e?.complexity).toBe('complex');
    expect(e?.hops[0].model).toBe('glm-5.2');
  });

  it('scores Responses input_text parts', () => {
    const e = gateway().explain({
      surface: 'openai_responses',
      body: {
        model: 'gpt-5.5',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: TASK }] },
        ],
      },
    });
    expect(e?.complexity).toBe('complex');
    expect(e?.hops[0].model).toBe('glm-5.2');
  });

  it('scores a Responses string input', () => {
    const e = gateway().explain({
      surface: 'openai_responses',
      body: { model: 'gpt-5.5', input: TASK },
    });
    expect(e?.complexity).toBe('complex');
  });
});
