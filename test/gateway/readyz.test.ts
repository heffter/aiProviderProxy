/** `GET /readyz` (Task 115): readiness, apart from `/health`. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { guardRequest } from '../../src/gateway/request-guard.js';
import { defaultConfig, type Config } from '../../src/config/schema.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import type { ReadinessReport } from '../../src/ops/readiness/readiness.js';

const TOKEN = 'gw-token-readyz';

function gatewayWith(
  report: ReadinessReport | undefined,
  adjust: (c: Config) => void = () => undefined,
) {
  const config = defaultConfig();
  adjust(config);
  return createGateway({
    config,
    registry: buildProviderRegistry({ env: {} }),
    ...(report ? { readiness: () => report } : {}),
  });
}

const get = (headers: Record<string, string> = {}) => ({
  method: 'GET',
  url: '/readyz',
  headers,
  body: '',
});

const lan = (c: Config): void => {
  c.server.host = '0.0.0.0';
  c.server.accessToken = TOKEN;
};

const failing: ReadinessReport = {
  status: 'not_ready',
  checks: [{ name: 'store:budget', status: 'fail', detail: 'not open' }],
};
const degraded: ReadinessReport = {
  status: 'degraded',
  checks: [{ name: 'price-snapshot', status: 'warn', detail: 'old' }],
};

describe('GET /readyz', () => {
  it('answers 200 and ready when nothing is wrong', async () => {
    const res = await gatewayWith({ status: 'ready', checks: [] }).handle(
      get(),
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(String(res.body))).toEqual({
      status: 'ready',
      checks: [],
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers 503 when a check failed', async () => {
    const res = await gatewayWith(failing).handle(get());
    expect(res.status).toBe(503);
    expect(JSON.parse(String(res.body))).toEqual(failing);
  });

  it('stays 200 when a check only warns', async () => {
    const res = await gatewayWith(degraded).handle(get());
    expect(res.status).toBe(200);
    expect(JSON.parse(String(res.body)).status).toBe('degraded');
  });

  it('reports ready when the gateway was built without checks', async () => {
    const res = await gatewayWith(undefined).handle(get());
    expect(res.status).toBe(200);
    expect(JSON.parse(String(res.body)).status).toBe('ready');
  });

  it('does not change what /health answers', async () => {
    const res = await gatewayWith(failing).handle({ ...get(), url: '/health' });
    expect(res.status).toBe(200);
    expect(JSON.parse(String(res.body)).status).toBe('ok');
  });

  it('off loopback gives the one-word answer to anyone and the checks only with the token', async () => {
    const gateway = gatewayWith(failing, lan);
    const anonymous = await gateway.handle(get());
    expect(anonymous.status).toBe(503);
    expect(JSON.parse(String(anonymous.body))).toEqual({
      status: 'not_ready',
    });
    expect(String(anonymous.body)).not.toContain('store:budget');

    const wrong = await gateway.handle(get({ 'x-aipp-token': 'nope' }));
    expect(String(wrong.body)).not.toContain('store:budget');

    const known = await gateway.handle(get({ 'x-aipp-token': TOKEN }));
    expect(known.status).toBe(503);
    expect(JSON.parse(String(known.body))).toEqual(failing);
  });

  it('is not exempt from the Host check, unlike /health', () => {
    // On loopback every caller sees the checks, so a page that reaches the
    // gateway under another name (DNS rebinding) must be refused first.
    const request = {
      method: 'GET',
      host: 'evil.example',
      origin: undefined,
      contentType: undefined,
    };
    expect(
      guardRequest({ ...request, path: '/readyz' }, defaultConfig())?.status,
    ).toBe(403);
    expect(
      guardRequest({ ...request, path: '/health' }, defaultConfig()),
    ).toBeUndefined();
  });
});

describe('/readyz on a composed runtime', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aipp-readyz-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  async function readiness(config: Config): Promise<{
    status: number;
    report: ReadinessReport;
  }> {
    const runtime = createGatewayRuntime(config, { home, startProxy: false });
    try {
      const res = await runtime.gateway.handle(get());
      return {
        status: res.status,
        report: JSON.parse(String(res.body)) as ReadinessReport,
      };
    } finally {
      await runtime.stop();
    }
  }

  it('checks the stores that are always on', async () => {
    const { status, report } = await readiness(defaultConfig());
    expect(status).toBe(200);
    const names = report.checks.map((c) => c.name);
    expect(names).toContain('store:sessions');
    expect(names).toContain('store:traces');
    expect(names).not.toContain('store:cache');
    expect(names).not.toContain('proxy');
    for (const check of report.checks.filter((c) =>
      c.name.startsWith('store:'),
    )) {
      expect(check.status, check.name).toBe('pass');
    }
  });

  it('adds a check for each subsystem that is switched on', async () => {
    const config = defaultConfig();
    config.cache.enabled = true;
    config.mesh.enabled = true;
    config.budget.enabled = true;
    const { report } = await readiness(config);
    const names = report.checks.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['store:cache', 'store:mesh', 'store:budget']),
    );
  });

  it('passes the proxy check once the proxy listens, and warns by the configured days', async () => {
    const listenWith = async (warnDays: number) => {
      const config = defaultConfig();
      config.server.port = 0;
      config.proxy.enabled = true;
      config.proxy.port = 0;
      config.server.readiness.certificateWarnDays = warnDays;
      const runtime = createGatewayRuntime(config, {
        home,
        warn: () => undefined,
      });
      await runtime.listen();
      try {
        const res = await runtime.gateway.handle(get());
        const report = JSON.parse(String(res.body)) as ReadinessReport;
        return {
          status: res.status,
          proxy: report.checks.find((c) => c.name === 'proxy'),
        };
      } finally {
        await runtime.stop();
      }
    };
    const fresh = await listenWith(14);
    expect(fresh.status).toBe(200);
    expect(fresh.proxy?.status).toBe('pass');
    expect(fresh.proxy?.detail).toMatch(/certificate valid for \d+ more days/);
    // The authority is made for ten years; a warning time longer than
    // that must warn.
    const early = await listenWith(3650);
    expect(early.status).toBe(200);
    expect(early.proxy?.status).toBe('warn');
  });

  it('is not ready when the proxy is enabled and not listening', async () => {
    const config = defaultConfig();
    config.proxy.enabled = true;
    // The runtime is composed but never listens, so the proxy is not up.
    const runtime = createGatewayRuntime(config, { home });
    try {
      const res = await runtime.gateway.handle(get());
      expect(res.status).toBe(503);
      const report = JSON.parse(String(res.body)) as ReadinessReport;
      expect(report.checks.find((c) => c.name === 'proxy')).toMatchObject({
        status: 'fail',
        detail: 'enabled but not listening',
      });
    } finally {
      await runtime.stop();
    }
  });
});
