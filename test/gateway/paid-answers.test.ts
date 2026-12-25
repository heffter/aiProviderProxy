/**
 * Task 143: an answer that was paid for reaches the client whatever goes wrong
 * in the bookkeeping around it, and a budget holds without the main ledger.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { EventSinkRegistry } from '../../src/lifecycle/event-sinks.js';
import { ProviderLimitTracker } from '../../src/ops/limits/provider-limits.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { GatewayDeps } from '../../src/gateway/server.js';
import { attestNoTraining } from '../helpers/content-use.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-paid-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function harness(
  extra: Partial<GatewayDeps>,
  usage: object,
  wait?: Promise<void>,
) {
  const events: CanonicalUsageEvent[] = [];
  const sinks = new EventSinkRegistry();
  sinks.register({
    name: 'capture',
    onLogicalRequestFinal: (e) => void events.push(e),
  });
  let calls = 0;
  const gateway = createGateway({
    config: attestNoTraining(defaultConfig()),
    registry: buildProviderRegistry({
      env: { OPENAI_API_KEY: 'k' },
      providers: {},
    }),
    dataDir: dir,
    sinks,
    transport: async () => {
      calls += 1;
      await wait;
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          choices: [{ message: { content: 'paid' }, finish_reason: 'stop' }],
          usage,
        }),
      };
    },
    ...extra,
  });
  const ask = () =>
    gateway.handle({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.5',
        temperature: 0,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
  return { ask, events, calls: () => calls };
}

const USAGE = { prompt_tokens: 1, completion_tokens: 1 };

describe('an answer that was paid for', () => {
  it('survives a response cache that fails to read and to write', async () => {
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const broken = () => {
      throw new Error('database is locked');
    };
    const { ask } = harness(
      {
        cache: { shouldBypass: () => false, get: broken, set: broken } as never,
      },
      USAGE,
    );
    const res = await ask();
    expect(res.status).toBe(200);
    expect(res.body).toContain('paid');
    expect(said.mock.calls.join()).toContain('database is locked');
  });

  it('survives an impossible token count, whose usage is then unknown', async () => {
    const { ask, events } = harness(
      {},
      { prompt_tokens: -5, completion_tokens: 1 },
    );
    expect((await ask()).status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0].provenance).toBe('uncertain');
    expect(events[0].inputTokens).toBeNull();
  });

  it('survives an outbox that cannot store its event, and says so once', async () => {
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { ask } = harness(
      {
        outbox: {
          enqueue: () => {
            throw new Error('disk full');
          },
        } as never,
      },
      USAGE,
    );
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(200);
    const about = said.mock.calls.filter((c) =>
      String(c[0]).includes('disk full'),
    );
    expect(about).toHaveLength(1);
  });
});

describe('a provider budget without the main ledger', () => {
  it('is not passed by requests sent at the same time', async () => {
    let open: () => void = () => undefined;
    const providerLimits = new ProviderLimitTracker({
      limits: { openai: { budgetUsd: 1, period: '1mo', alertThresholds: [] } },
      price: () => 0.6,
    });
    const { ask, calls } = harness(
      { providerLimits, estimateHop: () => 0.6 },
      USAGE,
      new Promise((r) => (open = r)),
    );
    const all = [ask(), ask(), ask(), ask()];
    await new Promise((r) => setTimeout(r, 50));
    open();
    const statuses = (await Promise.all(all)).map((r) => r.status);
    // A soft limit: the request that crosses it is still sent.
    expect(calls()).toBe(2);
    expect(statuses.filter((s) => s === 200)).toHaveLength(2);
  });
});
