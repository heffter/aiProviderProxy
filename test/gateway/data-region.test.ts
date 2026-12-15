/**
 * Gateway enforcement of the per-project data-region rule (Task 69, owner
 * Decision 2): a China-hosted hop is never dispatched unless the request's
 * `x-aipp-project` is allowlisted, and the project header never goes
 * upstream.
 */
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;

const glmOk = JSON.stringify({
  id: 'glm-ok',
  choices: [
    { finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});

function cascadeConfig(): Config {
  const config = attestNoTraining(defaultConfig());
  config.routing.mode = 'cascade';
  (config.routing.cascade as Record<string, unknown>).models = [
    'claude-sonnet-4-5',
    'glm-5.2',
  ];
  return config;
}

function harness(config: Config, respond: (url: string) => number) {
  const calls: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    calls.push(req);
    const status = respond(req.url);
    return {
      status,
      headers: (status === 429 ? { 'retry-after': '7' } : {}) as Record<
        string,
        string
      >,
      body:
        status === 200
          ? glmOk
          : JSON.stringify({
              type: 'error',
              error: { type: 'rate_limit_error', message: 'slow down' },
            }),
    };
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sinks: new EventSinkRegistry(),
    outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
  });
  return { gateway, calls };
}

function messages(
  model: string,
  headers: Record<string, string> = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };
}

const toAnthropic = (r: TransportRequest) => r.url.includes('anthropic.com');
const toZai = (r: TransportRequest) => r.url.includes('z.ai');

describe('data-region rule at the gateway (Task 69)', () => {
  it('refuses a China-hosted model by default and never calls it', async () => {
    const { gateway, calls } = harness(
      attestNoTraining(defaultConfig()),
      () => 200,
    );
    const res = await gateway.handle(messages('glm-5.2'));
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(res.body).toContain('region:denied:cn:project=none:zai');
    expect(res.body).toContain('routing.dataRegion');
  });

  it('refuses it for a project that is not allowlisted', async () => {
    const config = attestNoTraining(defaultConfig());
    config.routing.dataRegion.projects = { aiProviderProxy: ['us', 'cn'] };
    const { gateway, calls } = harness(config, () => 200);
    const res = await gateway.handle(
      messages('glm-5.2', { 'x-aipp-project': 'client-app' }),
    );
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(res.body).toContain('region:denied:cn:project=client-app:zai');
  });

  it('sends it for an allowlisted project, without the project header', async () => {
    const config = attestNoTraining(defaultConfig());
    config.routing.dataRegion.projects = { aiProviderProxy: ['us', 'cn'] };
    const { gateway, calls } = harness(config, () => 200);
    const res = await gateway.handle(
      messages('glm-5.2', { 'x-aipp-project': 'aiProviderProxy' }),
    );
    expect(res.status).toBe(200);
    expect(calls.filter(toZai)).toHaveLength(1);
    const keys = Object.keys(calls[0].headers).map((k) => k.toLowerCase());
    expect(keys).not.toContain('x-aipp-project');
    expect(JSON.stringify(calls[0].headers)).not.toContain('aiProviderProxy');
  });

  it('skips a China-hosted fallback after an upstream failure', async () => {
    const { gateway, calls } = harness(cascadeConfig(), (url) =>
      url.includes('anthropic.com') ? 429 : 200,
    );
    const res = await gateway.handle(messages('claude-sonnet-4-5'));
    expect(calls.some(toZai)).toBe(false);
    expect(calls.filter(toAnthropic).length).toBeGreaterThan(0);
    expect(res.status).toBe(429);
    expect(res.headers['x-aipp-eligibility-excluded']).toBe(
      'region:denied:cn:project=none:zai',
    );
  });

  it('never forwards the project header to a US provider either', async () => {
    const { gateway, calls } = harness(
      attestNoTraining(defaultConfig()),
      () => 200,
    );
    await gateway.handle(
      messages('claude-sonnet-4-5', { 'x-aipp-project': 'secret-client' }),
    );
    expect(calls.filter(toAnthropic)).toHaveLength(1);
    expect(JSON.stringify(calls[0].headers)).not.toContain('secret-client');
  });
});
