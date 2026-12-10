/**
 * Upstream error messages on translated routes (Task 54.6).
 *
 * Found by a live run: Claude Code through aipp to `gpt-4.1-nano` showed only
 * `API Error: 400 Upstream error 404`, while OpenAI had answered "The model
 * `gpt-4.1-nano` has been deprecated". A translated route cannot relay the
 * provider's error body as is (the client speaks another protocol), but it
 * can carry the provider's message, with secrets redacted.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Transport } from '../../src/providers/types.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-configured',
  OPENAI_API_KEY: 'sk-openai-configured',
} as NodeJS.ProcessEnv;

const LEAKED = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';

function gatewayAnswering(status: number, body: unknown) {
  const transport: Transport = async () => ({
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const config = defaultConfig();
  config.routing.retry.maxRetries = 0;
  return createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sleep: async () => undefined,
  });
}

function post(url: string, body: Record<string, unknown>) {
  return {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

const openAIDeprecated = {
  error: {
    message: `The model \`gpt-4.1-nano\` has been deprecated. Key ${LEAKED}`,
    type: 'invalid_request_error',
    code: 'model_not_found',
  },
};

describe('translated upstream errors carry the provider message (Task 54.6)', () => {
  it('tells an Anthropic client why OpenAI refused', async () => {
    const gateway = gatewayAnswering(404, openAIDeprecated);
    const res = await gateway.handle(
      post('/v1/messages', {
        model: 'gpt-5-nano',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    const body = JSON.parse(String(res.body)) as {
      error: { message: string };
    };
    expect(body.error.message).toContain('Upstream error 404');
    expect(body.error.message).toContain('has been deprecated');
    expect(body.error.message).not.toContain(LEAKED);
  });

  it('tells a chat client why Anthropic refused', async () => {
    const gateway = gatewayAnswering(400, {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'prompt is too long: 250000 tokens > 200000 maximum',
      },
    });
    const res = await gateway.handle(
      post('/v1/chat/completions', {
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    const body = JSON.parse(String(res.body)) as {
      error: { message: string };
    };
    expect(body.error.message).toContain('prompt is too long');
  });

  it('keeps the bare status when the body has no message', async () => {
    const gateway = gatewayAnswering(502, 'not json at all');
    const res = await gateway.handle(
      post('/v1/messages', {
        model: 'gpt-5-nano',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    const body = JSON.parse(String(res.body)) as {
      error: { message: string };
    };
    expect(body.error.message).toBe('Upstream error 502');
  });
});
