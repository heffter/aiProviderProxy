/**
 * The output cap on translated Chat Completions requests (Task 54.1).
 *
 * Found by a live run: Claude Code through aipp to `gpt-5-nano` got
 * `400 Unsupported parameter: 'max_tokens' is not supported with this model.
 * Use 'max_completion_tokens' instead.` Every current OpenAI model (GPT-5,
 * o-series) rejects `max_tokens`, while DeepSeek, Z.ai and other
 * OpenAI-compatible providers accept only `max_tokens`. The field is
 * therefore declared per provider, and only the bodies aipp builds itself are
 * changed: a client's own chat body stays the client's.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import type { Transport } from '../../src/providers/types.js';

const env = {
  OPENAI_API_KEY: 'sk-openai-envkey',
  DEEPSEEK_API_KEY: 'sk-deepseek-envkey',
  ZAI_API_KEY: 'sk-zai-envkey',
} as NodeJS.ProcessEnv;

const chatAnswer = JSON.stringify({
  id: 'c1',
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'ok' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 2 },
});

function harness() {
  const sent: Array<Record<string, unknown>> = [];
  const transport: Transport = async (req) => {
    sent.push(JSON.parse(req.body ?? '{}') as Record<string, unknown>);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: chatAnswer,
    };
  };
  const gateway = createGateway({
    config: attestNoTraining(allowChinaHosted(defaultConfig())),
    registry: buildProviderRegistry({ env }),
    transport,
  });
  return { gateway, sent };
}

function post(url: string, body: Record<string, unknown>) {
  return {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

const messages = (model: string) =>
  post('/v1/messages', {
    model,
    max_tokens: 321,
    messages: [{ role: 'user', content: 'hi' }],
  });

describe('output cap on translated chat requests (Task 54.1)', () => {
  it('sends max_completion_tokens to OpenAI for an Anthropic client', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(messages('gpt-5-nano'));
    expect(res.status).toBe(200);
    expect(sent[0].max_completion_tokens).toBe(321);
    expect(sent[0]).not.toHaveProperty('max_tokens');
  });

  it.each(['deepseek-chat', 'glm-4.7'])(
    'keeps max_tokens for %s, which accepts only max_tokens',
    async (model) => {
      const { gateway, sent } = harness();
      const res = await gateway.handle(messages(model));
      expect(res.status).toBe(200);
      expect(sent[0].max_tokens).toBe(321);
      expect(sent[0]).not.toHaveProperty('max_completion_tokens');
    },
  );

  it('keeps max_tokens on a Codex request translated to a chat provider', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post('/v1/responses', {
        model: 'deepseek-chat',
        max_output_tokens: 222,
        input: [{ type: 'message', role: 'user', content: 'hi' }],
      }),
    );
    expect(res.status).toBe(200);
    expect(sent[0].max_tokens).toBe(222);
    expect(sent[0]).not.toHaveProperty('max_completion_tokens');
  });

  it("forwards a chat client's own body to OpenAI unchanged", async () => {
    // The client chose its fields; a native chat body is relayed as sent.
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post('/v1/chat/completions', {
        model: 'gpt-4o-mini',
        max_tokens: 99,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    expect(res.status).toBe(200);
    expect(sent[0].max_tokens).toBe(99);
    expect(sent[0]).not.toHaveProperty('max_completion_tokens');
  });
});
