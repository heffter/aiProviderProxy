/**
 * Codex ChatGPT-login pass-through (Task 47, D-020): raw bytes both ways,
 * the client's credential unchanged and only to the fixed ChatGPT target,
 * aipp's own headers stripped, plan windows read from the response.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { SubscriptionWindowTracker } from '../../src/ops/subscription/windows.js';
import {
  codexAccount,
  codexTarget,
  forwardHeaders,
  isCodexPath,
  parseCodexHeaders,
  windowLabel,
} from '../../src/gateway/codex-passthrough.js';

describe('codex pass-through helpers', () => {
  it('recognizes Codex paths only', () => {
    expect(isCodexPath('/backend-api/codex/responses')).toBe(true);
    expect(isCodexPath('/backend-api/codex/models?client_version=1')).toBe(
      true,
    );
    expect(isCodexPath('/backend-api/wham/usage')).toBe(false);
    expect(isCodexPath('/v1/responses')).toBe(false);
  });

  it('keeps every target on chatgpt.com under /backend-api/codex', () => {
    expect(codexTarget('/backend-api/codex/responses')?.href).toBe(
      'https://chatgpt.com/backend-api/codex/responses',
    );
    for (const bad of [
      '/backend-api/codex/../../admin',
      '/backend-api/codex/../codexevil',
      '/backend-api/codex/%2e%2e/%2e%2e/x',
      '/backend-api/codex/..%2fadmin',
      '//evil.example/backend-api/codex/x',
      'https://evil.example/backend-api/codex/x',
      '/backend-api/codex\\..\\x',
    ]) {
      expect(codexTarget(bad), bad).toBeUndefined();
    }
  });

  it('drops hop-by-hop and aipp headers, keeps the credential', () => {
    const h: IncomingHttpHeaders = {
      host: '127.0.0.1:4100',
      connection: 'keep-alive',
      'content-length': '99',
      'transfer-encoding': 'chunked',
      authorization: 'Bearer chatgpt-token',
      'chatgpt-account-id': 'acct',
      'content-encoding': 'zstd',
      'x-aipp-token': 'gw',
      'x-aipp-project': 'p',
      // Task 122: the local key is for the gateway alone.
      'x-aipp-key': 'local-key',
    };
    expect(forwardHeaders(h, 12)).toEqual({
      authorization: 'Bearer chatgpt-token',
      'chatgpt-account-id': 'acct',
      'content-encoding': 'zstd',
      'content-length': '12',
    });
  });

  it('labels windows by their length', () => {
    expect(windowLabel(300)).toBe('5h');
    expect(windowLabel(10080)).toBe('7d');
    expect(windowLabel(45)).toBe('45m');
  });

  it('parses the plan window headers Codex 0.174 receives', () => {
    // Values as captured live on 2026-12-12.
    const snap = parseCodexHeaders(
      {
        'x-codex-active-limit': 'premium',
        'x-codex-primary-used-percent': '3',
        'x-codex-primary-window-minutes': '300',
        'x-codex-primary-reset-at': '1797084151',
        'x-codex-secondary-used-percent': '0',
        'x-codex-secondary-window-minutes': '10080',
        'x-codex-secondary-reset-at': '1797670951',
      },
      'fp',
      5,
    );
    expect(snap).toEqual({
      account: 'fp',
      provider: 'openai',
      observedAt: 5,
      representativeClaim: 'premium',
      windows: [
        {
          window: '5h',
          name: 'primary',
          utilization: 0.03,
          resetsAt: 1797084151000,
        },
        {
          window: '7d',
          name: 'secondary',
          utilization: 0,
          resetsAt: 1797670951000,
        },
      ],
    });
    expect(parseCodexHeaders({}, 'fp', 5)).toBeUndefined();
    expect(
      parseCodexHeaders(
        {
          'x-codex-primary-used-percent': '100',
          'x-codex-primary-window-minutes': '300',
          'x-codex-rate-limit-reached-type': 'primary',
        },
        'fp',
        5,
      )?.windows[0].status,
    ).toBe('rejected');
  });
});

describe('codex pass-through through the listener', () => {
  const servers: Server[] = [];
  const gateways: Array<{ close(): void }> = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    for (const g of gateways.splice(0)) g.close();
  });

  const requestBody = gzipSync(Buffer.from('{"model":"gpt-6.2-sol"}'));
  const responseBody = gzipSync(Buffer.from('data: {"type":"done"}\n\n'));

  async function setup(tweak: (c: Config) => void = () => undefined) {
    const seen: Array<{
      path: string;
      headers: IncomingHttpHeaders;
      body: Buffer;
    }> = [];
    // Stands in for chatgpt.com.
    const stub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          path: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks),
        });
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'content-encoding': 'gzip',
          'x-codex-primary-used-percent': '12',
          'x-codex-primary-window-minutes': '300',
          'x-codex-secondary-used-percent': '40',
          'x-codex-secondary-window-minutes': '10080',
        });
        res.end(responseBody);
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
    servers.push(stub);
    const stubPort = (stub.address() as AddressInfo).port;
    const config = defaultConfig();
    config.server = { ...config.server, port: 0 };
    tweak(config);
    const tracker = new SubscriptionWindowTracker({ thresholds: [] });
    const gateway = createGateway({
      config,
      registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
      transport: async () => {
        throw new Error('the pass-through never uses the transport');
      },
      subscriptionWindows: tracker,
      // Same call shape as https.request; aimed at the stub.
      codexRequest: ((url: URL, opts: object, cb: never) => {
        expect(url.origin).toBe('https://chatgpt.com');
        return httpRequest(
          `http://127.0.0.1:${stubPort}${url.pathname}${url.search}`,
          opts,
          cb,
        );
      }) as never,
    });
    gateways.push(gateway);
    const { host, port } = await gateway.listen();
    const post = (path: string, extra: Record<string, string> = {}) =>
      new Promise<{
        status: number;
        headers: IncomingHttpHeaders;
        body: Buffer;
      }>((resolve, reject) => {
        const req = httpRequest(
          {
            host,
            port,
            path,
            method: 'POST',
            headers: {
              authorization: 'Bearer chatgpt-oauth-token',
              'chatgpt-account-id': 'acct-123',
              'content-encoding': 'gzip',
              'content-type': 'application/json',
              'x-aipp-project': 'secret-project',
              ...extra,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
        req.on('error', reject);
        req.end(requestBody);
      });
    return { post, seen, tracker };
  }

  it('forwards bytes and credential unchanged and reads the windows', async () => {
    const { post, seen, tracker } = await setup();
    const res = await post('/backend-api/codex/responses');
    expect(res.status).toBe(200);
    // Compressed bytes both ways, untouched.
    expect(seen[0].body.equals(requestBody)).toBe(true);
    expect(res.body.equals(responseBody)).toBe(true);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(seen[0].path).toBe('/backend-api/codex/responses');
    expect(seen[0].headers.authorization).toBe('Bearer chatgpt-oauth-token');
    expect(seen[0].headers['chatgpt-account-id']).toBe('acct-123');
    expect(seen[0].headers['x-aipp-project']).toBeUndefined();
    const [snap] = tracker.snapshots();
    expect(snap.account).toBe(codexAccount('acct-123'));
    expect(JSON.stringify(snap)).not.toContain('acct-123');
    expect(snap.windows.map((w) => [w.window, w.utilization])).toEqual([
      ['5h', 0.12],
      ['7d', 0.4],
    ]);
  });

  it('refuses a path that would leave /backend-api/codex', async () => {
    const { post, seen } = await setup();
    const res = await post('/backend-api/codex/..%2f..%2fadmin');
    expect(res.status).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it('refuses everything when the owner turned it off', async () => {
    const { post, seen } = await setup((c) => {
      c.providers.openai = {
        ...(c.providers.openai ?? {}),
        enabled: true,
        allowPrivateNetwork: false,
        subscriptionPassthrough: false,
      };
    });
    const res = await post('/backend-api/codex/responses');
    expect(res.status).toBe(403);
    expect(res.body.toString()).toContain('subscriptionPassthrough');
    expect(seen).toHaveLength(0);
  });

  it('never forwards the gateway token, however the client sent it (Task 94)', async () => {
    const { post, seen } = await setup((c) => {
      c.server = { ...c.server, host: '0.0.0.0' };
      c.server.accessToken = 'gw-token-for-test';
    });
    const res = await post('/backend-api/codex/responses', {
      'x-api-key': 'gw-token-for-test',
    });
    expect(res.status).toBe(200);
    expect(seen[0].headers['x-api-key']).toBeUndefined();
    expect(JSON.stringify(seen[0].headers)).not.toContain('gw-token-for-test');
    // The client's own ChatGPT credential still goes through.
    expect(seen[0].headers.authorization).toBe('Bearer chatgpt-oauth-token');
  });

  it('needs the gateway token off loopback', async () => {
    const { post, seen } = await setup((c) => {
      c.server = { ...c.server, host: '0.0.0.0' };
      c.server.accessToken = 'gw-token-for-test';
    });
    const res = await post('/backend-api/codex/responses');
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(0);
  });
});
