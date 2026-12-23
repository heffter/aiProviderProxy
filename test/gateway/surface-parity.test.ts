/**
 * What every client surface does alike (Task 108).
 *
 * The response cache, the budget downgrade and the subscription gate existed
 * on `/v1/messages` only, because each surface had its own copy of the
 * request handling. With one attempt loop they apply to `/v1/responses` and
 * `/v1/chat/completions` too. These tests pin that, and what was decided not
 * to apply: a streamed Responses request is never answered from the cache.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import { ResponseCache } from '../../src/ops/cache/index.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
} as NodeJS.ProcessEnv;

const SUBSCRIPTION_TOKEN = 'sk-ant-oat01-subscription-token';

const chatOk = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-5-mini',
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
  model: 'gpt-5-mini',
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
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'from anthropic' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
};

function newCache(): ResponseCache {
  return new ResponseCache(
    {
      enabled: true,
      maxSizeMb: 100,
      defaultTtlSeconds: 3600,
      onlyWhenDeterministic: true,
    },
    { database: new Database(':memory:') },
  );
}

function harness(
  options: {
    cache?: ResponseCache;
    tweak?: (config: Config) => void;
    budgetPercent?: number;
  } = {},
) {
  const config = defaultConfig();
  options.tweak?.(config);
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
    const body = req.url.includes('anthropic.com')
      ? messagesOk
      : req.url.includes('/responses')
        ? responsesOk
        : chatOk;
    return {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
      body: JSON.stringify(body),
    };
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sinks,
    ...(options.cache ? { cache: options.cache } : {}),
    ...(options.budgetPercent !== undefined
      ? { budgetPercent: () => options.budgetPercent as number }
      : {}),
    sleep: async () => undefined,
  });
  return { gateway, sent, events };
}

function chat(
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model: 'gpt-5-mini',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0,
      ...extra,
    }),
  };
}

function responses(
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/responses',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model: 'gpt-5-mini',
      input: 'hi',
      temperature: 0,
      ...extra,
    }),
  };
}

describe('the subscription gate on every surface', () => {
  const off = (config: Config): void => {
    config.providers.anthropic = {
      ...config.providers.anthropic,
      subscriptionPassthrough: false,
    } as never;
  };
  const withToken = { authorization: `Bearer ${SUBSCRIPTION_TOKEN}` };

  it('refuses a subscription token on /v1/chat/completions when passthrough is off', async () => {
    const { gateway, sent } = harness({ tweak: off });
    const res = await gateway.handle(chat({}, withToken));
    expect(res.status).toBe(403);
    const error = (JSON.parse(res.body) as { error: Record<string, string> })
      .error;
    expect(error.type).toBe('permission_error');
    expect(error.code).toBe('subscription_passthrough_off');
    expect(error.message).toContain('subscriptionPassthrough');
    expect(sent).toHaveLength(0);
  });

  it('refuses a subscription token on /v1/responses when passthrough is off', async () => {
    const { gateway, sent } = harness({ tweak: off });
    const res = await gateway.handle(responses({}, withToken));
    expect(res.status).toBe(403);
    const error = (JSON.parse(res.body) as { error: Record<string, string> })
      .error;
    expect(error.code).toBe('subscription_passthrough_off');
    expect(sent).toHaveLength(0);
  });

  it('does not refuse an ordinary key, or any request while passthrough is on', async () => {
    const gated = harness({ tweak: off });
    expect(
      (await gated.gateway.handle(chat({}, { authorization: 'Bearer sk-x' })))
        .status,
    ).toBe(200);
    const open = harness();
    expect((await open.gateway.handle(chat({}, withToken))).status).toBe(200);
    // The token itself still never leaves for another vendor.
    const forwarded = open.sent
      .map((r) => Object.values(r.headers).join(' '))
      .join(' ');
    expect(forwarded).not.toContain(SUBSCRIPTION_TOKEN);
  });
});

describe('the response cache on /v1/chat/completions', () => {
  it('replays an identical deterministic request without a second call', async () => {
    const { gateway, sent, events } = harness({ cache: newCache() });
    const first = await gateway.handle(chat());
    const second = await gateway.handle(chat());
    expect(first.status).toBe(200);
    expect(first.headers['x-aipp-cache']).toBeUndefined();
    expect(second.status).toBe(200);
    expect(second.headers['x-aipp-cache']).toBe('hit');
    expect(sent).toHaveLength(1);
    expect(JSON.parse(second.body)).toEqual(JSON.parse(first.body));
    expect(events.map((e) => e.outcome)).toEqual(['success', 'cache_hit']);
  });

  it('treats the streamed twin of a cached request as a different request', async () => {
    const { gateway, sent } = harness({ cache: newCache() });
    await gateway.handle(chat());
    // `stream` is part of the request, and so of the key.
    const streamed = await gateway.handle(chat({ stream: true }));
    expect(streamed.headers['x-aipp-cache']).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  it('replays a hit to a streaming client as chat chunks', async () => {
    // A Claude model behind the Chat surface; the test transport answers
    // with a complete body, so the transcript is known when it is sent.
    const { gateway, sent } = harness({ cache: newCache() });
    const request = (): GatewayRequest =>
      chat({ model: 'claude-sonnet-4-5', stream: true, max_tokens: 64 });
    const first = await gateway.handle(request());
    const second = await gateway.handle(request());
    expect(first.headers['x-aipp-cache']).toBeUndefined();
    expect(second.headers['x-aipp-cache']).toBe('hit');
    expect(sent).toHaveLength(1);
    expect(second.headers['content-type']).toBe('text/event-stream');
    const frames = second.body
      .split('\n\n')
      .filter((f) => f.startsWith('data: '))
      .map((f) => f.slice('data: '.length));
    expect(frames.at(-1)).toBe('[DONE]');
    const text = frames
      .slice(0, -1)
      .map(
        (f) =>
          (
            JSON.parse(f) as {
              choices?: { delta?: { content?: string } }[];
            }
          ).choices?.[0]?.delta?.content ?? '',
      )
      .join('');
    expect(text).toBe('from anthropic');
  });

  it('does not answer a different request from the cache', async () => {
    const { gateway, sent } = harness({ cache: newCache() });
    await gateway.handle(chat());
    const other = await gateway.handle(
      chat({ messages: [{ role: 'user', content: 'something else' }] }),
    );
    expect(other.headers['x-aipp-cache']).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  it('leaves a request without temperature 0 alone', async () => {
    const { gateway, sent } = harness({ cache: newCache() });
    await gateway.handle(chat({ temperature: 0.7 }));
    const again = await gateway.handle(chat({ temperature: 0.7 }));
    expect(again.headers['x-aipp-cache']).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  it('keeps the answers of two credentials apart', async () => {
    const { gateway, sent } = harness({ cache: newCache() });
    await gateway.handle(chat({}, { authorization: 'Bearer sk-client-a' }));
    const other = await gateway.handle(
      chat({}, { authorization: 'Bearer sk-client-b' }),
    );
    expect(other.headers['x-aipp-cache']).toBeUndefined();
    expect(sent).toHaveLength(2);
  });
});

describe('the response cache across surfaces', () => {
  it('never gives a Chat client the answer cached for a Messages request', async () => {
    // One JSON body that is valid on both surfaces.
    const body = JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      temperature: 0,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const { gateway, sent } = harness({ cache: newCache() });
    const headers = { 'content-type': 'application/json' };
    const viaMessages = await gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers,
      body,
    });
    expect(viaMessages.status).toBe(200);
    const viaChat = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers,
      body,
    });
    expect(viaChat.status).toBe(200);
    expect(viaChat.headers['x-aipp-cache']).toBeUndefined();
    expect(sent).toHaveLength(2);
    // The chat client got a chat.completion, not the stored Anthropic message.
    expect((JSON.parse(viaChat.body) as { object?: string }).object).toBe(
      'chat.completion',
    );
    // And the Messages client still finds its own answer.
    const again = await gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers,
      body,
    });
    expect(again.headers['x-aipp-cache']).toBe('hit');
    expect(sent).toHaveLength(2);
  });
});

describe('the response cache on /v1/responses', () => {
  it('replays an identical request that is not streamed', async () => {
    const { gateway, sent, events } = harness({ cache: newCache() });
    const first = await gateway.handle(responses());
    const second = await gateway.handle(responses());
    expect(first.status).toBe(200);
    expect(second.headers['x-aipp-cache']).toBe('hit');
    expect(sent).toHaveLength(1);
    expect(JSON.parse(second.body)).toEqual(JSON.parse(first.body));
    expect(events.map((e) => e.outcome)).toEqual(['success', 'cache_hit']);
  });

  it('never answers a streamed request from the cache', async () => {
    const { gateway, sent } = harness({ cache: newCache() });
    await gateway.handle(responses({ stream: true }));
    const again = await gateway.handle(responses({ stream: true }));
    expect(again.headers['x-aipp-cache']).toBeUndefined();
    expect(sent).toHaveLength(2);
  });
});

describe('the budget downgrade on every surface', () => {
  const downgradeTo = (config: Config): void => {
    config.routing.downgrade.enabled = true;
    config.routing.downgrade.thresholdPercent = 80;
    config.routing.downgrade.mapping = { 'gpt-5.4': 'gpt-5-mini' };
  };

  it('moves a Chat request to the mapped model above the threshold', async () => {
    const { gateway, sent, events } = harness({
      tweak: downgradeTo,
      budgetPercent: 90,
    });
    const res = await gateway.handle(chat({ model: 'gpt-5.4' }));
    expect(res.status).toBe(200);
    expect(res.headers['x-aipp-downgraded']).toBe('true');
    expect(res.headers['x-aipp-original-model']).toBe('gpt-5.4');
    expect((JSON.parse(sent[0].body ?? '{}') as { model: string }).model).toBe(
      'gpt-5-mini',
    );
    expect(events[0].routedModel).toBe('gpt-5-mini');
  });

  it('moves a Responses request to the mapped model above the threshold', async () => {
    const { gateway, sent } = harness({
      tweak: downgradeTo,
      budgetPercent: 90,
    });
    const res = await gateway.handle(responses({ model: 'gpt-5.4' }));
    expect(res.status).toBe(200);
    expect(res.headers['x-aipp-downgraded']).toBe('true');
    expect((JSON.parse(sent[0].body ?? '{}') as { model: string }).model).toBe(
      'gpt-5-mini',
    );
  });

  it('keeps the model of a Responses request the cheaper model cannot serve', async () => {
    // The mapped model is a Claude model, which /v1/responses cannot reach
    // (no translation to the Messages API).
    const { gateway, sent } = harness({
      tweak: (config) => {
        config.routing.downgrade.enabled = true;
        config.routing.downgrade.thresholdPercent = 80;
        config.routing.downgrade.mapping = { 'gpt-5.4': 'claude-haiku-4-5' };
      },
      budgetPercent: 90,
    });
    const res = await gateway.handle(responses({ model: 'gpt-5.4' }));
    expect(res.status).toBe(200);
    expect(res.headers['x-aipp-downgraded']).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('openai.com');
    expect((JSON.parse(sent[0].body ?? '{}') as { model: string }).model).toBe(
      'gpt-5.4',
    );
  });

  it('leaves the model alone below the threshold', async () => {
    const { gateway, sent } = harness({
      tweak: downgradeTo,
      budgetPercent: 10,
    });
    const res = await gateway.handle(chat({ model: 'gpt-5.4' }));
    expect(res.headers['x-aipp-downgraded']).toBeUndefined();
    expect((JSON.parse(sent[0].body ?? '{}') as { model: string }).model).toBe(
      'gpt-5.4',
    );
  });

  it('shows the downgrade in the route preview of a Chat request', () => {
    const { gateway } = harness({ tweak: downgradeTo });
    const preview = gateway.explain({
      surface: 'openai_chat',
      body: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] },
      budget: { percent: 90 },
    });
    expect(preview?.downgrade).toMatchObject({
      from: 'gpt-5.4',
      to: 'gpt-5-mini',
    });
    expect(preview?.hops[0].model).toBe('gpt-5-mini');
  });
});
