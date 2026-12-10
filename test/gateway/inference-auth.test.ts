/**
 * Inference-endpoint authentication and gateway-token stripping (Task 26;
 * PRD v2.3 s14, consensus OD-1).
 *
 * A non-loopback deployment must reject unauthenticated inference requests on
 * every surface, and the gateway's own access token must never reach an
 * upstream provider, whichever header the client used to present it. Client
 * provider credentials that are NOT the gateway token keep flowing (subscription
 * passthrough, OD-2).
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayDeps,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

const GATEWAY_TOKEN = 'aipp-gateway-token-0123456789';
const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
} as NodeJS.ProcessEnv;

const anthropicOk = JSON.stringify({
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});
const chatOk = JSON.stringify({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-4o',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'hi' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const responsesOk = JSON.stringify({
  id: 'resp_1',
  object: 'response',
  created_at: 1,
  status: 'completed',
  model: 'gpt-4o',
  output: [
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'hi', annotations: [] }],
    },
  ],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});

function harness(configure: (c: Config) => void) {
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    const body = req.url.includes('/messages')
      ? anthropicOk
      : req.url.includes('/responses')
        ? responsesOk
        : chatOk;
    return { status: 200, headers: { 'request-id': 'r' }, body };
  };
  const config = defaultConfig();
  configure(config);
  const deps: GatewayDeps = {
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sinks: new EventSinkRegistry(),
    outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
  };
  return { gateway: createGateway(deps), sent };
}

const lan = (c: Config): void => {
  c.server.host = '0.0.0.0';
  c.server.accessToken = GATEWAY_TOKEN;
};

type Surface = 'messages' | 'responses' | 'chat';

function request(
  surface: Surface,
  headers: Record<string, string> = {},
): GatewayRequest {
  const base = { 'content-type': 'application/json', ...headers };
  if (surface === 'messages') {
    return {
      method: 'POST',
      url: '/v1/messages',
      headers: base,
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    };
  }
  if (surface === 'responses') {
    return {
      method: 'POST',
      url: '/v1/responses',
      headers: base,
      body: JSON.stringify({ model: 'gpt-4o', input: 'hi' }),
    };
  }
  return {
    method: 'POST',
    url: '/v1/chat/completions',
    headers: base,
    body: JSON.stringify({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };
}

/** Every outbound header value, lower-cased keys, for leak assertions. */
function outboundValues(req: TransportRequest): string[] {
  return Object.values(req.headers).map(String);
}

const SURFACES: Surface[] = ['messages', 'responses', 'chat'];

describe('inference auth on a non-loopback deployment', () => {
  for (const surface of SURFACES) {
    it(`${surface}: rejects a request without the gateway token (401, no upstream call)`, async () => {
      const { gateway, sent } = harness(lan);
      const res = await gateway.handle(request(surface));
      expect(res.status).toBe(401);
      expect(sent).toHaveLength(0);
      expect(String(res.body)).toContain('authentication_error');
    });

    it(`${surface}: rejects a wrong gateway token`, async () => {
      const { gateway, sent } = harness(lan);
      const res = await gateway.handle(
        request(surface, { 'x-aipp-token': 'not-the-token' }),
      );
      expect(res.status).toBe(401);
      expect(sent).toHaveLength(0);
    });

    it(`${surface}: accepts x-aipp-token and never forwards it upstream`, async () => {
      const { gateway, sent } = harness(lan);
      const res = await gateway.handle(
        request(surface, { 'x-aipp-token': GATEWAY_TOKEN }),
      );
      expect(res.status).toBe(200);
      expect(sent).toHaveLength(1);
      const keys = Object.keys(sent[0].headers).map((k) => k.toLowerCase());
      expect(keys).not.toContain('x-aipp-token');
      for (const v of outboundValues(sent[0])) {
        expect(v).not.toContain(GATEWAY_TOKEN);
      }
    });

    it(`${surface}: accepts the gateway token as a Bearer key but strips it before upstream`, async () => {
      const { gateway, sent } = harness(lan);
      const res = await gateway.handle(
        request(surface, { authorization: `Bearer ${GATEWAY_TOKEN}` }),
      );
      expect(res.status).toBe(200);
      expect(sent).toHaveLength(1);
      for (const v of outboundValues(sent[0])) {
        expect(v).not.toContain(GATEWAY_TOKEN);
      }
      // The configured provider key is used instead.
      const joined = outboundValues(sent[0]).join(' ');
      expect(joined).toMatch(/sk-ant-api03-envkey|sk-openai-envkey/);
    });
  }

  it('messages: strips the gateway token presented as x-api-key', async () => {
    const { gateway, sent } = harness(lan);
    const res = await gateway.handle(
      request('messages', { 'x-api-key': GATEWAY_TOKEN }),
    );
    expect(res.status).toBe(200);
    for (const v of outboundValues(sent[0])) {
      expect(v).not.toContain(GATEWAY_TOKEN);
    }
    expect(sent[0].headers['x-api-key']).toBe('sk-ant-api03-envkey');
  });

  it('count_tokens and estimate also require the token', async () => {
    const { gateway } = harness(lan);
    for (const url of ['/v1/messages/count_tokens', '/v1/estimate']) {
      const res = await gateway.handle({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(res.status, url).toBe(401);
    }
  });

  it('keeps forwarding a client subscription token alongside x-aipp-token (OD-2)', async () => {
    const { gateway, sent } = harness(lan);
    const res = await gateway.handle(
      request('messages', {
        'x-aipp-token': GATEWAY_TOKEN,
        authorization: 'Bearer sk-ant-oat01-client-subscription',
      }),
    );
    expect(res.status).toBe(200);
    expect(sent[0].headers['authorization']).toBe(
      'Bearer sk-ant-oat01-client-subscription',
    );
  });
});

describe('model list auth (Q4, owner option A)', () => {
  const models = (headers: Record<string, string> = {}): GatewayRequest => ({
    method: 'GET',
    url: '/v1/models',
    headers,
    body: '',
  });

  it('off loopback, refuses the model list without the gateway token', async () => {
    const { gateway } = harness(lan);
    const res = await gateway.handle(models());
    expect(res.status).toBe(401);
    expect(String(res.body)).not.toContain('claude-sonnet');
  });

  it('off loopback, serves it with the token in any accepted header', async () => {
    const { gateway } = harness(lan);
    const forms: Array<Record<string, string>> = [
      { 'x-aipp-token': GATEWAY_TOKEN },
      { authorization: `Bearer ${GATEWAY_TOKEN}` },
      { 'x-api-key': GATEWAY_TOKEN },
    ];
    for (const headers of forms) {
      const res = await gateway.handle(models(headers));
      expect(res.status, JSON.stringify(Object.keys(headers))).toBe(200);
      expect(String(res.body)).toContain('"object":"list"');
    }
  });

  it('off loopback, refuses a wrong token', async () => {
    const { gateway } = harness(lan);
    const res = await gateway.handle(models({ 'x-aipp-token': 'wrong' }));
    expect(res.status).toBe(401);
  });

  it('on loopback, needs no token', async () => {
    const { gateway } = harness(() => undefined);
    expect((await gateway.handle(models())).status).toBe(200);
  });

  it('keeps /health open off loopback for monitoring', async () => {
    const { gateway } = harness(lan);
    const res = await gateway.handle({
      method: 'GET',
      url: '/health',
      headers: {},
      body: '',
    });
    expect(res.status).toBe(200);
  });
});

describe('inference auth on a loopback deployment', () => {
  it('needs no token (zero-config Claude Code keeps working)', async () => {
    const { gateway, sent } = harness(() => {});
    const res = await gateway.handle(request('messages'));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('still strips a configured gateway token presented as Bearer', async () => {
    const { gateway, sent } = harness((c) => {
      c.server.accessToken = GATEWAY_TOKEN;
    });
    const res = await gateway.handle(
      request('chat', { authorization: `Bearer ${GATEWAY_TOKEN}` }),
    );
    expect(res.status).toBe(200);
    for (const v of outboundValues(sent[0])) {
      expect(v).not.toContain(GATEWAY_TOKEN);
    }
  });
});

describe('access token as a credential reference', () => {
  it('resolves an env credentialRef for inference auth', async () => {
    const name = 'AIPP_TEST_GATEWAY_TOKEN_REF';
    process.env[name] = GATEWAY_TOKEN;
    try {
      const { gateway } = harness((c) => {
        c.server.host = '0.0.0.0';
        c.server.accessToken = { type: 'env', name };
      });
      expect(
        (
          await gateway.handle(
            request('chat', { 'x-aipp-token': GATEWAY_TOKEN }),
          )
        ).status,
      ).toBe(200);
      expect((await gateway.handle(request('chat'))).status).toBe(401);
    } finally {
      delete process.env[name];
    }
  });
});
