/**
 * Browser-attack guard (Task 93): Host, Origin and Content-Type checks at the
 * socket boundary, plus the dashboard's response headers.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { request as httpRequest } from 'node:http';
import {
  guardRequest,
  hostnameOf,
  isJsonContentType,
  type GuardRequest,
} from '../../src/gateway/request-guard.js';
import { createGateway, type Gateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Config } from '../../src/config/index.js';
import { dashboardHtml } from '../../src/ops/dashboard/index.js';

function config(server: Partial<Config['server']> = {}): Config {
  const base = defaultConfig();
  return { ...base, server: { ...base.server, ...server } };
}

function post(over: Partial<GuardRequest> = {}): GuardRequest {
  return {
    method: 'POST',
    path: '/v1/messages',
    host: '127.0.0.1:4100',
    origin: undefined,
    contentType: 'application/json',
    ...over,
  };
}

describe('hostnameOf', () => {
  it('strips the port and IPv6 brackets', () => {
    expect(hostnameOf('127.0.0.1:4100')).toBe('127.0.0.1');
    expect(hostnameOf('LocalHost')).toBe('localhost');
    expect(hostnameOf('[::1]:4100')).toBe('::1');
    expect(hostnameOf('evil.example:4100')).toBe('evil.example');
  });
});

describe('isJsonContentType', () => {
  it('accepts JSON media types with parameters', () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('Application/JSON; charset=utf-8')).toBe(true);
    expect(isJsonContentType('application/vnd.api+json')).toBe(true);
  });
  it('rejects the types a cross-site form or no-cors fetch can send', () => {
    expect(isJsonContentType(undefined)).toBe(false);
    expect(isJsonContentType('text/plain;charset=UTF-8')).toBe(false);
    expect(isJsonContentType('application/x-www-form-urlencoded')).toBe(false);
    expect(isJsonContentType('multipart/form-data; boundary=x')).toBe(false);
  });
});

describe('guardRequest', () => {
  it('lets an ordinary local client through', () => {
    expect(guardRequest(post(), config())).toBeUndefined();
    expect(
      guardRequest(post({ host: 'localhost:4100' }), config()),
    ).toBeUndefined();
    expect(
      guardRequest(post({ host: '[::1]:4100' }), config()),
    ).toBeUndefined();
  });

  it('refuses a rebinding Host on a loopback bind', () => {
    const refusal = guardRequest(
      {
        ...post(),
        method: 'GET',
        path: '/api/runs',
        host: 'evil.example:4100',
      },
      config(),
    );
    expect(refusal?.status).toBe(403);
    expect(refusal?.message).toContain('evil.example');
  });

  it('refuses a Host that only starts like an address (Task 142)', () => {
    for (const host of ['[::1].evil', '127.0.0.1:4100@evil', '[::1]:x']) {
      expect(guardRequest(post({ host }), config())?.status, host).toBe(403);
    }
  });

  it("refuses another site's image or script, but not a followed link (Task 142)", () => {
    const get = (fetchSite: string, fetchMode: string) =>
      guardRequest(
        { ...post(), method: 'GET', path: '/', fetchSite, fetchMode },
        config(),
      )?.status;
    expect(get('cross-site', 'no-cors')).toBe(403);
    expect(get('same-site', 'no-cors')).toBe(403);
    expect(get('cross-site', 'navigate')).toBeUndefined();
    expect(get('same-origin', 'cors')).toBeUndefined();
    expect(get('none', 'navigate')).toBeUndefined();
  });

  it('refuses a missing Host on a loopback bind', () => {
    expect(guardRequest(post({ host: undefined }), config())?.status).toBe(403);
  });

  it('accepts a configured extra host name', () => {
    expect(
      guardRequest(
        post({ host: 'aipp.internal:4100' }),
        config({ allowedHosts: ['AIPP.internal'] }),
      ),
    ).toBeUndefined();
  });

  it('does not check Host off loopback, where the token gates everything', () => {
    expect(
      guardRequest(
        post({ host: '192.168.1.20:4100' }),
        config({ host: '0.0.0.0' }),
      ),
    ).toBeUndefined();
  });

  it('refuses a cross-site Origin, including the opaque null origin', () => {
    for (const origin of ['https://evil.example', 'null']) {
      const refusal = guardRequest(post({ origin }), config());
      expect(refusal?.status).toBe(403);
      expect(refusal?.message).toContain('Origin');
    }
  });

  it("accepts the gateway's own origin and an allowlisted one", () => {
    expect(
      guardRequest(post({ origin: 'http://127.0.0.1:4100' }), config()),
    ).toBeUndefined();
    expect(
      guardRequest(
        post({ origin: 'https://tool.example' }),
        config({ allowedOrigins: ['https://tool.example'] }),
      ),
    ).toBeUndefined();
  });

  it('refuses a POST without a JSON content type', () => {
    expect(
      guardRequest(post({ contentType: 'text/plain' }), config())?.status,
    ).toBe(415);
    expect(
      guardRequest(post({ contentType: undefined }), config())?.status,
    ).toBe(415);
  });

  it('skips the content-type rule when configured off, and on GET', () => {
    expect(
      guardRequest(
        post({ contentType: 'text/plain' }),
        config({ requireJsonContentType: false }),
      ),
    ).toBeUndefined();
    expect(
      guardRequest(
        {
          ...post(),
          method: 'GET',
          path: '/v1/models',
          contentType: undefined,
        },
        config(),
      ),
    ).toBeUndefined();
  });

  it('exempts a raw relay from the content-type rule, not from Origin', () => {
    const relay = post({
      path: '/backend-api/codex/responses',
      contentType: undefined,
      rawRelay: true,
    });
    expect(guardRequest(relay, config())).toBeUndefined();
    expect(
      guardRequest({ ...relay, origin: 'https://evil.example' }, config())
        ?.status,
    ).toBe(403);
  });

  it('exempts health probes', () => {
    expect(
      guardRequest(
        {
          method: 'GET',
          path: '/health',
          host: 'monitor.example',
          origin: 'https://monitor.example',
          contentType: undefined,
        },
        config(),
      ),
    ).toBeUndefined();
  });
});

describe('guard on the listener', () => {
  let gateway: Gateway | undefined;
  afterEach(() => {
    gateway?.close();
    gateway = undefined;
  });

  /** One raw request, so the Host header can be forged. */
  function raw(
    port: number,
    options: { method: string; path: string; headers: Record<string, string> },
    body = '',
  ): Promise<{
    status: number;
    headers: Record<string, unknown>;
    body: string;
  }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, ...options },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  async function start(): Promise<number> {
    const base = config({ port: 0 });
    let upstreamCalls = 0;
    gateway = createGateway({
      config: base,
      registry: buildProviderRegistry(),
      transport: () => {
        upstreamCalls += 1;
        return Promise.reject(new Error('upstream must not be reached'));
      },
    });
    const { port } = await gateway.listen();
    void upstreamCalls;
    return port;
  }

  const body = JSON.stringify({
    model: 'claude-sonnet-4-6',
    max_tokens: 8,
    messages: [{ role: 'user', content: 'hi' }],
  });

  it('answers 415 to a cross-site style text/plain POST', async () => {
    const port = await start();
    const res = await raw(
      port,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: { host: `127.0.0.1:${port}`, 'content-type': 'text/plain' },
      },
      body,
    );
    expect(res.status).toBe(415);
  });

  it('answers 403 to a POST carrying a foreign Origin', async () => {
    const port = await start();
    const res = await raw(
      port,
      {
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          host: `127.0.0.1:${port}`,
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
      },
      body,
    );
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error.type).toBe('permission_error');
  });

  it('answers 403 to a dashboard API read under a rebinding Host', async () => {
    const port = await start();
    const res = await raw(port, {
      method: 'GET',
      path: '/api/runs',
      headers: { host: `evil.example:${port}` },
    });
    expect(res.status).toBe(403);
  });

  it('serves the dashboard with a restrictive policy to a local browser', async () => {
    const port = await start();
    const res = await raw(port, {
      method: 'GET',
      path: '/dashboard',
      headers: { host: `localhost:${port}` },
    });
    expect(res.status).toBe(200);
    expect(String(res.headers['content-security-policy'])).toContain(
      "default-src 'none'",
    );
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('answers 400, not 500, to a malformed run id', async () => {
    const port = await start();
    const res = await raw(port, {
      method: 'GET',
      path: '/api/runs/%E0%A4%A',
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(res.status).toBe(400);
  });
});

describe('dashboard page escaping', () => {
  it('escapes every run field it interpolates', () => {
    const html = dashboardHtml();
    for (const field of ['timestamp', 'provider', 'routedModel', 'outcome']) {
      expect(html).toContain(`esc(r.${field})`);
      expect(html).not.toMatch(new RegExp(`'\\+r\\.${field}\\+'`));
    }
  });
});
