/**
 * Usage honesty (Task 32.1; PRD v2.3 section 6.2).
 *
 * Usage the provider did not report is unknown, not zero: the attempt is
 * recorded with null token counts, provenance `uncertain` and no cost.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport } from '../../src/providers/types.js';
import { ResponseCache } from '../../src/ops/cache/index.js';

const env = { ANTHROPIC_API_KEY: 'sk-ant-api03-envkey' } as NodeJS.ProcessEnv;

function message(usage?: Record<string, number>): string {
  return JSON.stringify({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'hi' }],
    stop_reason: 'end_turn',
    ...(usage ? { usage } : {}),
  });
}

function harness(body: string, cache?: ResponseCache) {
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
  const gateway = createGateway({
    config: defaultConfig(),
    registry: buildProviderRegistry({ env }),
    transport: (async () => ({
      status: 200,
      headers: { 'request-id': 'req_1' },
      body,
    })) as Transport,
    sinks,
    outbox,
    cache,
  });
  return { gateway, events };
}

const request: GatewayRequest = {
  method: 'POST',
  url: '/v1/messages',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-5',
    max_tokens: 64,
    temperature: 0,
    messages: [{ role: 'user', content: 'hi' }],
  }),
};

describe('usage honesty', () => {
  it('records missing usage as uncertain with null counts and no cost', async () => {
    const { gateway, events } = harness(message());
    const res = await gateway.handle(request);
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e.provenance).toBe('uncertain');
    expect(e.inputTokens).toBeNull();
    expect(e.outputTokens).toBeNull();
    expect(e.cacheReadTokens).toBeNull();
    expect(e.costEstimateUsd).toBeUndefined();
  });

  it('records reported usage as observed', async () => {
    const { gateway, events } = harness(
      message({ input_tokens: 12, output_tokens: 3 }),
    );
    await gateway.handle(request);
    expect(events[0].provenance).toBe('observed');
    expect(events[0].inputTokens).toBe(12);
    expect(events[0].outputTokens).toBe(3);
  });

  it('records a cache hit as an observed zero, not as unknown', async () => {
    const cache = new ResponseCache(
      {
        enabled: true,
        maxSizeMb: 10,
        defaultTtlSeconds: 60,
        onlyWhenDeterministic: true,
      },
      { database: new Database(':memory:') },
    );
    const { gateway, events } = harness(
      message({ input_tokens: 12, output_tokens: 3 }),
      cache,
    );
    await gateway.handle(request);
    await gateway.handle(request);
    const hit = events[1];
    expect(hit.outcome).toBe('cache_hit');
    expect(hit.provenance).toBe('observed');
    expect(hit.inputTokens).toBe(0);
    expect(hit.outputTokens).toBe(0);
  });
});

describe('a complete upstream error is a known zero (Q12, option B)', () => {
  // The provider answered with an error status and a full body: nothing was
  // generated, so the attempt is an estimated zero, not unknown usage. A
  // connection failure stays uncertain: the request may have been processed.
  function failing(fail: () => Promise<never> | Promise<object>) {
    const attempts: CanonicalUsageEvent[] = [];
    const sinks = new EventSinkRegistry();
    sinks.register({
      name: 'capture',
      onAttemptFinal: (e) => {
        attempts.push(e);
      },
      onLogicalRequestFinal: (e) => {
        attempts.push(e);
      },
    });
    const gateway = createGateway({
      config: defaultConfig(),
      registry: buildProviderRegistry({
        env: {
          ...env,
          OPENAI_API_KEY: 'sk-openai-envkey',
        } as NodeJS.ProcessEnv,
      }),
      transport: fail as unknown as Transport,
      sinks,
      outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
    });
    return { gateway, attempts };
  }
  const rateLimited = async () => ({
    status: 429,
    headers: { 'retry-after': '3' },
    body: JSON.stringify({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'slow down' },
    }),
  });

  it.each([
    ['messages', request],
    [
      'responses',
      {
        method: 'POST',
        url: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', input: 'hi' }),
      },
    ],
    [
      'chat',
      {
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      },
    ],
  ] as Array<[string, GatewayRequest]>)(
    'records a %s 429 as an estimated zero',
    async (_name, req) => {
      const { gateway, attempts } = failing(rateLimited);
      const res = await gateway.handle(req);
      expect(res.status).toBe(429);
      expect(attempts.length).toBeGreaterThan(0);
      for (const e of attempts) {
        expect(e.provenance).toBe('estimated');
        expect(e.inputTokens).toBe(0);
        expect(e.outputTokens).toBe(0);
      }
    },
  );

  it('keeps a connection failure uncertain', async () => {
    const { gateway, attempts } = failing(async () => {
      throw new Error('socket hang up');
    });
    await gateway.handle(request);
    expect(attempts.length).toBeGreaterThan(0);
    for (const e of attempts) {
      expect(e.provenance).toBe('uncertain');
      expect(e.inputTokens).toBeNull();
    }
  });
});
