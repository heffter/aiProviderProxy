/** `GET /metrics` (Task 115): who may read it, and what a runtime reports. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/schema.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { MetricsRegistry } from '../../src/ops/metrics/metrics.js';
import type { Transport } from '../../src/providers/types.js';

const TOKEN = 'gw-token-metrics';
const get = (headers: Record<string, string> = {}) => ({
  method: 'GET',
  url: '/metrics',
  headers,
  body: '',
});

function gatewayWith(metrics: boolean, adjust: (c: Config) => void) {
  const config = defaultConfig();
  adjust(config);
  const registry = new MetricsRegistry();
  registry.inc('aipp_demo_total', 'demo');
  return createGateway({
    config,
    registry: buildProviderRegistry({ env: {} }),
    ...(metrics ? { metrics: registry } : {}),
  });
}

const lan = (c: Config): void => {
  c.server.host = '0.0.0.0';
  c.server.accessToken = TOKEN;
};

describe('GET /metrics', () => {
  it('serves the text format on a loopback gateway', async () => {
    const res = await gatewayWith(true, () => undefined).handle(get());
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe(
      'text/plain; version=0.0.4; charset=utf-8',
    );
    expect(res.headers['cache-control']).toBe('no-store');
    expect(String(res.body)).toBe(
      '# HELP aipp_demo_total demo\n# TYPE aipp_demo_total counter\naipp_demo_total 1\n',
    );
  });

  it('needs the access token off loopback', async () => {
    const gateway = gatewayWith(true, lan);
    const anonymous = await gateway.handle(get());
    expect(anonymous.status).toBe(403);
    expect(String(anonymous.body)).not.toContain('aipp_demo_total');
    expect(
      (await gateway.handle(get({ 'x-aipp-token': 'wrong' }))).status,
    ).toBe(403);
    const known = await gateway.handle(get({ 'x-aipp-token': TOKEN }));
    expect(known.status).toBe(200);
    expect(String(known.body)).toContain('aipp_demo_total 1');
  });

  it('answers 404 with the setting to change when metrics are off', async () => {
    const res = await gatewayWith(false, () => undefined).handle(get());
    expect(res.status).toBe(404);
    expect(String(res.body)).toContain('metrics.enabled');
  });

  it('does not show that metrics are off to a caller without the token', async () => {
    const res = await gatewayWith(false, lan).handle(get());
    expect(res.status).toBe(403);
  });
});

describe('/metrics on a composed runtime', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aipp-metrics-'));
    process.env.AIPP_TEST_METRICS_KEY = 'sk-test';
  });
  afterEach(() => {
    delete process.env.AIPP_TEST_METRICS_KEY;
    rmSync(home, { recursive: true, force: true });
  });

  const transport: Transport = async () => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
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
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    }),
  });

  function configured(): Config {
    const config = defaultConfig();
    (config.providers as Record<string, unknown>).openai = {
      enabled: true,
      allowPrivateNetwork: false,
      credential: { type: 'env', name: 'AIPP_TEST_METRICS_KEY' },
    };
    return config;
  }

  const chat = {
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  };

  it('reports a served request, its attempt and its tokens', async () => {
    const runtime = createGatewayRuntime(configured(), {
      home,
      transport,
      startProxy: false,
    });
    try {
      const before = String((await runtime.gateway.handle(get())).body);
      expect(before).toContain('aipp_active_requests 0');
      expect(before).toContain('aipp_cooldowns_open 0');
      expect(before).toMatch(/aipp_build_info\{version="[^"]+"\} 1/);
      expect(before).not.toContain('aipp_requests_total');

      const res = await runtime.gateway.handle(chat);
      expect(res.status, String(res.body)).toBe(200);
      await runtime.sinks.drain();

      const text = String((await runtime.gateway.handle(get())).body);
      expect(text).toContain(
        'aipp_requests_total{surface="openai_chat",outcome="success"} 1',
      );
      expect(text).toContain(
        'aipp_attempts_total{provider="openai",outcome="success"} 1',
      );
      expect(text).toContain(
        'aipp_tokens_total{provider="openai",kind="input"} 11',
      );
      expect(text).toContain(
        'aipp_tokens_total{provider="openai",kind="output"} 7',
      );
      expect(text).toContain(
        'aipp_request_duration_seconds_count{surface="openai_chat"} 1',
      );
      expect(text).toContain('aipp_sink_queue_depth{sink="metrics"} 0');
      expect(text).toContain('aipp_sink_queue_depth{sink="history"} 0');
      // The model name is not a label anywhere.
      expect(text).not.toContain('gpt-4o');
    } finally {
      await runtime.stop();
    }
  });

  it('collects nothing and answers 404 when metrics are off', async () => {
    const config = configured();
    config.metrics.enabled = false;
    const runtime = createGatewayRuntime(config, {
      home,
      transport,
      startProxy: false,
    });
    try {
      expect(runtime.sinks.getStats('metrics')).toBeUndefined();
      expect((await runtime.gateway.handle(get())).status).toBe(404);
    } finally {
      await runtime.stop();
    }
  });

  it('uses the configured buckets', async () => {
    const config = configured();
    config.metrics.durationBucketsSeconds = [7, 77];
    const runtime = createGatewayRuntime(config, {
      home,
      transport,
      startProxy: false,
    });
    try {
      await runtime.gateway.handle(chat);
      await runtime.sinks.drain();
      const text = String((await runtime.gateway.handle(get())).body);
      expect(text).toContain(
        'aipp_request_duration_seconds_bucket{surface="openai_chat",le="77"} 1',
      );
      expect(text).not.toContain('le="600"');
    } finally {
      await runtime.stop();
    }
  });
});

describe('metrics settings', () => {
  it('refuses buckets that are not ascending', async () => {
    const { configSchema } = await import('../../src/config/schema.js');
    expect(
      configSchema.safeParse({ metrics: { durationBucketsSeconds: [1, 1] } })
        .success,
    ).toBe(false);
    expect(
      configSchema.safeParse({ metrics: { durationBucketsSeconds: [2, 1] } })
        .success,
    ).toBe(false);
    expect(
      configSchema.safeParse({ metrics: { firstTokenBucketsSeconds: [] } })
        .success,
    ).toBe(false);
    expect(
      configSchema.safeParse({ metrics: { durationBucketsSeconds: [1, 2] } })
        .success,
    ).toBe(true);
    expect(configSchema.safeParse({ metrics: { bogus: 1 } }).success).toBe(
      false,
    );
  });
});
