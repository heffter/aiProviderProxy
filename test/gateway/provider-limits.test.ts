/**
 * Gateway enforcement of per-provider limits (Task 77): an over-limit
 * provider is skipped like any ineligible hop, so a fallback answers; with no
 * hop left the request is refused and never sent. Subscription hops are not
 * API spend and are never limited.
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
import {
  ProviderLimitTracker,
  type ProviderLimits,
} from '../../src/ops/limits/provider-limits.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';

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
const claudeOk = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});

function cascade(): Config {
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  config.routing.mode = 'cascade';
  (config.routing.cascade as Record<string, unknown>).models = [
    'claude-sonnet-4-5',
    'glm-5.2',
  ];
  return config;
}

const lim = (l: Partial<ProviderLimits>): ProviderLimits => ({
  period: '1mo',
  alertThresholds: [80],
  ...l,
});

/** A tracker that has already booked `spent` USD on each listed provider. */
function tracker(
  limits: Record<string, ProviderLimits>,
  spent: Record<string, number> = {},
) {
  const t = new ProviderLimitTracker({
    limits,
    price: (e) => e.costEstimateUsd,
  });
  for (const [provider, usd] of Object.entries(spent)) {
    t.record({
      provider,
      inputTokens: 1,
      outputTokens: 1,
      costEstimateUsd: usd,
      routing: { attemptIndex: 0, credentialClass: 'configured' },
    } as unknown as CanonicalUsageEvent);
  }
  return t;
}

function harness(config: Config, providerLimits: ProviderLimitTracker) {
  const calls: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    calls.push(req);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: req.url.includes('anthropic.com') ? claudeOk : glmOk,
    };
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sinks: new EventSinkRegistry(),
    outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
    providerLimits,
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

describe('provider limits at the gateway (Task 77)', () => {
  it('skips a provider over its budget and answers from the fallback', async () => {
    const { gateway, calls } = harness(
      cascade(),
      tracker({ anthropic: lim({ budgetUsd: 5 }) }, { anthropic: 5 }),
    );
    const res = await gateway.handle(messages('claude-sonnet-4-5'));
    expect(res.status).toBe(200);
    expect(calls.some(toAnthropic)).toBe(false);
    expect(calls.filter(toZai)).toHaveLength(1);
  });

  it('sends to the provider while it is under budget', async () => {
    const { gateway, calls } = harness(
      cascade(),
      tracker({ anthropic: lim({ budgetUsd: 5 }) }, { anthropic: 4.99 }),
    );
    expect((await gateway.handle(messages('claude-sonnet-4-5'))).status).toBe(
      200,
    );
    expect(calls.filter(toAnthropic)).toHaveLength(1);
  });

  it('refuses a model outside the list and never sends it', async () => {
    const { gateway, calls } = harness(
      attestNoTraining(allowChinaHosted(defaultConfig())),
      tracker({ zai: lim({ models: ['glm-flash*'] }) }),
    );
    const res = await gateway.handle(messages('glm-5.2'));
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(res.body).toContain('limits:model:zai');
  });

  it('never limits a subscription request', async () => {
    const { gateway, calls } = harness(
      attestNoTraining(defaultConfig()),
      tracker({ anthropic: lim({ budgetUsd: 5 }) }, { anthropic: 50 }),
    );
    const res = await gateway.handle(
      messages('claude-sonnet-4-5', {
        authorization: 'Bearer sk-ant-oat01-subscription-token',
      }),
    );
    expect(res.status).toBe(200);
    expect(calls.filter(toAnthropic)).toHaveLength(1);
  });
});
