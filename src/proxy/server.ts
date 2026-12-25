/**
 * The Claude Code proxy (Task 82, D-022): Remote Control and aipp routing in
 * the same session.
 *
 * Claude Code turns Remote Control off when `ANTHROPIC_BASE_URL` points at a
 * gateway, but supports an HTTPS proxy with its own certificate authority.
 * So Claude Code keeps `api.anthropic.com` as its endpoint and sends its
 * traffic through this proxy:
 *
 * - Every CONNECT must carry the proxy token (Basic proxy authentication,
 *   constant-time compare); anything else gets 407 and nothing is opened.
 * - `api.anthropic.com` is opened with a certificate from aipp's own
 *   authority (name-constrained to that host). `POST /v1/messages` and
 *   `POST /v1/messages/count_tokens` go to the aipp gateway, which routes
 *   them as it routes any Claude Code request. Every other request on that
 *   host (OAuth, Remote Control, settings, telemetry) is relayed to Anthropic
 *   unchanged, byte for byte, including streams and upgrades.
 * - Every other host is tunnelled without being opened.
 *
 * Nothing here logs a header or a body; the log has method, path, status and
 * host names.
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { timingSafeEqualStr } from '../config/security.js';
import {
  EgressBlockedError,
  createGuardedLookup,
  isBlockedAddress,
} from '../net/egress.js';
import { issueServerCert, type IssuedCert } from './certs.js';

/** Paths sent to the aipp gateway instead of Anthropic. */
export const GATEWAY_PATHS: ReadonlySet<string> = new Set([
  '/v1/messages',
  '/v1/messages/count_tokens',
]);

const DAY_MS = 86_400_000;
/** Default validity of a per-host server certificate. */
const DEFAULT_LEAF_DAYS = 30;
/** Default lead time for re-issuing a server certificate. */
const DEFAULT_LEAF_RENEW_BEFORE_DAYS = 7;

/** The username in the proxy URL; the token is the password. */
export const PROXY_USER = 'aipp';

/** Settings for {@link createClaudeProxy}. */
export interface ClaudeProxyOptions {
  /** Connections open at once; a further one is closed (Task 145). */
  maxConnections?: number;
  host: string;
  port: number;
  /** The proxy password. */
  token: string;
  /** The certificate authority (name-constrained). */
  authority: IssuedCert;
  /** Hosts opened by the proxy; all others are tunnelled. */
  interceptHosts: readonly string[];
  /** The aipp gateway, e.g. `http://127.0.0.1:4100`. */
  gatewayUrl: string;
  /** The gateway access token, when the gateway requires one. */
  gatewayToken?: string;
  /**
   * The local key (Task 122) presented to the gateway for a request that
   * brings none of its own.
   */
  clientKey?: string;
  /** Where intercepted non-gateway requests go; tests point it elsewhere. */
  upstream?: { port?: number; ca?: string; host?: string };
  /** One line per event; never receives a header or body. */
  log?: (line: string) => void;
  /**
   * Refuse CONNECT tunnels to private, loopback and link-local addresses.
   * Set when the proxy listens off loopback: there it would otherwise lend a
   * remote caller this machine's view of the local network. On a loopback
   * bind every caller is already a local process with that reach, so the
   * default is to tunnel anything.
   */
  refusePrivateTunnels?: boolean;
  /** Validity of the per-host server certificate, in days. */
  leafDays?: number;
  /** Re-issue a server certificate this many days before it expires. */
  leafRenewBeforeDays?: number;
  /** Clock, for tests. */
  now?: () => Date;
}

/** A running proxy. */
export interface ClaudeProxy {
  listen(): Promise<{ host: string; port: number }>;
  /**
   * Accept no new connections; requests already being relayed continue
   * (Task 105).
   */
  stopAccepting(): void;
  /** Requests being relayed right now, to the gateway or to Anthropic. */
  activeRequests(): number;
  /** Resolves when no request is being relayed. */
  whenIdle(): Promise<void>;
  /** Close everything, cutting what is still open. */
  close(): Promise<void>;
}

/** The value Claude Code sends in Proxy-Authorization. */
export function proxyAuthorization(token: string): string {
  return `Basic ${Buffer.from(`${PROXY_USER}:${token}`).toString('base64')}`;
}

/** Hop-by-hop and aipp-only headers never relayed to Anthropic. */
const DROP_TO_ANTHROPIC = new Set(['proxy-authorization', 'proxy-connection']);

function anthropicHeaders(
  headers: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!DROP_TO_ANTHROPIC.has(k) && !k.startsWith('x-aipp-')) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Create the proxy. It does not listen until {@link ClaudeProxy.listen}.
 */
/** Connections open at once when the options name no bound. */
const DEFAULT_MAX_CONNECTIONS = 1000;

/** How long a refused client may take to read the answer, ms. */
const REFUSED_LINGER_MS = 1000;

/** How long bytes already accepted may take to reach the client, ms. */
const FLUSH_MS = 5000;

/** Close a connection once what was written to it is out. */
function closeAfterFlush(socket: net.Socket | null): void {
  if (!socket || socket.destroyed) {
    return;
  }
  socket.destroySoon();
  setTimeout(() => socket.destroy(), FLUSH_MS).unref();
}

export function createClaudeProxy(options: ClaudeProxyOptions): ClaudeProxy {
  const log = options.log ?? (() => undefined);
  const expected = proxyAuthorization(options.token);
  const gateway = new URL(options.gatewayUrl);
  const intercept = new Set(options.interceptHosts);

  const now = options.now ?? (() => new Date());
  const leafDays = options.leafDays ?? DEFAULT_LEAF_DAYS;
  const renewBeforeMs =
    (options.leafRenewBeforeDays ?? DEFAULT_LEAF_RENEW_BEFORE_DAYS) * DAY_MS;

  // One TLS context per intercepted host, from a short-lived certificate
  // that is re-issued before it expires: the gateway runs as a service for
  // longer than any one certificate lives (Task 94).
  const contexts = new Map<
    string,
    { context: tls.SecureContext; renewAt: number }
  >();
  const contextFor = (host: string): tls.SecureContext | undefined => {
    if (!intercept.has(host)) {
      return undefined;
    }
    const at = now();
    const held = contexts.get(host);
    if (held && at.getTime() < held.renewAt) {
      return held.context;
    }
    const leaf = issueServerCert(options.authority, host, leafDays, at);
    const context = tls.createSecureContext({
      key: leaf.keyPem,
      cert: leaf.certPem,
    });
    contexts.set(host, {
      context,
      renewAt: at.getTime() + leafDays * DAY_MS - renewBeforeMs,
    });
    if (held) {
      log(`${host} server certificate re-issued`);
    }
    return context;
  };
  for (const host of intercept) {
    contextFor(host);
  }
  const guardedLookup = createGuardedLookup();

  // Requests being relayed (Task 105). An upgraded (WebSocket) connection
  // and a blind tunnel are not requests with an end, and are not counted.
  let active = 0;
  let idleWaiters: Array<() => void> = [];
  /** Settles when the listener has closed; set by the first stop. */
  let listenerClosed: Promise<void> | undefined;
  const closeListener = (): Promise<void> => {
    listenerClosed ??= new Promise<void>((resolve) => {
      outer.close(() => resolve());
    });
    return listenerClosed;
  };

  /** Relay a request decrypted from an intercepted connection. */
  function relay(
    host: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    active += 1;
    res.once('close', () => {
      active -= 1;
      if (active === 0) {
        const waiters = idleWaiters;
        idleWaiters = [];
        for (const wake of waiters) {
          wake();
        }
      }
    });
    const path = (req.url ?? '/').split('?')[0];
    const toGateway = req.method === 'POST' && GATEWAY_PATHS.has(path);
    const onResponse = (up: http.IncomingMessage) => {
      log(
        `${toGateway ? 'gateway' : host} ${req.method} ${path} -> ${up.statusCode}`,
      );
      res.writeHead(up.statusCode ?? 502, up.rawHeaders);
      // An answer that breaks off (Task 145). `pipe` says nothing about it,
      // so the client waited for ever. It must see a broken connection, not a
      // clean end, but only after what had already come: the gateway's last
      // frame says why its answer ends here.
      up.on('error', () => undefined);
      up.on('aborted', () => {
        // While the client reads slower than the answer comes, its end waits
        // in this buffer, which `pipe` drops when the source breaks. Reading
        // hands each piece to the pipe, which writes it: writing it here as
        // well would send it twice.
        while (up.read() !== null) {
          // The pipe has it.
        }
      });
      up.on('close', () => {
        if (up.complete) {
          return;
        }
        if (res.socket) {
          closeAfterFlush(res.socket);
        } else {
          // Pipelined: the answer before this one still has the connection.
          res.once('socket', (socket: net.Socket) =>
            setImmediate(() => closeAfterFlush(socket)),
          );
        }
      });
      up.pipe(res);
    };
    const onError = (err: NodeJS.ErrnoException) => {
      log(
        `${toGateway ? 'gateway' : host} ${req.method} ${path} failed ${err.code ?? 'error'}`,
      );
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'api_error',
              message: toGateway
                ? 'aipp proxy: the aipp gateway is not answering'
                : `aipp proxy: ${host} could not be reached`,
            },
          }),
        );
      } else {
        res.destroy();
      }
    };
    let up: http.ClientRequest;
    if (toGateway) {
      // The gateway sees the request as Claude Code would send it with
      // ANTHROPIC_BASE_URL: same path, headers and body.
      const headers: http.OutgoingHttpHeaders = { ...req.headers };
      delete headers['proxy-authorization'];
      headers.host = gateway.host;
      if (options.gatewayToken) {
        headers['x-aipp-token'] = options.gatewayToken;
      }
      // A key the client sent itself (a project's own) wins.
      if (options.clientKey && headers['x-aipp-key'] === undefined) {
        headers['x-aipp-key'] = options.clientKey;
      }
      up = http.request(
        {
          host: gateway.hostname,
          port: gateway.port || 80,
          method: req.method,
          path: req.url,
          headers,
        },
        onResponse,
      );
    } else {
      up = https.request(
        {
          host: options.upstream?.host ?? host,
          servername: host,
          port: options.upstream?.port ?? 443,
          method: req.method,
          path: req.url,
          headers: anthropicHeaders(req.headers),
          ...(options.upstream?.ca ? { ca: options.upstream.ca } : {}),
        },
        onResponse,
      );
    }
    up.on('error', onError);
    req.on('error', () => up.destroy());
    // Cancellation (Task 94): when Claude Code hangs up before the response
    // is complete (Esc mid-stream), drop the upstream request too. Without
    // this the gateway never learns the client left and the model keeps
    // generating, and billing, to the end.
    res.on('close', () => {
      if (!res.writableEnded) {
        up.destroy();
      }
    });
    req.pipe(up);
  }

  /** Splice an upgrade (WebSocket) straight through to Anthropic. */
  function spliceUpgrade(
    host: string,
    req: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer,
  ): void {
    const path = (req.url ?? '/').split('?')[0];
    const up = tls.connect({
      host: options.upstream?.host ?? host,
      port: options.upstream?.port ?? 443,
      servername: host,
      ALPNProtocols: ['http/1.1'],
      ...(options.upstream?.ca ? { ca: options.upstream.ca } : {}),
    });
    up.on('secureConnect', () => {
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i].toLowerCase();
        if (!DROP_TO_ANTHROPIC.has(name) && !name.startsWith('x-aipp-')) {
          raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        }
      }
      up.write(`${raw}\r\n`);
      if (head.length > 0) {
        up.write(head);
      }
      up.pipe(socket);
      socket.pipe(up);
      log(`${host} UPGRADE ${path} spliced`);
    });
    up.on('error', (err: NodeJS.ErrnoException) => {
      log(`${host} UPGRADE ${path} failed ${err.code ?? 'error'}`);
      socket.destroy();
    });
    socket.on('error', () => up.destroy());
  }

  // Requests decrypted from intercepted connections, one server per host.
  const inner = new Map<string, http.Server>();
  for (const host of intercept) {
    const server = http.createServer((req, res) => relay(host, req, res));
    server.on('upgrade', (req, socket, head) =>
      spliceUpgrade(host, req, socket as net.Socket, head),
    );
    server.on('clientError', (_err, socket) => socket.destroy());
    inner.set(host, server);
  }

  const tunnels = new Set<net.Socket>();
  /** Answer a CONNECT that is not served, and let the connection go. */
  const refuse = (client: net.Socket, status: string, extra = ''): void => {
    client.end(`HTTP/1.1 ${status}\r\n${extra}Content-Length: 0\r\n\r\n`);
    // A client that keeps its side open would hold the socket (Task 145).
    // Not at once: closing on unread bytes can cost it the answer.
    setTimeout(() => client.destroy(), REFUSED_LINGER_MS).unref();
  };
  const outer = http.createServer((_req, res) => {
    // Plain-HTTP proxying is not offered; Claude Code only uses CONNECT.
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('aipp proxy: only CONNECT is supported\n');
  });
  outer.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  outer.on('clientError', (_err, socket) => socket.destroy());
  outer.on('connect', (req, client: net.Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    tunnels.add(client);
    client.on('close', () => tunnels.delete(client));
    const auth = String(req.headers['proxy-authorization'] ?? '');
    const target = req.url ?? '';
    if (!timingSafeEqualStr(auth, expected)) {
      log(`CONNECT ${target} refused 407`);
      // `Connection: close` matters: libcurl (git, curl) first probes
      // without credentials, and without this header it retries the
      // CONNECT on the socket we are closing ("Proxy CONNECT aborted").
      refuse(
        client,
        '407 Proxy Authentication Required',
        'Proxy-Authenticate: Basic realm="aipp"\r\n' +
          'Connection: close\r\nProxy-Connection: close\r\n',
      );
      return;
    }
    const sep = target.lastIndexOf(':');
    const host = sep > 0 ? target.slice(0, sep) : target;
    const port = Number(sep > 0 ? target.slice(sep + 1) : 443);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      refuse(client, '400 Bad Request');
      return;
    }
    const server = port === 443 ? inner.get(host) : undefined;
    const context = server ? contextFor(host) : undefined;
    if (server && context) {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const secure = new tls.TLSSocket(client, {
        isServer: true,
        secureContext: context,
        ALPNProtocols: ['http/1.1'],
      });
      secure.on('error', () => secure.destroy());
      if (head.length > 0) {
        client.unshift(head);
      }
      server.emit('connection', secure);
      return;
    }
    if (options.refusePrivateTunnels && isBlockedAddress(host)) {
      log(`CONNECT ${host}:${port} refused 403 (private address)`);
      refuse(client, '403 Forbidden');
      return;
    }
    let spliced = false;
    const upstream = net.connect(
      {
        port,
        host,
        // A name that resolves to a private address is refused as well.
        ...(options.refusePrivateTunnels
          ? { lookup: guardedLookup as unknown as net.LookupFunction }
          : {}),
      },
      () => {
        spliced = true;
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(client);
        client.pipe(upstream);
      },
    );
    upstream.on('error', (err: NodeJS.ErrnoException) => {
      const refused = err instanceof EgressBlockedError;
      log(
        refused
          ? `CONNECT ${host}:${port} refused 403 (private address)`
          : `CONNECT ${host}:${port} failed ${err.code ?? 'error'}`,
      );
      if (spliced) {
        // The bytes are the client's own conversation now (Task 145): an HTTP
        // answer written into it would corrupt it.
        closeAfterFlush(client);
      } else if (client.writable) {
        refuse(client, refused ? '403 Forbidden' : '502 Bad Gateway');
      }
    });
    client.on('close', () => upstream.destroy());
  });

  return {
    listen: () =>
      new Promise((resolve, reject) => {
        outer.once('error', reject);
        outer.listen(options.port, options.host, () => {
          const a = outer.address() as AddressInfo;
          resolve({ host: a.address, port: a.port });
        });
      }),
    stopAccepting: () => {
      void closeListener();
    },
    activeRequests: () => active,
    whenIdle: () =>
      active === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            idleWaiters.push(resolve);
          }),
    close: () =>
      new Promise((resolve) => {
        for (const s of tunnels) {
          s.destroy();
        }
        // And those that never asked for anything (Task 145): one silent
        // connection kept the listener, and so the whole stop, waiting.
        outer.closeAllConnections();
        for (const s of inner.values()) {
          s.close();
        }
        // Resolves once the last connection is gone, also when the
        // listener was already closed by stopAccepting.
        void closeListener().then(resolve);
      }),
  };
}
