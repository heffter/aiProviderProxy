/** A crossed window threshold reaches the desktop notifier (Task 116). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { defaultConfig } from '../../src/config/schema.js';
import type { DesktopNotification } from '../../src/ops/notify/desktop.js';
import type { Transport } from '../../src/providers/types.js';

const OAT = 'sk-ant-oat01-subscription-token';
const okBody = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-5',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-notify-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function runtimeWith(utilization: string, notify: boolean, alerts = false) {
  const shown: DesktopNotification[] = [];
  const reset = Math.floor(Date.now() / 1000) + 3 * 86_400;
  const transport: Transport = async () => ({
    status: 200,
    headers: {
      'content-type': 'application/json',
      'anthropic-ratelimit-unified-7d-utilization': utilization,
      'anthropic-ratelimit-unified-7d-reset': String(reset),
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-status': 'allowed',
    },
    body: okBody,
  });
  const config = defaultConfig();
  config.routing.retry.maxAttempts = 1;
  config.alerts.enabled = alerts;
  config.alerts.desktopNotifications.enabled = alerts;
  const runtime = createGatewayRuntime(config, {
    home,
    transport,
    startProxy: false,
    warn: () => undefined,
    ...(notify
      ? { desktopNotify: (n: DesktopNotification) => shown.push(n) }
      : {}),
  });
  const send = () =>
    runtime.gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OAT}`,
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
  return { runtime, send, shown };
}

describe('desktop notification on a crossed window threshold', () => {
  it('is shown once per crossing, with the forecast in its text', async () => {
    const { runtime, send, shown } = runtimeWith('0.91', true);
    try {
      expect((await send()).status).toBe(200);
      await send();
      // 91% is past the 80% threshold only: one crossing, one notification.
      expect(shown).toHaveLength(1);
      expect(shown[0].title).toBe('aipp: Claude 7d window at 91%');
      expect(shown[0].body).toMatch(
        /^Past the 80% mark\. Resets in (2d 23h|3d 0h)\. At this pace it runs out in about 16h \d+m\.$/,
      );
    } finally {
      await runtime.stop();
    }
  });

  it('is shown once also when alerts have notifications of their own', async () => {
    const { runtime, send, shown } = runtimeWith('0.91', true, true);
    try {
      await send();
      expect(shown.map((n) => n.title)).toEqual([
        'aipp: Claude 7d window at 91%',
      ]);
    } finally {
      await runtime.stop();
    }
  });

  it('is not shown below the thresholds', async () => {
    const { runtime, send, shown } = runtimeWith('0.5', true);
    try {
      await send();
      expect(shown).toEqual([]);
    } finally {
      await runtime.stop();
    }
  });

  it('is off by default', () => {
    expect(defaultConfig().subscriptionWindows.desktopNotifications).toEqual({
      enabled: false,
      timeoutSeconds: 15,
    });
  });
});
