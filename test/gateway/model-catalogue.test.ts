/**
 * The model catalogue in the request path (Task 109): the alias header on
 * every surface, and Responses-to-chat translation that goes by the model's
 * own record.
 */

import { describe, it, expect } from 'vitest';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { allowChinaHosted } from '../helpers/data-region.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
  ZAI_API_KEY: 'sk-zai-envkey',
} as NodeJS.ProcessEnv;

const chatOk = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'glm-5.2',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'hello there' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
};

const responsesOk = {
  id: 'resp_1',
  object: 'response',
  status: 'completed',
  model: 'gpt-5.4',
  output: [
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'hello there', annotations: [] }],
    },
  ],
  usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
};

const messagesOk = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-4-6',
  content: [{ type: 'text', text: 'from anthropic' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
};

function harness(tweak: (config: Config) => void = () => undefined) {
  // GLM is used for its hand-checked records; the region and content-use
  // guards are tested elsewhere.
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  tweak(config);
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        req.url.includes('anthropic.com')
          ? messagesOk
          : req.url.includes('/responses')
            ? responsesOk
            : chatOk,
      ),
    };
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sleep: async () => undefined,
  });
  return { gateway, sent };
}

function post(url: string, body: Record<string, unknown>): GatewayRequest {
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
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  });
const chat = (model: string) =>
  post('/v1/chat/completions', {
    model,
    messages: [{ role: 'user', content: 'hi' }],
  });
const responses = (model: string, extra: Record<string, unknown> = {}) =>
  post('/v1/responses', { model, input: 'hi', ...extra });

describe('the alias header', () => {
  it('declares on each surface that the name stands for another model', async () => {
    const { gateway, sent } = harness();
    const cases: Array<[GatewayRequest, string]> = [
      [
        messages('claude-opus-4-5'),
        'claude-opus-4-5=anthropic/claude-opus-4-6',
      ],
      [chat('claude-opus-4-5'), 'claude-opus-4-5=anthropic/claude-opus-4-6'],
      [responses('gpt-5'), 'gpt-5=openai/gpt-5.4'],
    ];
    for (const [request, notice] of cases) {
      const res = await gateway.handle(request);
      expect(res.status, String(res.body).slice(0, 300)).toBe(200);
      expect(res.headers['x-aipp-model-alias']).toBe(notice);
    }
    // The model that was asked of the provider is the one declared.
    expect(
      sent.map((s) => (JSON.parse(s.body ?? '{}') as { model: string }).model),
    ).toEqual(['claude-opus-4-6', 'claude-opus-4-6', 'gpt-5.4']);
  });

  it('is on a refusal the gateway writes itself', async () => {
    // Claude is not served on /v1/responses; the answer still says which
    // model the name stood for.
    const { gateway, sent } = harness();
    const res = await gateway.handle(responses('claude-opus-4-5'));
    expect(res.status).toBe(400);
    expect(sent).toEqual([]);
    expect(res.headers['x-aipp-model-alias']).toBe(
      'claude-opus-4-5=anthropic/claude-opus-4-6',
    );
  });

  it('is absent when the name is the model id', async () => {
    const { gateway } = harness();
    for (const request of [
      messages('claude-opus-4-6'),
      chat('anthropic/claude-opus-4-6'),
      responses('glm-5.2'),
    ]) {
      const res = await gateway.handle(request);
      expect(res.status, String(res.body).slice(0, 300)).toBe(200);
      expect(res.headers['x-aipp-model-alias']).toBeUndefined();
    }
  });

  it('is on an error answer too', async () => {
    const config = defaultConfig();
    const gateway = createGateway({
      config,
      registry: buildProviderRegistry({ env }),
      transport: async () => ({
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'no' },
        }),
      }),
      sleep: async () => undefined,
    });
    const res = await gateway.handle(messages('claude-opus-4-5'));
    expect(res.status).toBe(400);
    expect(res.headers['x-aipp-model-alias']).toBe(
      'claude-opus-4-5=anthropic/claude-opus-4-6',
    );
  });

  it('declares a name the owner mapped in models.overrides', async () => {
    const { gateway, sent } = harness((c) => {
      c.models.overrides = { 'house-model': 'glm-5.2' };
    });
    const res = await gateway.handle(chat('house-model'));
    expect(res.status).toBe(200);
    expect(res.headers['x-aipp-model-alias']).toBe('house-model=zai/glm-5.2');
    expect((JSON.parse(sent[0].body ?? '{}') as { model: string }).model).toBe(
      'glm-5.2',
    );
  });
});

describe('Responses to chat goes by the model record', () => {
  const sentBody = (sent: TransportRequest[]) =>
    JSON.parse(sent[0].body ?? '{}') as Record<string, unknown>;

  it('sends the reasoning control to a model that has one', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      responses('glm-5.2', { reasoning: { effort: 'high' } }),
    );
    expect(res.status).toBe(200);
    expect(sentBody(sent)).toMatchObject({
      model: 'glm-5.2',
      reasoning_effort: 'high',
      thinking: { type: 'enabled' },
    });
    expect(res.headers['x-aipp-transform'] ?? '').not.toContain(
      'reasoning.effort(dropped)',
    );
  });

  it('leaves it out, and says so, for a model of the same provider that has none', async () => {
    // GLM-5-Turbo takes no reasoning control (builtin.ts); the provider's
    // adapter says its models reason. The model's record decides.
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      responses('glm-5-turbo', { reasoning: { effort: 'high' } }),
    );
    expect(res.status).toBe(200);
    const body = sentBody(sent);
    expect(body.model).toBe('glm-5-turbo');
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('thinking');
    expect(res.headers['x-aipp-transform']).toContain(
      'reasoning.effort(dropped)',
    );
  });

  it('follows an owner record that corrects the catalogue', async () => {
    const { gateway, sent } = harness((c) => {
      c.models.catalogue.overrides = [
        {
          provider: 'zai',
          id: 'glm-5-turbo',
          capabilities: { reasoning: 'supported' },
        },
      ];
    });
    await gateway.handle(
      responses('glm-5-turbo', { reasoning: { effort: 'low' } }),
    );
    expect(sentBody(sent)).toMatchObject({ reasoning_effort: 'low' });
  });
});
