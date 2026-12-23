/**
 * Draining the Claude Code proxy before a shutdown (Task 105).
 *
 * A request that Claude Code has running through the proxy must be able to
 * finish while the proxy already refuses new connections.
 */

import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { createAuthority } from '../../src/proxy/certs.js';
import {
  createClaudeProxy,
  proxyAuthorization,
  type ClaudeProxy,
} from '../../src/proxy/server.js';

const HOST = 'api.anthropic.com';
const TOKEN = 'proxy-token-for-drain-tests-123456';
const authority = createAuthority([HOST]);

let gateway: http.Server | undefined;
let proxy: ClaudeProxy | undefined;

afterEach(async () => {
  await proxy?.close();
  gateway?.closeAllConnections();
  gateway?.close();
  proxy = undefined;
  gateway = undefined;
});

/** A gateway whose streamed answer ends only when the test says so. */
async function start() {
  let finish: () => void = () => undefined;
  gateway = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: a\ndata: 1\n\n');
      finish = () => res.end('event: b\ndata: 2\n\n');
    });
  });
  await new Promise<void>((r) => gateway!.listen(0, '127.0.0.1', () => r()));
  proxy = createClaudeProxy({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authority,
    interceptHosts: [HOST],
    gatewayUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
  });
  const { port } = await proxy.listen();
  return { port, finish: () => finish(), proxy };
}

/** CONNECT through the proxy; the status line, or the socket error code. */
function connect(port: number) {
  return new Promise<{ status: string; socket?: net.Socket }>((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(
        `CONNECT ${HOST}:443 HTTP/1.1\r\nHost: ${HOST}:443\r\n` +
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
    s.on('error', (e: NodeJS.ErrnoException) =>
      resolve({ status: e.code ?? 'error' }),
    );
  });
}

/**
 * POST /v1/messages through the proxy. Resolves at the first body chunk
 * with a promise for the rest.
 */
async function streamVia(port: number) {
  const { status, socket } = await connect(port);
  expect(status).toBe('HTTP/1.1 200 Connection Established');
  return new Promise<{ first: string; rest: Promise<string> }>(
    (resolve, reject) => {
      const req = https.request(
        {
          host: HOST,
          method: 'POST',
          path: '/v1/messages',
          headers: { 'content-type': 'application/json' },
          ca: authority.certPem,
          createConnection: () =>
            tls.connect({
              socket: socket!,
              servername: HOST,
              ca: authority.certPem,
            }),
        },
        (res) => {
          let body = '';
          // Whatever arrived, however the response ended.
          const rest = new Promise<string>((done) => {
            res.on('end', () => done(body));
            res.on('error', () => done(body));
            res.on('close', () => done(body));
          });
          res.once('data', (c: Buffer) => {
            body += c.toString();
            res.on('data', (more: Buffer) => (body += more.toString()));
            resolve({ first: body, rest });
          });
        },
      );
      req.on('error', reject);
      req.end('{}');
    },
  );
}

describe('proxy drain', () => {
  it('counts a relayed request until its response has ended', async () => {
    const { port, finish, proxy: p } = await start();
    expect(p.activeRequests()).toBe(0);
    await p.whenIdle(); // resolves at once when nothing is running

    const stream = await streamVia(port);
    expect(stream.first).toBe('event: a\ndata: 1\n\n');
    expect(p.activeRequests()).toBe(1);

    let idle = false;
    void p.whenIdle().then(() => {
      idle = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(idle).toBe(false);

    finish();
    expect(await stream.rest).toBe(
      'event: a\ndata: 1\n\nevent: b\ndata: 2\n\n',
    );
    await p.whenIdle();
    expect(idle).toBe(true);
    expect(p.activeRequests()).toBe(0);
  });

  it('lets a running request finish after it stopped accepting', async () => {
    const { port, finish, proxy: p } = await start();
    const stream = await streamVia(port);

    p.stopAccepting();
    p.stopAccepting(); // harmless twice
    // New connections are refused while the old request keeps running.
    expect((await connect(port)).status).toBe('ECONNREFUSED');
    expect(p.activeRequests()).toBe(1);
    finish();
    expect(await stream.rest).toContain('event: b');
    await p.whenIdle();
    await p.close(); // resolves although the listener was already closing
  });

  it('cuts a running request when closed', async () => {
    const { port, proxy: p } = await start();
    const stream = await streamVia(port);
    p.stopAccepting();
    await p.close();
    // Never finished by the gateway: the client's response just ends short.
    expect(await stream.rest).toBe('event: a\ndata: 1\n\n');
    // The cut request is no longer counted once its response has closed.
    await p.whenIdle();
    expect(p.activeRequests()).toBe(0);
  });
});
