/**
 * The Claude Code proxy (Task 82): certificates, state on disk, and the
 * proxy end to end against a fake gateway and a fake Anthropic.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createAuthority, issueServerCert } from '../../src/proxy/certs.js';
import {
  initProxyState,
  loadProxyState,
  proxyFiles,
  restrictToUser,
} from '../../src/proxy/state.js';
import {
  createClaudeProxy,
  proxyAuthorization,
  type ClaudeProxy,
} from '../../src/proxy/server.js';

const HOST = 'api.anthropic.com';

describe('certificates', () => {
  const ca = createAuthority([HOST]);
  const caCert = new X509Certificate(ca.certPem);

  it('makes a CA limited to its hosts, and a server certificate it signs', () => {
    expect(caCert.ca).toBe(true);
    const leaf = new X509Certificate(issueServerCert(ca, HOST).certPem);
    expect(leaf.ca).toBe(false);
    expect(leaf.checkIssued(caCert)).toBe(true);
    expect(leaf.verify(caCert.publicKey)).toBe(true);
    expect(leaf.checkHost(HOST)).toBe(HOST);
    expect(leaf.subjectAltName).toBe(`DNS:${HOST}`);
    // Short-lived leaf, long-lived CA.
    const days = (c: X509Certificate) =>
      (Date.parse(c.validTo) - Date.parse(c.validFrom)) / 86_400_000;
    expect(days(leaf)).toBe(31);
    expect(days(caCert)).toBe(3651);
  });

  /** TLS handshake as Claude Code does it: trust only the aipp CA. */
  async function handshake(certHost: string, servername: string) {
    const leaf = issueServerCert(ca, certHost);
    const server = tls.createServer(
      { key: leaf.keyPem, cert: leaf.certPem },
      (s) => s.end(),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      return await new Promise<string>((resolve) => {
        const c = tls.connect({
          host: '127.0.0.1',
          port,
          servername,
          ca: ca.certPem,
        });
        c.on('secureConnect', () => {
          c.end();
          resolve('ok');
        });
        c.on('error', (e: NodeJS.ErrnoException) => resolve(e.message));
      });
    } finally {
      server.close();
    }
  }

  it('is accepted for api.anthropic.com', async () => {
    expect(await handshake(HOST, HOST)).toBe('ok');
  });

  it('cannot vouch for another host: the name constraint rejects it', async () => {
    // A certificate the CA signs for example.com fails verification even
    // though the signature is good: a stolen key is useless elsewhere.
    expect(await handshake('example.com', 'example.com')).toBe(
      'permitted subtree violation',
    );
  });
});

describe('proxy state on disk', () => {
  const home = mkdtempSync(join(tmpdir(), 'aipp-proxy-state-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('creates the authority and token once, and rotates on request', () => {
    expect(loadProxyState(home)).toBeUndefined();
    const first = initProxyState(home);
    expect(first.created).toBe(true);
    expect(first.unsecured).toEqual([]);
    expect(first.state.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const again = initProxyState(home);
    expect(again.created).toBe(false);
    expect(again.state.token).toBe(first.state.token);
    const rotated = initProxyState(home, { rotate: true });
    expect(rotated.state.token).not.toBe(first.state.token);
    expect(rotated.state.authority.certPem).not.toBe(
      first.state.authority.certPem,
    );
  });

  it('restricts the secrets to the current user', () => {
    const f = proxyFiles(home);
    if (process.platform === 'win32') {
      // Inheritance removed and exactly one grant: this user, full control.
      const acl = spawnSync('icacls', [f.caKey], { encoding: 'utf8' }).stdout;
      const grants = acl
        .split(/\r?\n/)
        .map((l) => l.replace(f.caKey, '').trim())
        .filter((l) => /:\(/.test(l));
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatch(/:\(F\)$/);
    } else {
      expect(statSync(f.caKey).mode & 0o777).toBe(0o600);
      expect(statSync(f.token).mode & 0o777).toBe(0o600);
    }
  });

  it('reports a file it could not restrict', () => {
    expect(restrictToUser(join(home, 'missing', 'x'), 'linux')).toBe(false);
  });
});

// ------------------------------------------------------------- end to end

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let proxy: ClaudeProxy;
let proxyPort: number;
let gatewaySeen: Seen[] = [];
let anthropicSeen: Seen[] = [];
let gateway: http.Server;
let anthropic: https.Server;
let echo: net.Server;
const TOKEN = 'proxy-token-for-tests-1234567890';
const authority = createAuthority([HOST]);

function record(
  into: Seen[],
  req: http.IncomingMessage,
  done: (body: string) => void,
) {
  let body = '';
  req.on('data', (c: Buffer) => (body += c.toString()));
  req.on('end', () => {
    into.push({ method: req.method, url: req.url, headers: req.headers, body });
    done(body);
  });
}

beforeAll(async () => {
  gateway = http.createServer((req, res) =>
    record(gatewaySeen, req, () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: a\ndata: 1\n\n');
      setTimeout(() => res.end('event: b\ndata: 2\n\n'), 20);
    }),
  );
  // "Anthropic": its own CA, unrelated to aipp's.
  const upstreamCa = createAuthority([HOST]);
  const upstreamLeaf = issueServerCert(upstreamCa, HOST);
  anthropic = https.createServer(
    { key: upstreamLeaf.keyPem, cert: upstreamLeaf.certPem },
    (req, res) =>
      record(anthropicSeen, req, () => {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-up': 'yes',
        });
        res.end('{"profile":true}');
      }),
  );
  anthropic.on('upgrade', (req, socket) => {
    anthropicSeen.push({
      method: 'UPGRADE',
      url: req.url,
      headers: req.headers,
      body: '',
    });
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.on('data', (d: Buffer) => socket.write(`echo:${d.toString()}`));
  });
  echo = net.createServer((s) =>
    s.on('data', (d) => s.write(`tunnel:${d.toString()}`)),
  );
  await Promise.all(
    [gateway, anthropic, echo].map(
      (s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r())),
    ),
  );
  proxy = createClaudeProxy({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authority,
    interceptHosts: [HOST],
    gatewayUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
    gatewayToken: 'gw-secret',
    clientKey: 'proxy-local-key',
    upstream: {
      host: '127.0.0.1',
      port: (anthropic.address() as AddressInfo).port,
      ca: upstreamCa.certPem,
    },
  });
  proxyPort = (await proxy.listen()).port;
});

afterAll(async () => {
  await proxy.close();
  for (const s of [gateway, anthropic, echo]) {
    s.close();
  }
});

/** CONNECT through the proxy; resolves with the status line and socket. */
function connectVia(target: string, auth?: string) {
  return new Promise<{ status: string; socket: net.Socket }>(
    (resolve, reject) => {
      const s = net.connect(proxyPort, '127.0.0.1', () => {
        s.write(
          `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
            (auth ? `Proxy-Authorization: ${auth}\r\n` : '') +
            '\r\n',
        );
      });
      let buf = '';
      const onData = (d: Buffer) => {
        buf += d.toString('latin1');
        const end = buf.indexOf('\r\n\r\n');
        if (end >= 0) {
          s.off('data', onData);
          resolve({ status: buf.split('\r\n')[0], socket: s });
        }
      };
      s.on('data', onData);
      s.on('error', reject);
    },
  );
}

/** An HTTPS request to api.anthropic.com through the proxy, trusting aipp's CA. */
async function viaProxy(
  method: string,
  path: string,
  body = '',
  headers: Record<string, string> = {},
) {
  const { status, socket } = await connectVia(
    `${HOST}:443`,
    proxyAuthorization(TOKEN),
  );
  expect(status).toBe('HTTP/1.1 200 Connection Established');
  return new Promise<{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>((resolve, reject) => {
    const req = https.request(
      {
        host: HOST,
        method,
        path,
        headers: { 'content-type': 'application/json', ...headers },
        ca: authority.certPem,
        createConnection: () =>
          tls.connect({ socket, servername: HOST, ca: authority.certPem }),
      },
      (res) => {
        let b = '';
        res.on('data', (c: Buffer) => (b += c.toString()));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: b,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('Claude Code proxy end to end', () => {
  it('refuses a CONNECT without the token, or with a wrong one (407)', async () => {
    const none = await connectVia(`${HOST}:443`);
    expect(none.status).toBe('HTTP/1.1 407 Proxy Authentication Required');
    none.socket.destroy();
    const wrong = await connectVia(`${HOST}:443`, proxyAuthorization('nope'));
    expect(wrong.status).toBe('HTTP/1.1 407 Proxy Authentication Required');
    wrong.socket.destroy();
  });

  it('sends POST /v1/messages to the gateway, streamed, with the gateway token', async () => {
    gatewaySeen = [];
    const r = await viaProxy(
      'POST',
      '/v1/messages?beta=true',
      '{"model":"m"}',
      {
        authorization: 'Bearer oauth-token',
        'x-aipp-project': 'p1',
      },
    );
    expect(r.status).toBe(200);
    expect(r.body).toBe('event: a\ndata: 1\n\nevent: b\ndata: 2\n\n');
    const seen = gatewaySeen[0];
    expect(seen.url).toBe('/v1/messages?beta=true');
    expect(seen.body).toBe('{"model":"m"}');
    expect(seen.headers.authorization).toBe('Bearer oauth-token');
    expect(seen.headers['x-aipp-token']).toBe('gw-secret');
    expect(seen.headers['x-aipp-project']).toBe('p1');
    expect(seen.headers['proxy-authorization']).toBeUndefined();
    // Task 122: a request without a local key gets the proxy's.
    expect(seen.headers['x-aipp-key']).toBe('proxy-local-key');
  });

  it('leaves a local key the client sent itself (Task 122)', async () => {
    gatewaySeen = [];
    const r = await viaProxy('POST', '/v1/messages', '{"model":"m"}', {
      authorization: 'Bearer oauth-token',
      'x-aipp-key': 'the-projects-own-key',
    });
    expect(r.status).toBe(200);
    expect(gatewaySeen[0].headers['x-aipp-key']).toBe('the-projects-own-key');
  });

  it('sends count_tokens to the gateway too', async () => {
    gatewaySeen = [];
    await viaProxy('POST', '/v1/messages/count_tokens', '{}');
    expect(gatewaySeen[0].url).toBe('/v1/messages/count_tokens');
  });

  it('relays every other path to Anthropic unchanged, minus aipp headers', async () => {
    anthropicSeen = [];
    gatewaySeen = [];
    const r = await viaProxy('GET', '/api/oauth/profile', '', {
      authorization: 'Bearer oauth-token',
      'x-aipp-project': 'p1',
    });
    expect(r.status).toBe(200);
    expect(r.body).toBe('{"profile":true}');
    expect(r.headers['x-up']).toBe('yes');
    expect(gatewaySeen).toHaveLength(0);
    const seen = anthropicSeen[0];
    expect(seen.url).toBe('/api/oauth/profile');
    expect(seen.headers.authorization).toBe('Bearer oauth-token');
    expect(seen.headers['x-aipp-project']).toBeUndefined();
    expect(seen.headers['x-aipp-token']).toBeUndefined();
  });

  it('sends a GET on a gateway path to Anthropic: only POSTs are routed', async () => {
    anthropicSeen = [];
    await viaProxy('GET', '/v1/messages');
    expect(anthropicSeen[0].url).toBe('/v1/messages');
  });

  it('splices upgrades (Remote Control) straight through', async () => {
    anthropicSeen = [];
    const { socket } = await connectVia(
      `${HOST}:443`,
      proxyAuthorization(TOKEN),
    );
    const t = tls.connect({ socket, servername: HOST, ca: authority.certPem });
    await new Promise<void>((r) => t.once('secureConnect', () => r()));
    t.write(
      'GET /v1/sessions/ws HTTP/1.1\r\nHost: api.anthropic.com\r\nUpgrade: websocket\r\n' +
        'Connection: Upgrade\r\nX-Aipp-Project: p1\r\n\r\n',
    );
    const reply = await new Promise<string>((resolve) => {
      let buf = '';
      t.on('data', (d: Buffer) => {
        buf += d.toString();
        if (buf.includes('\r\n\r\n')) {
          t.write('ping');
        }
        if (buf.includes('echo:ping')) {
          resolve(buf);
        }
      });
    });
    expect(reply).toContain('101 Switching Protocols');
    expect(reply).toContain('echo:ping');
    expect(anthropicSeen[0].url).toBe('/v1/sessions/ws');
    expect(anthropicSeen[0].headers['x-aipp-project']).toBeUndefined();
    t.destroy();
  });

  // git and curl (libcurl with --proxy-anyauth) first CONNECT without
  // credentials and retry after the 407. Without `Connection: close` they
  // retried on the closed socket and git failed: "Proxy CONNECT aborted".
  const curl = spawnSync('curl', ['--version']).status === 0;
  it.skipIf(!curl)(
    'lets libcurl retry with credentials after a 407',
    async () => {
      gatewaySeen = [];
      const gwPort = (gateway.address() as AddressInfo).port;
      const run = () =>
        new Promise<{ status: number | null; out: string }>((resolve) => {
          const child = spawn('curl', [
            '-s',
            '-m',
            '10',
            '--noproxy',
            '',
            '--proxy-anyauth',
            '-p',
            '-x',
            `http://aipp:${TOKEN}@127.0.0.1:${proxyPort}`,
            '-X',
            'POST',
            '-d',
            '{}',
            `http://127.0.0.1:${gwPort}/x`,
          ]);
          let out = '';
          child.stdout.on('data', (d: Buffer) => (out += d.toString()));
          child.on('close', (status) => resolve({ status, out }));
        });
      const r = await run();
      expect(r.status).toBe(0);
      expect(r.out).toContain('data: 2');
    },
  );

  it('tunnels other hosts without opening them', async () => {
    const port = (echo.address() as AddressInfo).port;
    const { status, socket } = await connectVia(
      `127.0.0.1:${port}`,
      proxyAuthorization(TOKEN),
    );
    expect(status).toBe('HTTP/1.1 200 Connection Established');
    socket.write('raw bytes');
    const got = await new Promise<string>((r) =>
      socket.once('data', (d) => r(d.toString())),
    );
    expect(got).toBe('tunnel:raw bytes');
    socket.destroy();
  });

  it('answers 502 for an unreachable tunnel host, and survives resets', async () => {
    const { status, socket } = await connectVia(
      '127.0.0.1:1',
      proxyAuthorization(TOKEN),
    );
    expect(status).toBe('HTTP/1.1 502 Bad Gateway');
    socket.destroy();
    // A client that resets mid-handshake must not take the proxy down.
    for (let i = 0; i < 5; i += 1) {
      const s = net.connect(proxyPort, '127.0.0.1', () => {
        s.write(
          `CONNECT ${HOST}:443 HTTP/1.1\r\nProxy-Authorization: ${proxyAuthorization(TOKEN)}\r\n\r\n`,
        );
        s.resetAndDestroy();
      });
      s.on('error', () => undefined);
    }
    await new Promise((r) => setTimeout(r, 50));
    const r = await viaProxy('GET', '/api/oauth/profile');
    expect(r.status).toBe(200);
  });

  it('answers 502 with an Anthropic-shaped error when the gateway is down', async () => {
    const down = createClaudeProxy({
      host: '127.0.0.1',
      port: 0,
      token: TOKEN,
      authority,
      interceptHosts: [HOST],
      gatewayUrl: 'http://127.0.0.1:1',
    });
    const port = (await down.listen()).port;
    const saved = proxyPort;
    proxyPort = port;
    try {
      const r = await viaProxy('POST', '/v1/messages', '{}');
      expect(r.status).toBe(502);
      expect(JSON.parse(r.body)).toMatchObject({
        type: 'error',
        error: { type: 'api_error' },
      });
    } finally {
      proxyPort = saved;
      await down.close();
    }
  });

  it('refuses plain HTTP proxying', async () => {
    const r = await new Promise<number>((resolve) => {
      http
        .get(
          { host: '127.0.0.1', port: proxyPort, path: 'http://example.com/' },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        )
        .on('error', () => resolve(-1));
    });
    expect(r).toBe(405);
  });
});
