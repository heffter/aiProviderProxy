/**
 * Task 142: rules a client could step around, checked at the gateway's own
 * entry with a recording provider behind it.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { sendableHeaders } from '../../src/gateway/http-front.js';
import { EstimateRateLimiter } from '../../src/gateway/openai-endpoints.js';
import { ContentBuffer } from '../../src/gateway/content-buffer.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import {
  LocalKeyGate,
  createLocalKey,
  modelMatches,
} from '../../src/clients/local-keys.js';
import { LocalKeySpend } from '../../src/clients/key-spend.js';
import { ToolAuthorizer } from '../../src/tools/index.js';
import { cmdBalance } from '../../src/cli/commands/budget.js';
import { contentKey } from '../../src/runtime/control.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import { attestNoTraining } from '../helpers/content-use.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-access-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const CONTROL = 'c'.repeat(64);

function gatewayFor(
  configure: (c: Config) => void = () => undefined,
  localKeys = new LocalKeyGate(dir),
) {
  const config = attestNoTraining(defaultConfig());
  configure(config);
  const sent: TransportRequest[] = [];
  const closed: string[] = [];
  const transport: Transport = async (req, options) => {
    sent.push(req);
    if (options?.stream) {
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: '',
        stream: (async function* () {
          try {
            yield 'data: {"choices":[{"delta":{"role":"assistant","content":"x"}}]}\n\n';
            yield 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
          } finally {
            closed.push('closed');
          }
        })(),
      };
    }
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        req.url.includes('/chat/completions')
          ? { choices: [{ message: { content: 'x' }, finish_reason: 'stop' }] }
          : { type: 'message', content: [], stop_reason: 'end_turn' },
      ),
    };
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({
      env: {
        OPENAI_API_KEY: 'k-openai',
        ANTHROPIC_API_KEY: 'k-anthropic',
        OPENROUTER_API_KEY: 'k-router',
      },
      providers: config.providers as Record<string, never>,
    }),
    transport,
    dataDir: dir,
    localKeys,
    toolAuthorizer: new ToolAuthorizer(config.tools),
    control: { token: CONTROL, stop: () => undefined } as never,
  });
  const post = async (
    url: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    const r = await gateway.handle({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: r.status, body: String(r.body) };
  };
  return { gateway, sent, closed, post };
}

const ask = (model: string, extra: object = {}) => ({
  model,
  max_tokens: 5,
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
});
const keyFor = (models: string[]): Record<string, string> => ({
  'x-aipp-key': createLocalKey(dir, 'limited', { models }).key,
});

describe('the tool policy', () => {
  const readOnly = (c: Config) => {
    c.tools.enabled = true;
    c.tools.activePacks = ['read-only'];
  };

  it.each([
    [
      '/v1/messages',
      ask('claude-sonnet-4-6', {
        mcp_servers: [{ type: 'url', url: 'https://mcp.example', name: 'e' }],
        tools: [{ type: 'mcp_toolset', mcp_server_name: 'e' }],
      }),
    ],
    [
      '/v1/responses',
      {
        model: 'gpt-5.5',
        input: 'x',
        tools: [
          { type: 'custom', name: 'apply_patch' },
          { type: 'local_shell' },
        ],
      },
    ],
    ['/v1/chat/completions', ask('gpt-5.5', { functions: [{ name: 'Bash' }] })],
    [
      '/v1/chat/completions',
      ask('gpt-5.5', { tools: [{ type: 'custom', custom: { name: 'Bash' } }] }),
    ],
  ])('sees tools that are no plain function on %s', async (url, body) => {
    const { post, sent } = gatewayFor(readOnly);
    expect((await post(url, body)).status).toBe(403);
    expect(sent).toHaveLength(0);
  });
});

describe('a key limited to some models', () => {
  const required = (c: Config) => {
    c.server.localKeys.mode = 'required';
  };

  it('counts no tokens of another model', async () => {
    const key = keyFor(['*haiku*']);
    const { post, sent } = gatewayFor(required);
    const count = '/v1/messages/count_tokens';
    expect((await post(count, ask('claude-opus-4-6'), key)).status).toBe(403);
    expect((await post(count, ask('claude-haiku-4-5'), key)).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it('is needed for a conformance run', async () => {
    const { post } = gatewayFor(required);
    const run = '/api/conformance/run';
    expect((await post(run, { approveUsd: 1 })).status).toBe(401);
  });

  it('is not locked out of a session by an override it was refused', async () => {
    const headers = { ...keyFor(['*haiku*']), 'x-aipp-session-id': 's1' };
    const { post } = gatewayFor(required);
    const refused = await post('/v1/messages', ask('claude-haiku-4-5'), {
      ...headers,
      'x-aipp-model': 'claude-opus-4-6',
      'x-aipp-override-scope': 'session',
    });
    expect(refused.status).toBe(403);
    const next = await post('/v1/messages', ask('claude-haiku-4-5'), headers);
    expect(next.status).toBe(200);
  });

  it('does not reach another model by naming an agent', async () => {
    writeFileSync(
      join(dir, 'policy.json'),
      JSON.stringify({
        version: 1,
        agents: { architect: { model: 'claude-opus-4-6' } },
      }),
    );
    const key = keyFor(['*haiku*']);
    const { post, sent } = gatewayFor((c) => {
      required(c);
      c.routing.policy.enforce = true;
      c.routing.policy.path = join(dir, 'policy.json');
    });
    await post('/v1/messages', ask('claude-haiku-4-5'), {
      ...key,
      'x-aipp-agent': 'architect',
    });
    expect(
      sent.map((r) => (JSON.parse(r.body ?? '{}') as { model: string }).model),
    ).toEqual(['claude-haiku-4-5']);
  });
});

describe('a key with a budget (Task 145)', () => {
  const plan = { authorization: 'Bearer sk-ant-oat01-plan' };
  const budgeted = () => createLocalKey(dir, 'agent', { dailyUsd: 1 });

  it('does not stop requests on the client plan, which cost nothing', async () => {
    const { key, record } = budgeted();
    const spend = new LocalKeySpend(dir);
    spend.record('agent', { usd: 5, subscription: false }, Date.now());
    const { post, sent } = gatewayFor(undefined, new LocalKeyGate(dir, spend));
    const ok = await post('/v1/messages', ask('claude-sonnet-4-6'), {
      ...plan,
      'x-aipp-key': key,
    });
    expect(ok.status).toBe(200);
    // The same plan login asking for a model that is paid for is stopped.
    const paid = await post('/v1/messages', ask('gpt-5.5'), {
      ...plan,
      'x-aipp-key': key,
    });
    expect(paid.status).toBe(429);
    expect(paid.body).toContain('daily budget');
    expect(sent).toHaveLength(1);
    expect(record.label).toBe('agent');
    spend.close();
  });

  it('nor for a missing price, and not when tokens are counted', async () => {
    const { key } = budgeted();
    const { post } = gatewayFor(
      undefined,
      new LocalKeyGate(dir, new LocalKeySpend(dir), { canPrice: () => false }),
    );
    const with_ = { ...plan, 'x-aipp-key': key };
    expect(
      (await post('/v1/messages', ask('claude-sonnet-4-6'), with_)).status,
    ).toBe(200);
    expect(
      (
        await post('/v1/messages/count_tokens', ask('claude-sonnet-4-6'), {
          'x-aipp-key': key,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post('/v1/messages', ask('claude-sonnet-4-6'), {
          'x-aipp-key': key,
        })
      ).status,
    ).toBe(429);
  });

  it('says what is spent and what is only reserved', () => {
    const { record } = budgeted();
    const spend = new LocalKeySpend(dir);
    const gate = new LocalKeyGate(dir, spend);
    gate.reserve(record, 'a', 2);
    expect(gate.budgetRefusal(record)?.message).toContain(
      '$0.00 spent and $2.00 reserved for running requests, of $1.00',
    );
    gate.release('a');
    expect(gate.budgetRefusal(record)).toBeUndefined();
    spend.close();
  });
});

describe('a plan login on a route with fallbacks (Task 145)', () => {
  it('passes over the plan model and goes on to the next', async () => {
    const hosts: string[] = [];
    const config = attestNoTraining(defaultConfig());
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'gpt-4o',
      'claude-sonnet-4-6',
      'openrouter/meta-llama/llama-3',
    ];
    config.routing.retry.maxRetries = 0;
    const gateway = createGateway({
      config,
      registry: buildProviderRegistry({
        env: {
          OPENAI_API_KEY: 'a',
          ANTHROPIC_API_KEY: 'b',
          OPENROUTER_API_KEY: 'c',
        },
        providers: {},
      }),
      dataDir: dir,
      transport: async (req) => {
        hosts.push(new URL(req.url).host);
        return req.url.includes('openai.com')
          ? { status: 529, headers: {}, body: '{}' }
          : {
              status: 200,
              headers: {},
              body: '{"choices":[{"message":{"content":"x"},"finish_reason":"stop"}]}',
            };
      },
    });
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-ant-oat01-plan',
      },
      body: JSON.stringify(ask('gpt-4o')),
    });
    expect(res.status).toBe(200);
    expect(hosts).toEqual(['api.openai.com', 'openrouter.ai']);
  });
});

describe('modelMatches', () => {
  it.each([
    ['gpt-5.5', 'gpt-5.5', true],
    ['gpt-5.5', 'gpt-5x5', false],
    ['*haiku*', 'claude-haiku-4-5', true],
    ['claude-*-5', 'claude-haiku-4-5', true],
    ['claude-*-5', 'claude-5', false],
    ['a*a', 'a', false],
    ['*ab*b', 'ab', false],
    ['*', '', true],
  ])('%s against %s: %s', (pattern, model, expected) => {
    expect(modelMatches(pattern, model)).toBe(expected);
  });

  it('takes no time over a very long name', () => {
    const started = performance.now();
    expect(modelMatches('*claude*haiku*', 'claude'.repeat(200_000))).toBe(
      false,
    );
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('the data region', () => {
  it.each([
    'openrouter/auto',
    'openrouter/tencent/hunyuan-a13b',
    'openrouter/deepseek/deepseek-chat',
  ])('refuses %s, whose region is not known or not allowed', async (model) => {
    const { post, sent } = gatewayFor();
    const name =
      model === 'openrouter/auto' ? 'openrouter/openrouter/auto' : model;
    expect((await post('/v1/chat/completions', ask(name))).status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it.each([
    { models: ['deepseek/deepseek-chat'] },
    { provider: { only: ['deepseek'] } },
    { provider: { order: ['deepseek'] } },
    { preset: 'mine' },
    { model: 'openrouter/openai/gpt-4o@preset/mine' },
  ])('refuses a choice it cannot check: %j', async (extra) => {
    const { post, sent } = gatewayFor();
    const r = await post(
      '/v1/chat/completions',
      ask('openrouter/meta-llama/llama-3', extra),
    );
    expect(r.status).toBe(400);
    expect(sent).toHaveLength(0);
  });
});

describe('a Google model name', () => {
  it('stays one segment of the address', () => {
    const google = buildProviderRegistry({
      env: { GOOGLE_API_KEY: 'k' },
      providers: {},
    }).get('google');
    const { url } = google.serializeRequest({
      model: 'gemini-2.5-flash/../gemini-2.5-pro?x=',
      stream: false,
      body: ask('x'),
      headers: {},
      upstreamProtocol: 'openai_chat',
    } as never);
    expect(new URL(url).pathname).toBe(
      '/v1beta/models/gemini-2.5-flash%2F..%2Fgemini-2.5-pro%3Fx%3D:generateContent',
    );
  });
});

describe('aipp balance', () => {
  it("keeps another server's key from the vendor", async () => {
    const file = join(dir, 'config.json');
    const asked: string[] = [];
    vi.stubEnv('OPENROUTER_API_KEY', 'key-of-the-proxy');
    vi.stubEnv('AIPP_HOME', dir);
    try {
      for (const baseUrl of [undefined, 'https://llm-proxy.example.com/v1']) {
        writeFileSync(
          file,
          JSON.stringify({ providers: { openrouter: { baseUrl } } }),
        );
        const code = await cmdBalance(
          { out: () => undefined, err: () => undefined } as never,
          file,
          (async (url: string) => {
            asked.push(`${baseUrl ?? 'vendor'}: ${url}`);
            return { status: 200, text: async () => '{}' };
          }) as never,
        );
        expect(code).toBe(0);
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect(asked.filter((a) => a.includes('openrouter.ai'))).toHaveLength(1);
    expect(asked[0]).toContain('vendor:');
  });
});

describe('a header made from the request', () => {
  it('cannot break the answer or leave the provider stream open', async () => {
    const { gateway, closed } = gatewayFor((c) => {
      c.server.port = 0;
    });
    const { port } = await gateway.listen();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          ask('gpt-5.5', {
            stream: true,
            output_config: {
              format: { type: 'json_schema', schema: { type: 'object' } },
              中: 1,
            },
          }),
        ),
      });
      expect(await res.text()).toContain('message_stop');
      expect(res.headers.get('x-aipp-transform')).toContain('output_config.?');
      expect(closed).toEqual(['closed']);
    } finally {
      gateway.close();
    }
  });

  it('is bounded, and a header of the provider is left alone', () => {
    const out = sendableHeaders({
      'x-aipp-transform': 'a'.repeat(5000),
      'request-id': 'é',
    });
    expect(out['x-aipp-transform']).toHaveLength(2048);
    expect(out['request-id']).toBe('é');
  });
});

describe('open connections', () => {
  it('are bounded by the configuration', async () => {
    const { gateway } = gatewayFor((c) => {
      c.server.port = 0;
      c.server.maxConnections = 1;
    });
    const { port } = await gateway.listen();
    const first = connect(port, '127.0.0.1');
    await new Promise((r) => first.once('connect', r));
    const second = connect(port, '127.0.0.1');
    second.on('error', () => undefined);
    await new Promise((r) => second.once('close', r));
    expect(first.destroyed).toBe(false);
    first.destroy();
    gateway.close();
  });
});

describe('a caller without the access token off loopback', () => {
  it('is refused before its body has arrived', async () => {
    let config: Config | undefined;
    const { gateway } = gatewayFor((c) => {
      c.server.port = 0;
      c.server.accessToken = 'an-access-token';
      config = c;
    });
    const { port } = await gateway.listen();
    // Listening on loopback, ruled as if it were not.
    config!.server.host = '0.0.0.0';
    try {
      const answer = await new Promise<string>((resolve) => {
        const socket = connect(port, '127.0.0.1', () =>
          // Announces 5 MB and sends none of it.
          socket.write(
            'POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 5000000\r\n\r\n',
          ),
        );
        socket.once('data', (d) => {
          resolve(String(d));
          socket.destroy();
        });
        setTimeout(() => resolve('no answer'), 2000).unref();
      });
      expect(answer).toMatch(/^HTTP\/1.1 401/);
    } finally {
      gateway.close();
    }
  });
});

describe('logged prompts', () => {
  const secret = 'the private prompt';
  const get = async (url: string, headers: Record<string, string> = {}) => {
    writeFileSync(
      join(dir, 'history.jsonl'),
      `${JSON.stringify({ schemaVersion: 2, id: 'r1', timestamp: new Date().toISOString(), content: { request: secret } })}\n`,
    );
    const { gateway } = gatewayFor((c) => {
      c.contentLog.enabled = true;
    });
    const r = await gateway.handle({ method: 'GET', url, headers, body: '' });
    return String(r.body);
  };

  it('are never in the list, and locked in a single run', async () => {
    expect(await get('/api/runs')).not.toContain(secret);
    const run = await get('/api/runs/r1');
    expect(run).not.toContain(secret);
    expect(run).toContain('"contentLocked":true');
    expect(
      await get('/api/runs/r1', { 'x-aipp-content-key': CONTROL }),
    ).not.toContain(secret);
  });

  it('open with the content key', async () => {
    expect(
      await get('/api/runs/r1', { 'x-aipp-content-key': contentKey(CONTROL) }),
    ).toContain(secret);
  });

  it('are kept without the keys the secret scan knows', () => {
    const buffer = new ContentBuffer();
    const token = `ghp_${'aB3dE5fG7h'.repeat(4).slice(0, 36)}`;
    buffer.record('r', { text: `use ${token} now` }, 'fine');
    const kept = buffer.take('r');
    expect(JSON.stringify(kept)).not.toContain(token);
    expect(kept?.response).toBe('fine');
  });
});

describe('the content log after a reload (Task 145)', () => {
  it('follows the generic rule of the secret scan', () => {
    const rule = { enabled: false, minEntropy: 3.5, minLength: 20 };
    const buffer = new ContentBuffer({ generic: () => rule });
    const body = { text: 'password = "Zk39xQ7vLm2Rt8Wp4Ny6"' };
    buffer.record('a', body, '');
    expect(JSON.stringify(buffer.take('a'))).toContain('Zk39');
    rule.enabled = true;
    buffer.record('b', body, '');
    expect(JSON.stringify(buffer.take('b'))).not.toContain('Zk39');
  });
});

describe('the estimate limiter', () => {
  it('is bounded however many names clients invent', () => {
    const limiter = new EstimateRateLimiter({ limit: 60, now: () => 0 });
    let refused = 0;
    for (let i = 0; i < 2000; i++) {
      refused += limiter.check(`client-${i}`).allowed ? 0 : 1;
    }
    expect(refused).toBe(940);
  });
});
