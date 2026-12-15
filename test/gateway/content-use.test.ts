/**
 * Gateway enforcement of the content-use guard (Task 80): session content is
 * never dispatched on aipp's configured key to a provider that may train on
 * it or whose policy is unknown, primary hop or fallback alike.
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
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import { allowChinaHosted } from '../helpers/data-region.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  ZAI_API_KEY: 'zk',
  GOOGLE_API_KEY: 'gk',
} as NodeJS.ProcessEnv;

const glmOk = JSON.stringify({
  id: 'glm-ok',
  choices: [
    { finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});

function harness(config: Config, respond: (url: string) => number) {
  const calls: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    calls.push(req);
    const status = respond(req.url);
    return {
      status,
      headers: {} as Record<string, string>,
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

function messages(model: string): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'session content' }],
    }),
  };
}

const toZai = (r: TransportRequest) => r.url.includes('z.ai');
const toGoogle = (r: TransportRequest) => r.url.includes('googleapis.com');
const toAnthropic = (r: TransportRequest) => r.url.includes('anthropic.com');

describe('content-use guard at the gateway (Task 80)', () => {
  it('never sends content to Google on the configured key by default', async () => {
    const { gateway, calls } = harness(defaultConfig(), () => 200);
    const res = await gateway.handle(messages('gemini-3.5-flash'));
    expect(res.status).toBe(403);
    expect(calls.some(toGoogle)).toBe(false);
    expect(res.body).toContain('content-use:training:google/default');
    expect(res.body).toContain('routing.contentUse');
  });

  it('refuses a provider with no record, as unknown', async () => {
    const { gateway, calls } = harness(
      allowChinaHosted(defaultConfig()),
      () => 200,
    );
    const res = await gateway.handle(messages('glm-5.2'));
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(res.body).toContain('content-use:unknown:zai/default');
  });

  it('sends once a record states the provider does not train', async () => {
    const config = allowChinaHosted(defaultConfig());
    config.routing.contentUse = [
      { provider: 'zai', use: 'no-training', evidence: 'reviewed terms' },
    ];
    const { gateway, calls } = harness(config, () => 200);
    const res = await gateway.handle(messages('glm-5.2'));
    expect(res.status).toBe(200);
    expect(calls.filter(toZai)).toHaveLength(1);
  });

  it('skips an unknown fallback after an upstream failure', async () => {
    const config = allowChinaHosted(defaultConfig());
    config.routing.mode = 'cascade';
    (config.routing.cascade as Record<string, unknown>).models = [
      'claude-sonnet-4-5',
      'glm-5.2',
    ];
    const { gateway, calls } = harness(config, (url) =>
      url.includes('anthropic.com') ? 429 : 200,
    );
    const res = await gateway.handle(messages('claude-sonnet-4-5'));
    expect(calls.some(toZai)).toBe(false);
    expect(calls.filter(toAnthropic).length).toBeGreaterThan(0);
    expect(res.status).toBe(429);
    expect(res.headers['x-aipp-eligibility-excluded']).toBe(
      'content-use:unknown:zai/default',
    );
  });

  it('keeps serving the built-in no-training providers', async () => {
    const { gateway, calls } = harness(defaultConfig(), () => 200);
    await gateway.handle(messages('claude-sonnet-4-5'));
    expect(calls.filter(toAnthropic)).toHaveLength(1);
  });
});
