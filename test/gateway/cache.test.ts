/**
 * Response-cache integration (epic AIPP-11, subtask 11.4).
 *
 * A deterministic request is replayed from cache without an upstream call, and
 * the cache-hit event is excluded from Tokemetry export.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  createGateway,
  type GatewayDeps,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport } from '../../src/providers/types.js';
import { ResponseCache } from '../../src/ops/cache/index.js';
import { ToolAuthorizer } from '../../src/tools/index.js';

const env = { ANTHROPIC_API_KEY: 'sk-ant-api03-envkey' } as NodeJS.ProcessEnv;

const anthropicOk = JSON.stringify({
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});

function harness(cache: ResponseCache, toolAuthorizer?: ToolAuthorizer) {
  const events: CanonicalUsageEvent[] = [];
  let calls = 0;
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => {
      events.push(e);
    },
  });
  const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
  const deps: GatewayDeps = {
    config: defaultConfig(),
    registry: buildProviderRegistry({ env }),
    transport: (async () => {
      calls += 1;
      return { status: 200, headers: { 'request-id': 'r' }, body: anthropicOk };
    }) as Transport,
    sinks,
    outbox,
    cache,
    toolAuthorizer,
  };
  return { gateway: createGateway(deps), events, outbox, calls: () => calls };
}

function messages(
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0,
      ...extra,
    }),
  };
}

function cache() {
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

describe('response cache', () => {
  it('replays a deterministic request from cache without dispatching', async () => {
    const { gateway, events, outbox, calls } = harness(cache());

    const r1 = await gateway.handle(messages());
    expect(r1.status).toBe(200);
    expect(r1.headers['x-aipp-cache']).toBeUndefined(); // miss

    const r2 = await gateway.handle(messages());
    expect(r2.status).toBe(200);
    expect(r2.headers['x-aipp-cache']).toBe('hit');
    expect(JSON.parse(r2.body)).toEqual(JSON.parse(anthropicOk));

    // Upstream was called once (the miss); the hit replayed locally.
    expect(calls()).toBe(1);

    // Two logical events (miss + hit), but the hit is excluded from export.
    expect(events).toHaveLength(2);
    expect(events[1].outcome).toBe('cache_hit');
    expect(outbox.counts().pending).toBe(1); // only the miss was enqueued
  });

  it('does not cache a request with unset temperature by default (Task 29)', async () => {
    const { gateway, calls } = harness(cache());
    await gateway.handle(messages({ temperature: undefined }));
    await gateway.handle(messages({ temperature: undefined }));
    expect(calls()).toBe(2);
  });

  it("never replays one credential's response to another (Task 29)", async () => {
    const { gateway, calls } = harness(cache());
    await gateway.handle(
      messages({}, { 'x-api-key': 'sk-ant-api03-client-a' }),
    );
    const second = await gateway.handle(
      messages({}, { 'x-api-key': 'sk-ant-api03-client-b' }),
    );
    expect(second.headers['x-aipp-cache']).toBeUndefined();
    expect(calls()).toBe(2);
    // The same credential does hit.
    const third = await gateway.handle(
      messages({}, { 'x-api-key': 'sk-ant-api03-client-a' }),
    );
    expect(third.headers['x-aipp-cache']).toBe('hit');
  });

  it('does not replay across different anthropic-beta headers (Task 29)', async () => {
    const { gateway, calls } = harness(cache());
    await gateway.handle(messages());
    await gateway.handle(
      messages({}, { 'anthropic-beta': 'interleaved-thinking-2025-05-14' }),
    );
    expect(calls()).toBe(2);
  });

  it('replays a cached streaming request as an event stream', async () => {
    const { gateway, calls } = harness(cache());
    const r1 = await gateway.handle(messages({ stream: true }));
    const r2 = await gateway.handle(messages({ stream: true }));
    expect(calls()).toBe(1);
    expect(r2.headers['x-aipp-cache']).toBe('hit');
    // A streaming client must get the same wire format on a hit as on a miss.
    expect(r2.headers['content-type']).toBe(r1.headers['content-type']);
    expect(r2.headers['content-type']).toContain('text/event-stream');
    expect(r2.body).toContain('event: message_stop');
  });

  it('does not cache a non-deterministic request', async () => {
    const { gateway, calls } = harness(cache());
    await gateway.handle(messages({ temperature: 0.9 }));
    await gateway.handle(messages({ temperature: 0.9 }));
    expect(calls()).toBe(2); // both dispatched; no cache
  });
});

describe('response cache and the tool policy (Task 54.10)', () => {
  const tools = (names: string[]) => ({
    tools: names.map((name) => ({ name, input_schema: { type: 'object' } })),
  });

  it('never serves a cached answer to a request the tool policy refuses', async () => {
    const { gateway, calls } = harness(
      cache(),
      new ToolAuthorizer({ enabled: true, trustClientHeaders: true }),
    );
    // The search pack allows web_search; the answer is cached.
    const a = await gateway.handle(
      messages(tools(['web_search']), { 'x-task-type': 'search' }),
    );
    expect(a.status).toBe(200);
    // The code pack denies it: the same body must be refused, not replayed.
    const b = await gateway.handle(
      messages(tools(['web_search']), { 'x-task-type': 'code' }),
    );
    expect(b.status).toBe(403);
    expect(b.headers['x-aipp-cache']).toBeUndefined();
    expect(calls()).toBe(1);
  });

  it('keys the cache on the tool decision', async () => {
    const { gateway, calls } = harness(
      cache(),
      new ToolAuthorizer({ enabled: true, trustClientHeaders: true }),
    );
    // Same body; search strips bash, code strips web_search.
    await gateway.handle(
      messages(tools(['bash', 'web_search']), { 'x-task-type': 'search' }),
    );
    const b = await gateway.handle(
      messages(tools(['bash', 'web_search']), { 'x-task-type': 'code' }),
    );
    expect(b.headers['x-aipp-cache']).toBeUndefined();
    expect(calls()).toBe(2);
  });
});
