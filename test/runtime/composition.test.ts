/**
 * Runtime composition-root tests (Task 15).
 *
 * Assert that createGatewayRuntime composes the sink registry, subsystem sinks,
 * and Tokemetry export loop strictly per config flags, that credential
 * resolution and endpoint construction are correct, and that shutdown drains
 * sinks, flushes the outbox, and closes every DB cleanly.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { connect as netConnect } from 'node:net';
import { initProxyState, loadProxyState } from '../../src/proxy/state.js';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultConfig, type Config } from '../../src/config/index.js';
import {
  createGatewayRuntime,
  resolveCredential,
} from '../../src/runtime/index.js';
import { egressPolicyForConfig } from '../../src/runtime/composition.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import { AlertManager } from '../../src/ops/alerts/manager.js';

/** A minimal, valid canonical event the mapper can serialize. */
function canonical(id: string): CanonicalUsageEvent {
  return {
    schemaVersion: 1,
    eventId: id,
    logicalRequestId: 'l',
    attemptId: 'a',
    eventKind: 'attempt',
    finality: 'final',
    sequence: 0,
    timestampStarted: '2026-01-01T00:00:00.000Z',
    provider: 'anthropic',
    nativeModel: 'claude-sonnet-4-20250514',
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteShortTokens: 0,
    cacheWriteLongTokens: 0,
  } as CanonicalUsageEvent;
}

/** A transport that records every request and returns a fixed 200 response. */
function recordingTransport(): {
  transport: Transport;
  requests: TransportRequest[];
} {
  const requests: TransportRequest[] = [];
  const transport: Transport = async (request) => {
    requests.push(request);
    return { status: 200, headers: {}, body: JSON.stringify({ accepted: 1 }) };
  };
  return { transport, requests };
}

/** All subsystem enabled, pointed at a temp home. */
function fullConfig(home: string): Config {
  const config = defaultConfig();
  config.server.port = 0; // ephemeral bind for listen tests
  // The proxy too: its default port is the live service's (Task 96).
  config.proxy.port = 0;
  config.budget.enabled = true;
  config.alerts.enabled = true;
  config.anomaly.enabled = true;
  config.mesh.enabled = true;
  config.cache.enabled = true;
  config.integrations.tokemetry.enabled = true;
  config.integrations.tokemetry.baseUrl = 'http://ingest.test';
  config.integrations.tokemetry.credential = {
    type: 'env',
    name: 'AIPP_TEST_TOKEMETRY_TOKEN',
  };
  config.integrations.tokemetry.queuePath = join(home, 'outbox.db');
  return config;
}

describe('createGatewayRuntime composition', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aipp-runtime-'));
  });

  afterEach(() => {
    delete process.env.AIPP_TEST_TOKEMETRY_TOKEN;
    rmSync(home, { recursive: true, force: true });
  });

  it('registers only base observability trackers when subsystems are off', async () => {
    const config = defaultConfig();
    const runtime = createGatewayRuntime(config, { home });
    try {
      for (const name of [
        'history',
        'agents',
        'sessions',
        'traces',
        'routing-log',
      ]) {
        expect(runtime.sinks.getStats(name), name).toBeDefined();
      }
      for (const name of ['budget', 'anomaly-alerts', 'mesh']) {
        expect(runtime.sinks.getStats(name), name).toBeUndefined();
      }
      expect(runtime.outbox).toBeUndefined();
    } finally {
      await runtime.stop();
    }
  });

  it('registers subsystem sinks and the outbox when their flags are on', async () => {
    process.env.AIPP_TEST_TOKEMETRY_TOKEN = 'secret-token';
    const runtime = createGatewayRuntime(fullConfig(home), {
      home,
      transport: recordingTransport().transport,
      flushIntervalMs: 60_000,
    });
    try {
      for (const name of ['budget', 'anomaly-alerts', 'mesh']) {
        expect(runtime.sinks.getStats(name), name).toBeDefined();
      }
      expect(runtime.outbox).toBeDefined();
    } finally {
      await runtime.stop();
    }
  });

  it('routes budget threshold alerts to the alert store with anomaly detection off (Task 51)', async () => {
    const config = defaultConfig();
    config.budget.enabled = true;
    config.alerts.enabled = true;
    const runtime = createGatewayRuntime(config, { home });
    try {
      expect(runtime.sinks.getStats('anomaly-alerts')).toBeUndefined();
      // 45 of the default $50 daily budget: 90%, past the 50 and 80 marks.
      runtime.sinks.emitLogicalRequestFinal({
        provider: 'anthropic',
        nativeModel: 'claude-sonnet-4-6',
        inputTokens: 1,
        outputTokens: 1,
        costEstimateUsd: 45,
      } as unknown as CanonicalUsageEvent);
      await runtime.sinks.drain();
    } finally {
      await runtime.stop();
    }
    const store = new AlertManager(config.alerts, { dir: home });
    try {
      const fired = store
        .getRecent()
        .filter((a) => a.type === 'threshold')
        .map((a) => a.data.threshold)
        .sort();
      expect(fired).toEqual([50, 80]);
    } finally {
      store.close();
    }
  });

  it('exports queued events to the v2 ingest endpoint with bearer auth on shutdown', async () => {
    process.env.AIPP_TEST_TOKEMETRY_TOKEN = 'secret-token';
    const { transport, requests } = recordingTransport();
    const runtime = createGatewayRuntime(fullConfig(home), {
      home,
      transport,
      flushIntervalMs: 60_000, // pump idle; only the shutdown flush exports
    });
    runtime.outbox!.enqueue(canonical('e1'), 0);
    runtime.outbox!.enqueue(canonical('e2'), 0);

    await runtime.stop();

    const posts = requests.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.url).toBe('http://ingest.test/api/v2/ingest/events');
    expect(post.headers['authorization']).toBe('Bearer secret-token');
    const body = JSON.parse(post.body ?? '{}') as { events?: unknown[] };
    expect(body.events).toHaveLength(2);
  });

  it('reports a damaged model catalogue file and starts on the shipped one (Task 109)', async () => {
    writeFileSync(join(home, 'model-catalogue.json'), '{"schemaVersion":1');
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(fullConfig(home), {
      home,
      transport: recordingTransport().transport,
      warn: (m) => warnings.push(m),
    });
    await runtime.stop();
    expect(warnings).toContain(
      'models: the refreshed model catalogue is not JSON and was ignored',
    );
  });

  it('says at startup why the policy file and the tool policy do not apply (Task 112)', async () => {
    writeFileSync(join(home, 'policy.yaml'), 'version: 7\n');
    const config = fullConfig(home);
    config.routing.policy.enforce = true;
    config.tools.enabled = true;
    config.tools.activePacks = ['nope'];
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      transport: recordingTransport().transport,
      warn: (m) => warnings.push(m),
    });
    await runtime.stop();
    expect(
      warnings.some(
        (w) =>
          w.startsWith('routing policy not applied: ') &&
          w.endsWith('has version 7; this aipp reads version 1'),
      ),
      warnings.join(' | '),
    ).toBe(true);
    expect(warnings).toContain('tools: there is no tool pack "nope"');
  });

  it('warns when the policy is to be enforced and there is no file (Task 112)', async () => {
    const config = fullConfig(home);
    config.routing.policy.enforce = true;
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      transport: recordingTransport().transport,
      warn: (m) => warnings.push(m),
    });
    await runtime.stop();
    expect(
      warnings.some((w) => w.includes('does not exist; no policy is applied')),
    ).toBe(true);
    // With enforcement off nothing is read and nothing is said.
    const quiet: string[] = [];
    const off = createGatewayRuntime(fullConfig(home), {
      home,
      transport: recordingTransport().transport,
      warn: (m) => quiet.push(m),
    });
    await off.stop();
    expect(quiet.some((w) => w.includes('routing policy'))).toBe(false);
  });

  it('queues durably but does not export when enabled with no credential', async () => {
    // No AIPP_TEST_TOKEMETRY_TOKEN set -> credential unresolvable.
    const { transport, requests } = recordingTransport();
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(fullConfig(home), {
      home,
      transport,
      warn: (m) => warnings.push(m),
    });
    runtime.outbox!.enqueue(canonical('e1'), 0);
    await runtime.stop();

    expect(requests).toHaveLength(0);
    expect(warnings.some((w) => w.includes('tokemetry'))).toBe(true);
  });

  it('binds a listener and shuts down cleanly and idempotently', async () => {
    process.env.AIPP_TEST_TOKEMETRY_TOKEN = 'secret-token';
    const runtime = createGatewayRuntime(fullConfig(home), {
      home,
      transport: recordingTransport().transport,
      flushIntervalMs: 60_000,
    });
    const { port } = await runtime.listen();
    expect(port).toBeGreaterThan(0);

    await runtime.stop();
    await expect(runtime.stop()).resolves.toBeUndefined(); // idempotent
  });

  it('prunes history.jsonl to contentLog.maxBytes when it starts serving (Task 85)', async () => {
    const config = defaultConfig();
    config.server.port = 0;
    config.proxy.port = 0;
    config.contentLog.maxBytes = 700;
    const path = join(home, 'history.jsonl');
    const now = Date.now();
    const lines = ['a', 'b'].map((id, i) =>
      JSON.stringify({
        id,
        timestamp: new Date(now - (2 - i) * 1000).toISOString(),
        content: { request: 'y'.repeat(400) },
      }),
    );
    writeFileSync(path, lines.join('\n') + '\n', 'utf8');
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      warn: (m) => warnings.push(m),
    });
    // Composing alone never touches the log.
    expect(readFileSync(path, 'utf8')).toBe(lines.join('\n') + '\n');
    await runtime.listen();
    // stop() waits for a running prune before the sinks drain.
    await runtime.stop();
    const kept = readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(kept.map((e) => e.id)).toEqual(['a', 'b']);
    expect(kept[0]).toMatchObject({ contentDropped: true });
    expect(kept[1]?.content).toBeDefined();
    expect(warnings.some((w) => w.includes('contentLog.maxBytes'))).toBe(true);
  });
});

describe('resolveCredential', () => {
  afterEach(() => {
    delete process.env.AIPP_TEST_CRED;
  });

  it('resolves an env credential', () => {
    process.env.AIPP_TEST_CRED = 'env-secret';
    expect(resolveCredential({ type: 'env', name: 'AIPP_TEST_CRED' })).toBe(
      'env-secret',
    );
  });

  it('resolves a file credential and trims whitespace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-cred-'));
    const path = join(dir, 'token');
    writeFileSync(path, '  file-secret\n');
    try {
      expect(resolveCredential({ type: 'file', path })).toBe('file-secret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns undefined for an absent ref or empty env var', () => {
    expect(resolveCredential(undefined)).toBeUndefined();
    expect(
      resolveCredential({ type: 'env', name: 'AIPP_TEST_CRED' }),
    ).toBeUndefined();
  });
});

describe('egressPolicyForConfig (Task 30)', () => {
  const registry = buildProviderRegistry();

  it('allows the built-in Ollama loopback default and nothing public', () => {
    const policy = egressPolicyForConfig(defaultConfig(), registry);
    expect([...policy.allowedOrigins]).toEqual(['127.0.0.1:11434']);
  });

  it('adds opted-in private endpoints only', () => {
    const config = defaultConfig();
    config.integrations.tokemetry.baseUrl = 'http://127.0.0.1:8787';
    config.alerts.webhookUrl = 'http://10.0.0.5:9000/hook';
    expect(
      egressPolicyForConfig(config, registry).allowedOrigins.has(
        '127.0.0.1:8787',
      ),
    ).toBe(false);
    config.integrations.tokemetry.allowPrivateNetwork = true;
    config.alerts.webhookAllowPrivateNetwork = true;
    const policy = egressPolicyForConfig(config, registry);
    expect(policy.allowedOrigins.has('127.0.0.1:8787')).toBe(true);
    expect(policy.allowedOrigins.has('10.0.0.5:9000')).toBe(true);
  });

  it('adds a provider base URL only with allowPrivateNetwork', () => {
    const config = defaultConfig();
    (config.providers as Record<string, unknown>).ollama = {
      baseUrl: 'http://192.168.1.20:11434',
      allowPrivateNetwork: false,
    };
    expect(
      egressPolicyForConfig(config, registry).allowedOrigins.has(
        '192.168.1.20:11434',
      ),
    ).toBe(false);
    (config.providers as Record<string, unknown>).ollama = {
      baseUrl: 'http://192.168.1.20:11434',
      allowPrivateNetwork: true,
    };
    expect(
      egressPolicyForConfig(config, registry).allowedOrigins.has(
        '192.168.1.20:11434',
      ),
    ).toBe(true);
  });
});

describe('providers config reaches the runtime registry (Task 24)', () => {
  it('sends to the configured base URL with the configured credential', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-providers-'));
    process.env.AIPP_TEST_OPENAI_KEY = 'sk-from-config-ref';
    const config = defaultConfig();
    (config.providers as Record<string, unknown>).openai = {
      enabled: true,
      allowPrivateNetwork: false,
      baseUrl: 'https://llm-proxy.example.com/v1',
      credential: { type: 'env', name: 'AIPP_TEST_OPENAI_KEY' },
    };
    const { transport, requests } = recordingTransport();
    const runtime = createGatewayRuntime(config, { home, transport });
    try {
      await runtime.gateway.handle({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      const upstream = requests.find((r) => r.url.includes('llm-proxy'));
      expect(upstream?.url).toBe(
        'https://llm-proxy.example.com/v1/chat/completions',
      );
      expect(upstream?.headers.authorization).toBe('Bearer sk-from-config-ref');
    } finally {
      await runtime.stop();
      delete process.env.AIPP_TEST_OPENAI_KEY;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('provider limits reach the runtime (Task 77)', () => {
  it('registers the limits sink and refuses a model outside the list', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-limits-'));
    process.env.AIPP_TEST_OPENAI_KEY = 'sk-from-config-ref';
    const config = defaultConfig();
    (config.providers as Record<string, unknown>).openai = {
      enabled: true,
      allowPrivateNetwork: false,
      credential: { type: 'env', name: 'AIPP_TEST_OPENAI_KEY' },
      limits: { period: '1mo', alertThresholds: [80], models: ['gpt-5*'] },
    };
    const { transport, requests } = recordingTransport();
    const runtime = createGatewayRuntime(config, { home, transport });
    try {
      expect(runtime.sinks.getStats('provider-limits')).toBeDefined();
      const res = await runtime.gateway.handle({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(res.status).toBe(403);
      expect(res.body).toContain('limits:model:openai');
      expect(requests.some((r) => r.url.includes('openai.com'))).toBe(false);
    } finally {
      await runtime.stop();
      delete process.env.AIPP_TEST_OPENAI_KEY;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('registers no limits sink when no provider has limits', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-nolimits-'));
    const runtime = createGatewayRuntime(defaultConfig(), { home });
    try {
      expect(runtime.sinks.getStats('provider-limits')).toBeUndefined();
    } finally {
      await runtime.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('live overflow in the runtime (Task 73)', () => {
  it('registers the overflow spend sink in live mode and books overflow spend to the home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-overflow-'));
    const config = defaultConfig();
    config.routing.dynamic.mode = 'live';
    const runtime = createGatewayRuntime(config, { home });
    try {
      expect(runtime.sinks.getStats('overflow-spend')).toBeDefined();
      runtime.sinks.emitLogicalRequestFinal({
        provider: 'google',
        nativeModel: 'gemini-3.8-flash',
        inputTokens: 1,
        outputTokens: 1,
        costEstimateUsd: 0.75,
        routing: {
          attemptIndex: 0,
          fallbackTrigger: 'overflow',
          credentialClass: 'configured',
        },
      } as unknown as CanonicalUsageEvent);
      await runtime.sinks.drain();
    } finally {
      await runtime.stop();
    }
    const saved = JSON.parse(
      readFileSync(join(home, 'overflow-spend.json'), 'utf8'),
    ) as { months: Record<string, number> };
    expect(Object.values(saved.months)).toEqual([0.75]);
    rmSync(home, { recursive: true, force: true });
  });

  it('prunes the routing, shadow and burn logs to logs.retentionDays when it starts serving (Task 113)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-logs-'));
    const config = defaultConfig();
    config.server.port = 0;
    config.proxy.port = 0;
    config.routing.dynamic.mode = 'shadow';
    config.logs.retentionDays = 30;
    const now = Date.now();
    const DAY = 86_400_000;
    const files = {
      'routing-log.jsonl': (t: number) => ({
        timestamp: new Date(t).toISOString(),
      }),
      'dynamic-shadow.jsonl': (t: number) => ({
        ts: new Date(t).toISOString(),
      }),
      'window-burn.jsonl': (t: number) => ({ ts: t, window: '5h' }),
    };
    for (const [name, make] of Object.entries(files)) {
      writeFileSync(
        join(home, name),
        [
          { ...make(now - 40 * DAY), id: 'old' },
          { ...make(now - 29 * DAY), id: 'inside' },
          { ...make(now - 1000), id: 'new' },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
    }
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      warn: (m) => warnings.push(m),
    });
    try {
      // Composing alone never touches a log.
      expect(readFileSync(join(home, 'routing-log.jsonl'), 'utf8')).toContain(
        '"old"',
      );
      await runtime.listen();
    } finally {
      await runtime.stop();
    }
    for (const name of Object.keys(files)) {
      const ids = readFileSync(join(home, name), 'utf8')
        .trim()
        .split('\n')
        .map((l) => (JSON.parse(l) as { id: string }).id);
      // Nothing inside the retention is removed.
      expect(ids, name).toEqual(['inside', 'new']);
    }
    for (const name of [
      'routing log',
      'dynamic shadow log',
      'window-burn log',
    ]) {
      expect(
        warnings.some(
          (w) =>
            w.startsWith(`${name}: 1 entry past the retention removed`) &&
            w.includes('logs.retentionDays 30'),
        ),
        `${name}: ${warnings.join(' | ')}`,
      ).toBe(true);
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('writes buffered log lines when it stops (Task 113)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-flush-'));
    const config = defaultConfig();
    // Far longer than the test: only the stop can have written the line.
    config.logs.flushIntervalMs = 60_000;
    const runtime = createGatewayRuntime(config, { home });
    runtime.sinks.emitLogicalRequestFinal({
      logicalRequestId: 'lr-flush',
      attemptId: 'a-1',
      timestampCompleted: new Date().toISOString(),
      provider: 'anthropic',
      requestedModel: 'm',
      routedModel: 'm',
      nativeModel: 'm',
      outcome: 'success',
      success: true,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 0,
      latencyMs: 1,
      routing: { attemptIndex: 0 },
    } as unknown as CanonicalUsageEvent);
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(join(home, 'history.jsonl'))).toBe(false);
    await runtime.stop();
    expect(readFileSync(join(home, 'history.jsonl'), 'utf8')).toContain(
      'lr-flush',
    );
    expect(readFileSync(join(home, 'routing-log.jsonl'), 'utf8')).toContain(
      'lr-flush',
    );
    rmSync(home, { recursive: true, force: true });
  });

  it('registers no overflow sink in shadow mode', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-shadow-'));
    const config = defaultConfig();
    config.routing.dynamic.mode = 'shadow';
    const runtime = createGatewayRuntime(config, { home });
    try {
      expect(runtime.sinks.getStats('overflow-spend')).toBeUndefined();
    } finally {
      await runtime.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Tokemetry price snapshot in the runtime (Task 25)', () => {
  it('fetches rate cards with the bearer token and saves the snapshot', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-pricing-'));
    process.env.AIPP_TEST_TOKEMETRY_TOKEN = 'secret-token';
    const requests: TransportRequest[] = [];
    const transport: Transport = async (request) => {
      requests.push(request);
      const body = request.url.includes('/api/v2/pricing')
        ? [
            {
              id: 1,
              provider: 'anthropic',
              native_model: 'claude-sonnet-4-5',
              unit_type: 'input_token',
              effective_from: '2026-01-01',
              effective_to: null,
              currency: 'USD',
              region: null,
              service_tier: null,
              mode: 'realtime',
              context_bracket: null,
              unit_price: '0.000003',
              source: 'litellm',
              priority: 0,
              override: false,
            },
          ]
        : { accepted: 0 };
      return { status: 200, headers: {}, body: JSON.stringify(body) };
    };
    const runtime = createGatewayRuntime(fullConfig(home), {
      home,
      transport,
      flushIntervalMs: 60_000,
      warn: () => undefined,
    });
    const file = join(home, 'pricing-snapshot.json');
    try {
      await vi.waitFor(() => expect(existsSync(file)).toBe(true));
      const get = requests.find((r) => r.url.includes('/api/v2/pricing'));
      expect(get?.method).toBe('GET');
      expect(get?.url).toMatch(
        /^http:\/\/ingest\.test\/api\/v2\/pricing\?active_on=\d{4}-\d{2}-\d{2}$/,
      );
      expect(get?.headers.authorization).toBe('Bearer secret-token');
      const saved = JSON.parse(readFileSync(file, 'utf8')) as {
        models: Record<string, { input?: number }>;
      };
      expect(saved.models['anthropic/claude-sonnet-4-5']?.input).toBe(3e-6);
    } finally {
      await runtime.stop();
      delete process.env.AIPP_TEST_TOKEMETRY_TOKEN;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('window readings reach Tokemetry (Task 67.3)', () => {
  const OAT = 'sk-ant-oat01-subscription-token';
  const reply = (requests: TransportRequest[]): Transport => {
    return async (request) => {
      requests.push(request);
      if (request.url.includes('/api/v2/ingest/limits')) {
        const none: Record<string, string> = {};
        return { status: 200, headers: none, body: '{"accepted":1}' };
      }
      return {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'anthropic-ratelimit-unified-5h-utilization': '0.42',
          'anthropic-ratelimit-unified-5h-reset': '1797021600',
          'anthropic-organization-id': 'org-1',
        },
        body: JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      };
    };
  };
  const send = (runtime: ReturnType<typeof createGatewayRuntime>) =>
    runtime.gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OAT}`,
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 5,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

  it('pushes a subscription window with the limits credential', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-tklimits-'));
    process.env.AIPP_TEST_TK_LIMITS = 'limits-only-token';
    const config = defaultConfig();
    config.integrations.tokemetry.baseUrl = 'http://ingest.test';
    config.integrations.tokemetry.limits = {
      enabled: true,
      credential: { type: 'env', name: 'AIPP_TEST_TK_LIMITS' },
    };
    const requests: TransportRequest[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      transport: reply(requests),
      flushIntervalMs: 60_000,
    });
    try {
      expect((await send(runtime)).status).toBe(200);
    } finally {
      // The final flush on stop sends what is pending.
      await runtime.stop();
      delete process.env.AIPP_TEST_TK_LIMITS;
      rmSync(home, { recursive: true, force: true });
    }
    const push = requests.find((r) => r.url.endsWith('/api/v2/ingest/limits'));
    expect(push?.url).toBe('http://ingest.test/api/v2/ingest/limits');
    expect(push?.headers.authorization).toBe('Bearer limits-only-token');
    const body = JSON.parse(push?.body ?? '{}') as {
      snapshots: Array<Record<string, unknown>>;
    };
    expect(body.snapshots).toHaveLength(1);
    expect(body.snapshots[0]).toMatchObject({
      provider: 'anthropic',
      window_kind: 'five_hour',
      utilization_pct: 42,
      source: { type: 'gateway' },
      provenance: 'official',
    });
    expect(JSON.stringify(body)).not.toContain(OAT);
    expect(JSON.stringify(body)).not.toContain('org-1');
  });

  it('pushes nothing unless enabled', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-runtime-tklimits-off-'));
    const config = defaultConfig();
    config.integrations.tokemetry.baseUrl = 'http://ingest.test';
    const requests: TransportRequest[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      transport: reply(requests),
    });
    try {
      expect((await send(runtime)).status).toBe(200);
    } finally {
      await runtime.stop();
      rmSync(home, { recursive: true, force: true });
    }
    expect(requests.some((r) => r.url.includes('/ingest/limits'))).toBe(false);
  });
});

describe('Claude Code proxy lifecycle (Task 82)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'aipp-runtime-proxy-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  /** Status line a CONNECT without the proxy token gets, or the error. */
  const probe = (port: number) =>
    new Promise<string>((resolve) => {
      const s = netConnect(port, '127.0.0.1', () =>
        s.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n'),
      );
      s.once('data', (d) => {
        resolve(d.toString().split('\r\n')[0]);
        s.destroy();
      });
      s.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    });

  const runWith = async (setup: (c: Config) => void, init: boolean) => {
    if (init) {
      initProxyState(home);
    }
    const config = defaultConfig();
    config.server.port = 0;
    config.proxy.port = 0;
    setup(config);
    const warnings: string[] = [];
    const runtime = createGatewayRuntime(config, {
      home,
      warn: (m) => warnings.push(m),
    });
    await runtime.listen();
    return { runtime, warnings };
  };

  it('starts with the gateway once initialized, and stops with it', async () => {
    const { runtime, warnings } = await runWith(() => undefined, true);
    const line = warnings.find((w) => w.includes('proxy listening')) ?? '';
    const port = Number(/:(\d+)$/.exec(line)?.[1]);
    expect(port).toBeGreaterThan(0);
    expect(await probe(port)).toBe(
      'HTTP/1.1 407 Proxy Authentication Required',
    );
    await runtime.stop();
    expect(await probe(port)).toBe('ECONNREFUSED');
  });

  it('creates its authority and token on first start, so connect needs no restart', async () => {
    const { runtime, warnings } = await runWith(() => undefined, false);
    await runtime.stop();
    expect(warnings.join('\n')).toContain('proxy listening');
    const state = loadProxyState(home);
    expect(state?.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // The next start reuses them: Claude Code's settings stay valid.
    const again = await runWith(() => undefined, false);
    await again.runtime.stop();
    expect(loadProxyState(home)?.token).toBe(state?.token);
  });

  it('stays off when disabled, or bound beyond loopback', async () => {
    const off = await runWith((c) => {
      c.proxy.enabled = false;
    }, true);
    await off.runtime.stop();
    expect(off.warnings.join('\n')).not.toContain('proxy');
    const lan = await runWith((c) => {
      c.proxy.host = '0.0.0.0';
    }, true);
    await lan.runtime.stop();
    expect(lan.warnings.join('\n')).toContain('is not loopback');
    expect(lan.warnings.join('\n')).not.toContain('proxy listening');
  });
});
