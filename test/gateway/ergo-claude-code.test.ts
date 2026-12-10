/**
 * Claude Code to Amazon Ergo over translated Chat Completions (Task 53, which
 * replaced task 40 by owner decision Q15).
 *
 * Claude Code speaks Anthropic Messages; Ergo is reached on Bedrock's
 * OpenAI-compatible Chat Completions. These fixtures are synthesized from the
 * Bedrock model card, not recorded: the owner's live run (task 39.2) is the
 * real check.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

const env = {
  AWS_BEARER_TOKEN_BEDROCK: 'ABSK-test-key',
} as NodeJS.ProcessEnv;

// Fixture: an Ergo chat answer whose prompt was mostly served from cache.
const ergoAnswer = JSON.stringify({
  id: 'chatcmpl-ergo-cc',
  object: 'chat.completion',
  model: 'us.amazon.ergo-1.0',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'done' },
    },
  ],
  usage: {
    prompt_tokens: 1000,
    completion_tokens: 40,
    prompt_tokens_details: { cached_tokens: 900 },
  },
});

function harness() {
  const sent: TransportRequest[] = [];
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const transport: Transport = async (req) => {
    sent.push(req);
    return { status: 200, headers: {}, body: ergoAnswer };
  };
  const gateway = createGateway({
    config: defaultConfig(),
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
  });
  return { gateway, sent, events };
}

/** A Claude Code Messages request for `model: "ergo"`. */
function claudeCode(extra: Record<string, unknown> = {}) {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'ergo',
      max_tokens: 4096,
      messages: [{ role: 'user', content: 'list files' }],
      ...extra,
    }),
  };
}

function sentBody(req: TransportRequest): Record<string, unknown> {
  return JSON.parse(String(req.body)) as Record<string, unknown>;
}

describe('Claude Code to Ergo (Task 53)', () => {
  it('reaches Bedrock Chat Completions and answers in Anthropic shape', async () => {
    const { gateway, sent, events } = harness();
    const res = await gateway.handle(claudeCode());
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions',
    );
    expect(sentBody(sent[0]).model).toBe('us.amazon.ergo-1.0');
    const msg = JSON.parse(String(res.body)) as {
      type: string;
      content: Array<{ type: string; text?: string }>;
      usage: Record<string, number>;
    };
    expect(msg.type).toBe('message');
    expect(msg.content[0]).toMatchObject({ type: 'text', text: 'done' });
    // Claude Code reads Anthropic usage: cached tokens are cache reads, and
    // input excludes them.
    expect(msg.usage).toEqual({
      input_tokens: 100,
      output_tokens: 40,
      cache_read_input_tokens: 900,
    });
    // The usage event keeps Bedrock's own counts (the exporter splits them).
    expect(events[0]).toMatchObject({
      provider: 'bedrock',
      inputTokens: 1000,
      cacheReadTokens: 900,
    });
  });

  it.each([
    [2_000, 'low'],
    [8_000, 'medium'],
    [32_000, 'high'],
  ])(
    'maps a %i-token thinking budget to reasoning_effort %s',
    async (budget, effort) => {
      const { gateway, sent } = harness();
      await gateway.handle(
        claudeCode({ thinking: { type: 'enabled', budget_tokens: budget } }),
      );
      const body = sentBody(sent[0]);
      expect(body.reasoning_effort).toBe(effort);
      // Ergo has no GLM-style thinking switch: nothing else is added.
      expect(body).not.toHaveProperty('thinking');
    },
  );

  it.each([
    ['no thinking', {}],
    ['thinking disabled', { thinking: { type: 'disabled' } }],
  ])('sends no reasoning_effort with %s (never "none")', async (_n, extra) => {
    // Ergo's reasoning cannot be turned off: "none" is a 400. Omitting the
    // field leaves Ergo at its default.
    const { gateway, sent } = harness();
    await gateway.handle(claudeCode(extra));
    expect(sentBody(sent[0])).not.toHaveProperty('reasoning_effort');
  });
});
