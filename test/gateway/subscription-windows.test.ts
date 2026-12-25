/**
 * Subscription-window readings through the real gateway (Task 67): a
 * subscription response feeds the tracker, a refusal does too, an API-key
 * response does not, and the dashboard API serves the readings.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Transport } from '../../src/providers/types.js';
import {
  SubscriptionWindowTracker,
  type WindowAlert,
} from '../../src/ops/subscription/windows.js';

const OAT = 'sk-ant-oat01-subscription-token';
const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-configured',
} as NodeJS.ProcessEnv;

const okBody = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});
const limitBody = JSON.stringify({
  type: 'error',
  error: { type: 'rate_limit_error', message: 'limit reached' },
});

function windowHeaders(u5: string, status = 'allowed') {
  return {
    'content-type': 'application/json',
    'anthropic-ratelimit-unified-5h-utilization': u5,
    'anthropic-ratelimit-unified-5h-reset': '1797021600',
    'anthropic-ratelimit-unified-5h-status': status,
    'anthropic-ratelimit-unified-status': status,
  };
}

function setup(reply: {
  status: number;
  body: string;
  u5: string;
  s?: string;
  org?: string;
}) {
  const config = defaultConfig();
  config.routing.retry.maxAttempts = 1;
  const alerts: WindowAlert[] = [];
  const tracker = new SubscriptionWindowTracker({
    thresholds: [80, 95],
    onThreshold: (a) => alerts.push(a),
  });
  const transport: Transport = async () => ({
    status: reply.status,
    headers: {
      ...windowHeaders(reply.u5, reply.s),
      ...(reply.org ? { 'anthropic-organization-id': reply.org } : {}),
    },
    body: reply.body,
  });
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({
      env,
      providers: config.providers as Record<string, never>,
    }),
    transport,
    subscriptionWindows: tracker,
    sleep: async () => undefined,
  });
  const send = (auth: Record<string, string>) =>
    gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
  return { gateway, tracker, alerts, send };
}

describe('subscription windows through the gateway', () => {
  it('records the readings of a subscription response under a fingerprint', async () => {
    const { tracker, alerts, send } = setup({
      status: 200,
      body: okBody,
      u5: '0.85',
    });
    const res = await send({ authorization: `Bearer ${OAT}` });
    expect(res.status).toBe(200);
    const [snap] = tracker.snapshots();
    expect(snap.windows).toEqual([
      {
        window: '5h',
        utilization: 0.85,
        resetsAt: 1797021600000,
        status: 'allowed',
      },
    ]);
    // A fingerprint, never the credential itself.
    expect(snap.account).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(tracker.snapshots())).not.toContain(OAT);
    expect(alerts.map((a) => a.threshold)).toEqual([80]);
  });

  it('records the readings of a refused (429) subscription response', async () => {
    const { tracker, send } = setup({
      status: 429,
      body: limitBody,
      u5: '1.0',
      s: 'rejected',
    });
    const res = await send({ authorization: `Bearer ${OAT}` });
    expect(res.status).toBe(429);
    expect(tracker.snapshots()[0].status).toBe('rejected');
  });

  it('keeps one account when the OAuth token rotates', async () => {
    const { tracker, send } = setup({
      status: 200,
      body: okBody,
      u5: '0.85',
      org: 'org-uuid-1',
    });
    await send({ authorization: `Bearer ${OAT}` });
    await send({ authorization: 'Bearer sk-ant-oat01-refreshed-token' });
    expect(tracker.snapshots()).toHaveLength(1);
    expect(JSON.stringify(tracker.snapshots())).not.toContain('org-uuid-1');
  });

  it('ignores an API-key response', async () => {
    const { tracker, send } = setup({ status: 200, body: okBody, u5: '0.5' });
    await send({});
    expect(tracker.snapshots()).toEqual([]);
  });

  it('serves the readings on the dashboard API', async () => {
    const { gateway, send } = setup({ status: 200, body: okBody, u5: '0.3' });
    await send({ authorization: `Bearer ${OAT}` });
    const res = await gateway.handle({
      method: 'GET',
      url: '/api/subscription-windows',
      headers: {},
      body: '',
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(String(res.body)) as {
      enabled: boolean;
      thresholds: number[];
      snapshots: Array<{ windows: Array<{ utilization: number }> }>;
    };
    expect(body.enabled).toBe(true);
    expect(body.thresholds).toEqual([80, 95]);
    expect(body.snapshots[0].windows[0].utilization).toBe(0.3);
  });

  it('says when a plan is stopped by no window (Task 146)', async () => {
    const { gateway, tracker } = setup({
      status: 200,
      body: okBody,
      u5: '0.1',
    });
    const stopped = async (status: string): Promise<unknown> => {
      tracker.observeSnapshot({
        account: 'a',
        provider: 'openai',
        status,
        observedAt: Date.now(),
        windows: [
          { window: '5h', utilization: 0.1, resetsAt: Date.now() + 3_600_000 },
        ],
      });
      const res = await gateway.handle({
        method: 'GET',
        url: '/api/subscription-windows',
        headers: {},
        body: '',
      });
      const { snapshots } = JSON.parse(String(res.body)) as {
        snapshots: Array<{ planStopped: boolean }>;
      };
      return snapshots[0].planStopped;
    };
    expect(await stopped('rejected')).toBe(true);
    expect(await stopped('allowed')).toBe(false);
  });

  it('serves a forecast with each snapshot (Task 116)', async () => {
    const { gateway, send } = setup({ status: 200, body: okBody, u5: '0.3' });
    await send({ authorization: `Bearer ${OAT}` });
    const res = await gateway.handle({
      method: 'GET',
      url: '/api/subscription-windows',
      headers: {},
      body: '',
    });
    const body = JSON.parse(String(res.body)) as {
      snapshots: Array<{
        windows: Array<{ window: string }>;
        forecast: Array<{ window: string; state: string; utilization: number }>;
      }>;
    };
    const [snapshot] = body.snapshots;
    // One forecast per window, in the same order.
    expect(snapshot.forecast.map((f) => f.window)).toEqual(
      snapshot.windows.map((w) => w.window),
    );
    expect(snapshot.forecast[0].utilization).toBe(0.3);
    expect(['holds', 'runs-out', 'reset', 'unknown']).toContain(
      snapshot.forecast[0].state,
    );
  });
});
