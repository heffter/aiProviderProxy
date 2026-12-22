/**
 * Claude Code proxy hardening (Task 94): cancellation reaches the gateway,
 * server certificates are re-issued before they expire, private tunnel
 * targets can be refused, and the authority cannot vouch for an IP address.
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { createAuthority, issueServerCert } from '../../src/proxy/certs.js';
import {
  createClaudeProxy,
  proxyAuthorization,
  type ClaudeProxy,
  type ClaudeProxyOptions,
} from '../../src/proxy/server.js';

const HOST = 'api.anthropic.com';
const TOKEN = 'proxy-token-for-tests-1234567890';
const authority = createAuthority([HOST]);
const DAY = 86_400_000;

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) {
    await close();
  }
});

async function startProxy(
  over: Partial<ClaudeProxyOptions> = {},
): Promise<{ proxy: ClaudeProxy; port: number }> {
  const proxy = createClaudeProxy({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authority,
    interceptHosts: [HOST],
    gatewayUrl: 'http://127.0.0.1:1',
    ...over,
  });
  const { port } = await proxy.listen();
  closers.push(() => proxy.close());
  return { proxy, port };
}

function connectVia(proxyPort: number, target: string) {
  return new Promise<{ status: string; socket: net.Socket }>(
    (resolve, reject) => {
      const s = net.connect(proxyPort, '127.0.0.1', () => {
        s.write(
          `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
            `Proxy-Authorization: ${proxyAuthorization(TOKEN)}\r\n\r\n`,
        );
      });
      let buf = '';
      const onData = (d: Buffer) => {
        buf += d.toString('latin1');
        if (buf.includes('\r\n\r\n')) {
          s.off('data', onData);
          resolve({ status: buf.split('\r\n')[0], socket: s });
        }
      };
      s.on('data', onData);
      s.on('error', reject);
    },
  );
}

/** TLS to the intercepted host through the proxy, without verifying dates. */
async function tlsVia(proxyPort: number): Promise<tls.TLSSocket> {
  const { status, socket } = await connectVia(proxyPort, `${HOST}:443`);
  expect(status).toBe('HTTP/1.1 200 Connection Established');
  return new Promise((resolve, reject) => {
    const secure = tls.connect({
      socket,
      servername: HOST,
      rejectUnauthorized: false,
    });
    secure.on('secureConnect', () => resolve(secure));
    secure.on('error', reject);
  });
}

describe('cancellation', () => {
  it('drops the gateway request when the client hangs up mid-stream', async () => {
    let gatewayClosedEarly: (() => void) | undefined;
    const closed = new Promise<void>((r) => (gatewayClosedEarly = r));
    const gateway = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: a\ndata: 1\n\n');
      // Never ends: a model still generating.
      res.on('close', () => {
        if (!res.writableEnded) {
          gatewayClosedEarly?.();
        }
      });
    });
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
    closers.push(() => {
      gateway.closeAllConnections();
      gateway.close();
    });
    const { port } = await startProxy({
      gatewayUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
    });
    const secure = await tlsVia(port);
    secure.write(
      'POST /v1/messages HTTP/1.1\r\n' +
        `Host: ${HOST}\r\ncontent-type: application/json\r\n` +
        'content-length: 2\r\n\r\n{}',
    );
    // Wait for the first event, then hang up as Claude Code does on Esc.
    await new Promise<void>((resolve) => {
      let seen = '';
      secure.on('data', (d: Buffer) => {
        seen += d.toString();
        if (seen.includes('data: 1')) {
          resolve();
        }
      });
    });
    secure.destroy();
    const outcome = await Promise.race([
      closed.then(() => 'cancelled'),
      new Promise<string>((r) => setTimeout(() => r('still running'), 2000)),
    ]);
    expect(outcome).toBe('cancelled');
  });
});

describe('server certificate renewal', () => {
  it('keeps one certificate until the renewal lead time, then issues a new one', async () => {
    let now = new Date();
    const { port } = await startProxy({
      now: () => now,
      leafDays: 30,
      leafRenewBeforeDays: 7,
    });
    const serialAt = async (): Promise<string> => {
      const secure = await tlsVia(port);
      const cert = secure.getPeerCertificate();
      secure.destroy();
      return `${cert.serialNumber}|${cert.valid_to}`;
    };
    const first = await serialAt();
    now = new Date(now.getTime() + 22 * DAY);
    expect(await serialAt()).toBe(first);
    // Past day 23 (30 - 7) a running proxy must hand out a fresh certificate.
    now = new Date(now.getTime() + 2 * DAY);
    const renewed = await serialAt();
    expect(renewed).not.toBe(first);
    const validTo = (v: string) => Date.parse(v.split('|')[1]);
    expect(validTo(renewed) - validTo(first)).toBeGreaterThan(20 * DAY);
  });
});

describe('private tunnel targets', () => {
  async function echoPort(): Promise<number> {
    const echo = net.createServer((s) =>
      s.on('data', (d) => s.write(`tunnel:${d.toString()}`)),
    );
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    closers.push(() => {
      echo.close();
    });
    return (echo.address() as AddressInfo).port;
  }

  it('refuses a private literal and a name that resolves to one, when asked to', async () => {
    const target = await echoPort();
    const { port } = await startProxy({ refusePrivateTunnels: true });
    for (const host of ['127.0.0.1', 'localhost', '10.0.0.1']) {
      const { status, socket } = await connectVia(port, `${host}:${target}`);
      expect(status).toBe('HTTP/1.1 403 Forbidden');
      socket.destroy();
    }
  });

  it('tunnels a local target by default (loopback bind)', async () => {
    const target = await echoPort();
    const { port } = await startProxy();
    const { status, socket } = await connectVia(port, `127.0.0.1:${target}`);
    expect(status).toBe('HTTP/1.1 200 Connection Established');
    socket.destroy();
  });
});

describe('authority name constraints', () => {
  /** Handshake trusting only the aipp authority. */
  async function handshake(certHost: string, servername?: string) {
    const leaf = issueServerCert(authority, certHost);
    const server = tls.createServer(
      { key: leaf.keyPem, cert: leaf.certPem },
      (s) => s.end(),
    );
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      return await new Promise<string>((resolve) => {
        const c = tls.connect({
          host: '127.0.0.1',
          port,
          ...(servername ? { servername } : {}),
          ca: authority.certPem,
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

  it('still vouches for the intercepted host', async () => {
    expect(await handshake(HOST, HOST)).toBe('ok');
  });

  it('cannot vouch for an IP address', async () => {
    // Signed by the authority for 127.0.0.1, connected to at 127.0.0.1: only
    // the excluded IP subtree stands between a stolen key and acceptance.
    expect(await handshake('127.0.0.1')).toBe('excluded subtree violation');
  });
});
