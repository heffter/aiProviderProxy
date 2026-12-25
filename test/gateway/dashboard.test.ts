/**
 * Dashboard endpoint integration (epic AIPP-11, subtask 11.1).
 *
 * The dashboard page and its read-only API are served on the gateway listener
 * behind the management-auth rule; run content is gated by content logging and
 * the exporter panel reflects outbox health.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  createGateway,
  failResponse,
  type GatewayDeps,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Config } from '../../src/config/index.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import type { HistoryEntry } from '../../src/ops/trackers/history-sink.js';

function get(
  url: string,
  headers: Record<string, string> = {},
): GatewayRequest {
  return { method: 'GET', url, headers, body: '' };
}

function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    schemaVersion: 2,
    id: 'r1',
    timestamp: '2026-07-26T12:00:00.000Z',
    provider: 'anthropic',
    requestedModel: 'claude-sonnet-4-5',
    routedModel: 'claude-sonnet-4-5',
    nativeModel: 'claude-sonnet-4-5',
    outcome: 'success',
    success: true,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    latencyMs: 100,
    costEstimateUsd: 0.01,
    content: { request: { secret: 'prompt' } },
    ...over,
  };
}

describe('dashboard endpoints', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-dashgw-'));
    writeFileSync(
      join(dir, 'history.jsonl'),
      JSON.stringify(entry({ id: 'x' })) + '\n',
      'utf8',
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function harness(config: Config) {
    const deps: GatewayDeps = {
      config,
      registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
      outbox: new TokemetryOutbox({ database: new Database(':memory:') }),
      dataDir: dir,
    };
    return createGateway(deps);
  }

  it('serves the dashboard page on loopback', async () => {
    const res = await harness(defaultConfig()).handle(get('/'));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('aiproviderproxy');
  });

  it('serves the summary and exporter panel', async () => {
    const gateway = harness(defaultConfig());
    const summary = await gateway.handle(get('/api/summary'));
    expect(JSON.parse(summary.body).totalRequests).toBe(1);
    const exporter = await gateway.handle(get('/api/exporter'));
    expect(JSON.parse(exporter.body)).toMatchObject({
      pending: 0,
      dead: 0,
      healthy: true,
    });
  });

  it('gives run content off loopback to the access token, while logging is on', async () => {
    const contentWith = async (enabled: boolean) => {
      const config = defaultConfig();
      config.contentLog.enabled = enabled;
      config.server.host = '0.0.0.0';
      config.server.accessToken = 'secret';
      const res = await harness(config).handle(
        get('/api/runs/x', { 'x-aipp-token': 'secret' }),
      );
      return (JSON.parse(res.body) as { content?: unknown }).content;
    };
    expect(await contentWith(true)).toBeDefined();
    expect(await contentWith(false)).toBeUndefined();
  });

  it('fetches a single run by id and 404s a missing one', async () => {
    const gateway = harness(defaultConfig());
    expect((await gateway.handle(get('/api/runs/x'))).status).toBe(200);
    expect((await gateway.handle(get('/api/runs/nope'))).status).toBe(404);
  });

  it('requires a token on a non-loopback deployment', async () => {
    const config = defaultConfig();
    config.server.host = '0.0.0.0';
    config.server.accessToken = 'secret';
    const gateway = harness(config);
    expect((await gateway.handle(get('/'))).status).toBe(403);
    expect((await gateway.handle(get('/api/summary'))).status).toBe(403);
    expect(
      (await gateway.handle(get('/api/summary', { 'x-aipp-token': 'secret' })))
        .status,
    ).toBe(200);
  });
  it('answers a failing dashboard read with a complete 500 over HTTP (Task 84)', async () => {
    const config = defaultConfig();
    config.server.port = 0;
    // A budget tracker that throws: the /api/budget handler fails inside
    // handle(), the path that used to leave the connection open.
    const gateway = createGateway({
      config,
      registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
      dataDir: dir,
      budget: {
        getStatus: () => {
          throw new Error('ledger unreadable');
        },
      } as unknown as GatewayDeps['budget'],
    });
    const warn = process.stderr.write;
    const logged: string[] = [];
    process.stderr.write = ((m: string) => {
      logged.push(String(m));
      return true;
    }) as typeof process.stderr.write;
    try {
      const { host, port } = await gateway.listen();
      const res = await fetch(`http://${host}:${port}/api/budget?key=s3cr3t`, {
        signal: AbortSignal.timeout(5000),
      });
      expect(res.status).toBe(500);
      expect((await res.json()) as unknown).toMatchObject({
        type: 'error',
        error: { type: 'api_error' },
      });
      // The healthy routes still answer on the same listener.
      const health = await fetch(`http://${host}:${port}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      expect(health.status).toBe(200);
    } finally {
      process.stderr.write = warn;
      gateway.close();
    }
    const line = logged.find((m) =>
      m.includes('GET /api/budget failed: ledger unreadable'),
    );
    expect(line).toBeDefined();
    expect(line).not.toContain('s3cr3t');
  });
});

describe('failResponse (Task 84)', () => {
  function fakeResponse(state: {
    headersSent: boolean;
    writableEnded: boolean;
  }) {
    const calls: string[] = [];
    const res = {
      ...state,
      destroy: () => calls.push('destroy'),
      writeHead: (status: number) => calls.push(`writeHead ${status}`),
      end: () => calls.push('end'),
    };
    return { res: res as unknown as ServerResponse, calls };
  }
  const quiet = (): void => undefined;

  it('sends a 500 when nothing was written yet', () => {
    const { res, calls } = fakeResponse({
      headersSent: false,
      writableEnded: false,
    });
    failResponse(res, 'GET /x', new Error('boom'), quiet);
    expect(calls).toEqual(['writeHead 500', 'end']);
  });

  it('destroys the socket once the headers are out', () => {
    const { res, calls } = fakeResponse({
      headersSent: true,
      writableEnded: false,
    });
    failResponse(res, 'GET /x', new Error('boom'), quiet);
    expect(calls).toEqual(['destroy']);
  });

  it('leaves a finished response alone but still logs', () => {
    const { res, calls } = fakeResponse({
      headersSent: true,
      writableEnded: true,
    });
    const logged: string[] = [];
    failResponse(res, 'GET /x', 'late', (m) => logged.push(m));
    expect(calls).toEqual([]);
    expect(logged).toEqual(['GET /x failed: late']);
  });
});
