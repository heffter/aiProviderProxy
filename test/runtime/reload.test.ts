/** Reloading the configuration of a running gateway (Task 115). */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { defaultConfig, type Config } from '../../src/config/schema.js';
import { BudgetManager } from '../../src/ops/budget/budget.js';
import { AlertManager } from '../../src/ops/alerts/manager.js';
import { AnomalyDetector } from '../../src/ops/anomaly/detector.js';
import { ResponseCache } from '../../src/ops/cache/cache.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-reload-'));
  process.env.AIPP_TEST_RELOAD_KEY = 'sk-test';
});
afterEach(() => {
  delete process.env.AIPP_TEST_RELOAD_KEY;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function base(): Config {
  const config = defaultConfig();
  (config.providers as Record<string, unknown>).openai = {
    enabled: true,
    allowPrivateNetwork: false,
    credential: { type: 'env', name: 'AIPP_TEST_RELOAD_KEY' },
  };
  return config;
}

function upstream(status = 200) {
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    return {
      status,
      headers: { 'content-type': 'application/json' },
      body:
        status === 200
          ? JSON.stringify({
              id: 'chatcmpl-1',
              object: 'chat.completion',
              model: 'gpt-4o',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'hi' },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: 1,
                completion_tokens: 1,
                total_tokens: 2,
              },
            })
          : JSON.stringify({ error: { message: 'down' } }),
    };
  };
  return { transport, sent };
}

const chat = (model: string) => ({
  method: 'POST',
  url: '/v1/chat/completions',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
});

describe('runtime.reload', () => {
  it('makes a new model override work for the next request', async () => {
    const { transport, sent } = upstream();
    const runtime = createGatewayRuntime(base(), {
      home,
      transport,
      startProxy: false,
    });
    try {
      expect((await runtime.gateway.handle(chat('house-model'))).status).toBe(
        400,
      );
      const next = base();
      next.models.overrides = { 'house-model': 'gpt-4o' };
      expect(runtime.reload(next)).toEqual({
        applied: ['models.overrides'],
        pending: [],
      });
      const res = await runtime.gateway.handle(chat('house-model'));
      expect(res.status, String(res.body)).toBe(200);
      expect(JSON.parse(sent.at(-1)?.body ?? '{}').model).toBe('gpt-4o');
    } finally {
      await runtime.stop();
    }
  });

  it('reports a setting that needs a restart and does not apply it', async () => {
    const runtime = createGatewayRuntime(base(), {
      home,
      transport: upstream().transport,
      startProxy: false,
    });
    try {
      const next = base();
      // Off loopback with a token: applied at once this would lock out
      // every client that has no token.
      next.server.host = '0.0.0.0';
      next.server.accessToken = 'a-new-token';
      const result = runtime.reload(next);
      expect(result.applied).toEqual([]);
      expect(result.pending).toEqual(['server.accessToken', 'server.host']);
      // Still a loopback gateway: no token is asked for.
      const res = await runtime.gateway.handle({
        method: 'GET',
        url: '/v1/models',
        headers: {},
        body: '',
      });
      expect(res.status).toBe(200);
    } finally {
      await runtime.stop();
    }
  });

  it('does not let a changed provider address take effect', async () => {
    const { transport, sent } = upstream();
    const runtime = createGatewayRuntime(base(), {
      home,
      transport,
      startProxy: false,
    });
    try {
      const next = base();
      (next.providers as Record<string, { baseUrl?: string }>).openai.baseUrl =
        'https://elsewhere.example/v1';
      expect(runtime.reload(next).pending).toEqual(['providers.openai']);
      await runtime.gateway.handle(chat('gpt-4o'));
      expect(sent.at(-1)?.url).not.toContain('elsewhere.example');
    } finally {
      await runtime.stop();
    }
  });

  it('gives the circuit breakers their new settings', async () => {
    const config = base();
    config.routing.cooldown.allowedFails = 1;
    const runtime = createGatewayRuntime(config, {
      home,
      transport: upstream(500).transport,
      startProxy: false,
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        await runtime.gateway.handle(chat('gpt-4o'));
      }
      expect(runtime.gateway.openBreakers().length).toBeGreaterThan(0);
      const next = structuredClone(config);
      next.routing.cooldown.enabled = false;
      expect(runtime.reload(next).applied).toEqual(['routing.cooldown']);
      expect(runtime.gateway.openBreakers()).toEqual([]);
    } finally {
      await runtime.stop();
    }
  });

  it('hands the budget, alert, anomaly and cache settings to their subsystems', async () => {
    const budget = vi.spyOn(BudgetManager.prototype, 'updateConfig');
    const alerts = vi.spyOn(AlertManager.prototype, 'updateConfig');
    const anomaly = vi.spyOn(AnomalyDetector.prototype, 'updateConfig');
    const cache = vi.spyOn(ResponseCache.prototype, 'updateConfig');
    const config = base();
    config.budget.enabled = true;
    config.alerts.enabled = true;
    config.anomaly.enabled = true;
    config.cache.enabled = true;
    const runtime = createGatewayRuntime(config, {
      home,
      transport: upstream().transport,
      startProxy: false,
    });
    try {
      const next = structuredClone(config);
      next.budget.dailyUsd = 3;
      next.budget.enabled = false; // needs a restart: must stay on
      next.alerts.cooldownMs = next.alerts.cooldownMs + 7000;
      next.anomaly.maxBufferSize = 55;
      const result = runtime.reload(next);
      expect(result.applied).toEqual([
        'alerts.cooldownMs',
        'anomaly.maxBufferSize',
        'budget.dailyUsd',
      ]);
      expect(result.pending).toEqual(['budget.enabled']);
      expect(budget).toHaveBeenCalledTimes(1);
      expect(budget.mock.calls[0][0]).toMatchObject({
        dailyUsd: 3,
        enabled: true,
      });
      expect(alerts.mock.calls[0][0].cooldownMs).toBe(next.alerts.cooldownMs);
      expect(anomaly.mock.calls[0][0].maxBufferSize).toBe(55);
      expect(cache).toHaveBeenCalledTimes(1);
      expect(cache.mock.calls[0][0]).toEqual(config.cache);
    } finally {
      await runtime.stop();
    }
  });

  it('touches nothing when no hot setting changed', async () => {
    const budget = vi.spyOn(BudgetManager.prototype, 'updateConfig');
    const config = base();
    config.budget.enabled = true;
    const runtime = createGatewayRuntime(config, {
      home,
      transport: upstream().transport,
      startProxy: false,
    });
    try {
      expect(runtime.reload(structuredClone(config))).toEqual({
        applied: [],
        pending: [],
      });
      const next = structuredClone(config);
      next.server.port += 1;
      runtime.reload(next);
      expect(budget).not.toHaveBeenCalled();
    } finally {
      await runtime.stop();
    }
  });
});

describe('a serving runtime watches its configuration file', () => {
  const waitFor = async (done: () => boolean, ms = 8000) => {
    const end = Date.now() + ms;
    while (!done() && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  async function serve(edit: (c: Config) => void) {
    const file = join(home, 'config.json');
    // A file cannot say port 0; the runtime below binds a free port, so
    // the port is reported as waiting for a restart and nothing more.
    const initial = {
      server: { configReload: { pollSeconds: 1 } },
      proxy: { enabled: false },
    };
    writeFileSync(file, JSON.stringify(initial));
    const config = defaultConfig();
    config.server.port = 0;
    config.server.configReload.pollSeconds = 1;
    config.proxy.enabled = false;
    edit(config);
    const logs: string[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      transport: upstream().transport,
      warn: (m) => logs.push(m),
      configFile: file,
    });
    await runtime.listen();
    return { runtime, logs, file, initial };
  }

  it('applies a valid edit and keeps running on an invalid one', async () => {
    const { runtime, logs, file, initial } = await serve(() => undefined);
    try {
      writeFileSync(
        file,
        JSON.stringify({ ...initial, models: { overrides: { a: 'gpt-4o' } } }),
      );
      await waitFor(() => logs.some((l) => l.includes('applied:')));
      expect(logs.join('\n')).toContain('applied: models.overrides');

      writeFileSync(file, '{ not json');
      await waitFor(() => logs.some((l) => l.includes('was not applied')));
      expect(logs.join('\n')).toContain('was not applied');
      // The override from the last good file is still in force.
      const res = await runtime.gateway.handle(chat('a'));
      expect(res.status).not.toBe(400);
    } finally {
      await runtime.stop();
    }
  }, 30_000);

  it('does not watch when configReload is off', async () => {
    const { runtime, logs, file, initial } = await serve((c) => {
      c.server.configReload.enabled = false;
    });
    try {
      writeFileSync(
        file,
        JSON.stringify({ ...initial, models: { overrides: { a: 'gpt-4o' } } }),
      );
      await new Promise((r) => setTimeout(r, 3500));
      expect(logs.filter((l) => l.startsWith('config:'))).toEqual([]);
    } finally {
      await runtime.stop();
    }
  }, 30_000);
});
