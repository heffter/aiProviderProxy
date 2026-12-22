/**
 * Eligibility records as hard routing filters (Task 34; PRD v2.3 7.2, 11).
 *
 * Acceptance: a disallowed tuple is never dispatched, including as a
 * fallback, and the exclusion reason is recorded. The dispatch tests use the
 * real gateway with a recording transport: "never dispatched" means no
 * upstream request was made to that provider.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import { configSchema } from '../../src/config/schema.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import { mapToIngest } from '../../src/integrations/tokemetry/mapper.js';
import { toRoutingLogRecord } from '../../src/ops/trackers/routing-log-sink.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import {
  checkEligibility,
  isDispatchable,
  type EligibilityRecord,
} from '../../src/routing/index.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;

const glmOk = JSON.stringify({
  id: 'glm-ok',
  choices: [
    { finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});

function disallow(
  provider: string,
  credential: EligibilityRecord['credential'] = 'configured',
  status: EligibilityRecord['status'] = 'disallowed',
): EligibilityRecord {
  return { provider, credential, status, evidence: 'test fixture' };
}

function cascadeConfig(
  records: EligibilityRecord[],
  models: string[] = ['claude-sonnet-4-5', 'glm-5.2'],
): Config {
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  config.routing.mode = 'cascade';
  (config.routing.cascade as Record<string, unknown>).models = models;
  config.routing.eligibility = records;
  return config;
}

function harness(config: Config, respond: (url: string) => number) {
  const calls: TransportRequest[] = [];
  const attempts: CanonicalUsageEvent[] = [];
  const finals: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onAttemptFinal: (e) => {
      attempts.push(e);
    },
    onLogicalRequestFinal: (e) => {
      finals.push(e);
    },
  });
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
    sinks,
    outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
  });
  return { gateway, calls, attempts, finals };
}

function messages(headers: Record<string, string> = {}): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };
}

const toAnthropic = (r: TransportRequest) => r.url.includes('anthropic.com');
const toZai = (r: TransportRequest) => r.url.includes('z.ai');

describe('checkEligibility', () => {
  it('allows the built-in tuples when nothing is configured', () => {
    for (const credential of ['configured', 'client'] as const) {
      expect(
        checkEligibility([], {
          provider: 'zai',
          account: 'default',
          credential,
        }).status,
      ).toBe('allowed');
    }
    expect(
      checkEligibility([], {
        provider: 'anthropic',
        account: 'default',
        credential: 'subscription',
      }).status,
    ).toBe('allowed');
  });

  it('treats a tuple with no record as unknown, which is never dispatchable', () => {
    const sub = checkEligibility([], {
      provider: 'openai',
      account: 'default',
      credential: 'subscription',
    });
    const account = checkEligibility([], {
      provider: 'anthropic',
      account: 'work',
      credential: 'client',
    });
    for (const d of [sub, account]) {
      expect(d.status).toBe('unknown');
      expect(isDispatchable(d)).toBe(false);
    }
    expect(account.reason).toBe('eligibility:unknown:anthropic/work/client');
    // An operator-configured pool account is allowed by the built-in record.
    expect(
      checkEligibility([], {
        provider: 'anthropic',
        account: 'work',
        credential: 'configured',
      }).status,
    ).toBe('allowed');
  });

  it('lets a configured record override a built-in one, provider beating *', () => {
    const records: EligibilityRecord[] = [
      { provider: '*', credential: 'configured', status: 'disallowed' },
      { provider: 'zai', credential: 'configured', status: 'allowed' },
      {
        provider: 'anthropic',
        account: 'work',
        credential: 'configured',
        status: 'allowed',
      },
    ];
    const tuple = (provider: string, account = 'default') =>
      checkEligibility(records, {
        provider,
        account,
        credential: 'configured',
      });
    expect(tuple('openai').status).toBe('disallowed');
    expect(tuple('zai').status).toBe('allowed');
    expect(tuple('anthropic', 'work').status).toBe('allowed');
    expect(tuple('zai').record?.provider).toBe('zai');
    // An exact account beats an account wildcard on the same provider.
    const accounts: EligibilityRecord[] = [
      {
        provider: 'anthropic',
        account: '*',
        credential: 'configured',
        status: 'disallowed',
      },
      {
        provider: 'anthropic',
        account: 'work',
        credential: 'configured',
        status: 'allowed',
      },
    ];
    const on = (account: string) =>
      checkEligibility(accounts, {
        provider: 'anthropic',
        account,
        credential: 'configured',
      }).status;
    expect(on('work')).toBe('allowed');
    expect(on('personal')).toBe('disallowed');
  });
});

describe('eligibility in the messages hop loop', () => {
  it('never dispatches a disallowed primary and records why on the fallback', async () => {
    const { gateway, calls, finals } = harness(
      cascadeConfig([disallow('anthropic')]),
      () => 200,
    );
    const res = await gateway.handle(messages());
    expect(res.status).toBe(200);
    expect(calls.some(toAnthropic)).toBe(false);
    expect(calls.filter(toZai)).toHaveLength(1);

    const reason = 'eligibility:disallowed:anthropic/default/configured';
    expect(finals[0].routing).toMatchObject({
      fallbackFrom: 'claude-sonnet-4-5',
      fallbackTrigger: 'eligibility',
      eligibilityExclusions: [reason],
    });
    const ingest = mapToIngest(finals[0], { proxyVersion: 't' });
    expect(
      (ingest.extra as { gateway: Record<string, unknown> }).gateway
        .eligibility_exclusions,
    ).toEqual([reason]);
    expect(toRoutingLogRecord(finals[0]).eligibilityExclusions).toEqual([
      reason,
    ]);
  });

  it('never dispatches a disallowed fallback after an upstream failure', async () => {
    const { gateway, calls, attempts, finals } = harness(
      cascadeConfig([disallow('zai')]),
      (url) => (url.includes('anthropic.com') ? 429 : 200),
    );
    const res = await gateway.handle(messages());
    expect(calls.some(toZai)).toBe(false);
    expect(calls.filter(toAnthropic).length).toBeGreaterThan(0);
    // Owner decision Q10 (B): the client gets the upstream error it can
    // retry (429 with retry-after), not a 403; the exclusion rides along.
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('7');
    expect(res.headers['x-aipp-eligibility-excluded']).toBe(
      'eligibility:disallowed:zai/default/configured',
    );
    // The upstream attempt is recorded; the refusal is not dispatched.
    expect(attempts.at(-1)?.provider).toBe('anthropic');
    expect(finals[0]).toMatchObject({
      provider: 'zai',
      outcome: 'policy_rejected',
      success: false,
    });
  });

  it('treats an unknown record as disallowed', async () => {
    const { gateway, calls } = harness(
      cascadeConfig([disallow('anthropic', 'configured', 'unknown')]),
      () => 200,
    );
    expect((await gateway.handle(messages())).status).toBe(200);
    expect(calls.some(toAnthropic)).toBe(false);
  });

  it('refuses without any upstream call when nothing is eligible', async () => {
    const { gateway, calls, finals } = harness(
      cascadeConfig([disallow('anthropic'), disallow('zai')]),
      () => 200,
    );
    const res = await gateway.handle(messages());
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
    expect(finals[0].routing.eligibilityExclusions).toEqual([
      'eligibility:disallowed:anthropic/default/configured',
      'eligibility:disallowed:zai/default/configured',
    ]);
  });
});

describe('upstream error after an excluded fallback (Q10, option B)', () => {
  const cascade = () =>
    harness(cascadeConfig([disallow('zai')]), (url) =>
      url.includes('anthropic.com') ? 429 : 200,
    );

  it('relays the 429 on /v1/responses with the exclusion header', async () => {
    // An OpenAI model: /v1/responses has no route to a Claude model
    // (Task 100), so the surface is exercised on its native provider.
    const { gateway, calls } = harness(
      cascadeConfig([disallow('zai')], ['gpt-4o', 'glm-5.2']),
      (url) => (url.includes('openai.com') ? 429 : 200),
    );
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', input: 'hi' }),
    });
    expect(calls.some(toZai)).toBe(false);
    expect(res.status).toBe(429);
    expect(res.headers['x-aipp-eligibility-excluded']).toContain(
      'zai/default/configured',
    );
  });

  it('relays the 429 on /v1/chat/completions with the exclusion header', async () => {
    const { gateway, calls } = cascade();
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(calls.some(toZai)).toBe(false);
    expect(res.status).toBe(429);
    expect(res.headers['x-aipp-eligibility-excluded']).toContain(
      'zai/default/configured',
    );
  });
});

describe('eligibility on single-hop surfaces', () => {
  it('refuses /v1/responses to a disallowed provider before dispatch', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.eligibility = [disallow('openai')];
    const { gateway, calls, finals } = harness(config, () => 200);
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/responses',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', input: 'hi' }),
    });
    expect(res.status).toBe(403);
    expect(String(res.body)).toContain('route_not_eligible');
    expect(calls).toHaveLength(0);
    expect(finals[0].outcome).toBe('policy_rejected');
  });

  it('refuses /v1/chat/completions to a disallowed provider before dispatch', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.eligibility = [disallow('openai')];
    const { gateway, calls } = harness(config, () => 200);
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('refuses count_tokens on a disallowed client credential', async () => {
    const config = attestNoTraining(allowChinaHosted(defaultConfig()));
    config.routing.eligibility = [disallow('anthropic', 'client')];
    const { gateway, calls } = harness(config, () => 200);
    const res = await gateway.handle({
      method: 'POST',
      url: '/v1/messages/count_tokens',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'sk-ant-api03-clientkey',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(res.status).toBe(403);
    expect(String(res.body)).toContain(
      'eligibility:disallowed:anthropic/default/client',
    );
    expect(calls).toHaveLength(0);
  });
});

describe('routing.eligibility config', () => {
  it('defaults to no records and rejects unknown fields', () => {
    expect(
      attestNoTraining(allowChinaHosted(defaultConfig())).routing.eligibility,
    ).toEqual([]);
    const bad = configSchema.safeParse({
      routing: {
        eligibility: [
          {
            provider: 'zai',
            credential: 'configured',
            status: 'allowed',
            typo: 1,
          },
        ],
      },
    });
    expect(bad.success).toBe(false);
    const badStatus = configSchema.safeParse({
      routing: {
        eligibility: [
          { provider: 'zai', credential: 'configured', status: 'maybe' },
        ],
      },
    });
    expect(badStatus.success).toBe(false);
  });
});
