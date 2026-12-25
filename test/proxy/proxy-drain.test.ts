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

/**
 * POST /v1/messages over a CONNECTed socket, read as raw bytes. Node's own
 * client drops what it has buffered when a connection breaks, and would show a
 * loss that is not the proxy's.
 */
function readRaw(
  socket: net.Socket,
): Promise<{ text: string; complete: boolean }> {
  return new Promise((resolve) => {
    const secure = tls.connect(
      { socket, servername: HOST, ca: authority.certPem },
      () =>
        secure.write(
          `POST /v1/messages HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: 2\r\n\r\n{}`,
        ),
    );
    const parts: Buffer[] = [];
    secure.on('data', (c: Buffer) => parts.push(c));
    secure.on('error', () => undefined);
    secure.on('close', () => {
      const all = Buffer.concat(parts).toString('latin1');
      let rest = all.slice(all.indexOf('\r\n\r\n') + 4);
      let text = '';
      for (;;) {
        const end = rest.indexOf('\r\n');
        const size = end < 0 ? NaN : parseInt(rest.slice(0, end), 16);
        if (!(size > 0)) {
          // The chunk of length 0 is what says that an answer is whole.
          resolve({ text, complete: size === 0 });
          return;
        }
        text += rest.slice(end + 2, end + 2 + size);
        rest = rest.slice(end + 4 + size);
      }
    });
  });
}

describe('an answer that breaks off (Task 145)', () => {
  /** A gateway that sends `body` and then drops the connection. */
  async function startCut(body: string) {
    const s = await start();
    gateway!.removeAllListeners('request');
    gateway!.on('request', (req, res) => {
      req.resume().on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // In pieces, as the gateway writes, and gone once the last is out.
        const size = 16_384;
        for (let at = 0; at + size < body.length; at += size) {
          res.write(body.slice(at, at + size));
        }
        const rest = body.length % size || size;
        res.write(body.slice(-rest), () => res.destroy());
      });
    });
    return s;
  }

  it.each([20_000, 100_000, 2_000_000])(
    'is told to the client after all of its %i characters',
    async (size) => {
      const body = `event: a\ndata: ${'x'.repeat(size)}\n\nevent: error\ndata: why\n\n`;
      const { port, proxy: p } = await startCut(body);
      const { status, socket } = await connect(port);
      expect(status).toContain('200');
      const seen = await readRaw(socket!);
      expect(seen.text).toBe(body);
      expect(seen.complete).toBe(false);
      await p.whenIdle();
      expect(p.activeRequests()).toBe(0);
    },
  );
});

describe('connections that ask for nothing (Task 145)', () => {
  it('do not hold up a stop', async () => {
    const { port, proxy: p } = await start();
    const silent = net.connect(port, '127.0.0.1');
    silent.on('error', () => undefined);
    await new Promise((r) => silent.once('connect', r));
    const began = Date.now();
    await p.close();
    expect(Date.now() - began).toBeLessThan(2_000);
    silent.destroy();
  });

  it('are let go after a refusal, which still reaches them', async () => {
    const { port } = await start();
    const client = net.connect({
      port,
      host: '127.0.0.1',
      allowHalfOpen: true,
    });
    let text = '';
    client.on('data', (d) => (text += d.toString()));
    client.on('error', () => undefined);
    client.write('CONNECT x:443 HTTP/1.1\r\nHost: x:443\r\n\r\n');
    await new Promise((r) => client.once('end', r));
    expect(text).toMatch(/^HTTP\/1.1 407/);
    // The client keeps its side open and goes on writing; the proxy has let
    // the connection go, so that ends in an error.
    const gone = new Promise((r) => client.once('close', r));
    const writer = setInterval(() => client.write('x'), 100);
    await gone;
    clearInterval(writer);
    client.destroy();
  });
});

describe('an open tunnel (Task 145)', () => {
  it('gets no HTTP answer written into it when the other side resets', async () => {
    const far = net.createServer((s) => {
      s.on('error', () => undefined);
      s.once('data', () => {
        s.write('hello', () => s.resetAndDestroy());
      });
    });
    await new Promise<void>((r) => far.listen(0, '127.0.0.1', () => r()));
    const farPort = (far.address() as AddressInfo).port;
    const { port } = await start();
    const client = net.connect(port, '127.0.0.1');
    let text = '';
    client.on('data', (d) => (text += d.toString()));
    client.on('error', () => undefined);
    const closed = new Promise((r) => client.once('close', r));
    client.write(
      `CONNECT 127.0.0.1:${farPort} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${proxyAuthorization(TOKEN)}\r\n\r\n`,
    );
    await new Promise((r) => setTimeout(r, 100));
    client.write('hi');
    await closed;
    expect(text).toContain('200 Connection Established');
    expect(text).not.toContain('502');
    far.close();
  });
});
