/**
 * The gateway's HTTP front (Task 108; moved out of server.ts unchanged).
 *
 * Owns the node:http server: the browser guard, the bounded body intake,
 * the hand-over to the request handler, writing the response (streamed or
 * not), and the orderly stop (Task 105). It knows nothing about routing or
 * providers; it is given the handler.
 */

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Config } from '../config/index.js';
import { anthropicError } from '../protocols/anthropic/index.js';
import { tapExchange } from '../fixtures/gateway-tap.js';
import { isCodexPath } from './codex-passthrough.js';
import { readRequestBody } from './intake.js';
import { MAX_REQUEST_BYTES, type LimitPolicy } from './limits.js';
import { guardRequest } from './request-guard.js';
import type { GatewayRequest, GatewayResponse } from './server.js';
import { UpstreamStreamError } from './stream-failure.js';
import { surfaceErrorBody } from './surface-error.js';

/** What the front needs from the gateway. */
export interface HttpFrontDeps {
  config: Config;
  limits?: LimitPolicy;
  /** Handle one parsed request. */
  handle(request: GatewayRequest): Promise<GatewayResponse>;
  /** Whether these headers pass the gateway's access rule. */
  authorized(headers: Record<string, string>): boolean;
  /** Forward a ChatGPT-login Codex request as raw bytes (Task 47). */
  codexPassthrough(
    req: IncomingMessage,
    res: ServerResponse,
    maxBytes: number,
  ): void;
}

/** The listening HTTP server and its running requests. */
export class HttpFront {
  private server?: Server;
  /** Set once a stop has begun (Task 105): no new requests are taken. */
  private draining = false;
  /** Requests being handled, each until its handler has finished. */
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly deps: HttpFrontDeps) {}

  /** Start a node:http server bound to the configured host/port. */
  async listen(): Promise<{ host: string; port: number }> {
    const { host, port } = this.deps.config.server;
    this.server = createServer((req, res) => {
      // Task 105: a stopping gateway takes no new work. Connections are no
      // longer accepted, but a request can still arrive on one that was kept
      // alive; `connection: close` makes the client open a new one, which
      // reaches the next process.
      if (this.draining) {
        // Counted until it is written out, so the shutdown does not cut
        // the connection under the refusal.
        this.track(new Promise((resolve) => res.once('close', resolve)));
        req.resume();
        res.writeHead(503, {
          'content-type': 'application/json',
          connection: 'close',
          'retry-after': '1',
        });
        res.end(
          JSON.stringify(
            anthropicError('api_error', 'aipp is restarting; retry shortly'),
          ),
        );
        return;
      }
      // Abort the upstream request if the client hangs up before we respond.
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          controller.abort();
        }
        // Task 105: while stopping, a connection whose response is done is
        // closed instead of kept alive. Done here and not when the handler
        // returns: only now has Node attached the next queued response, if
        // there is one, so its connection no longer looks idle.
        if (this.draining) {
          this.server?.closeIdleConnections();
        }
      });
      // Task 93: refuse browser-borne requests (cross-site POST, DNS
      // rebinding) before any body is read or any credential is spent.
      const refusal = guardRequest(
        {
          method: req.method ?? 'GET',
          path: (req.url ?? '/').split('?')[0],
          host: req.headers.host,
          origin: req.headers.origin,
          contentType: req.headers['content-type'],
          fetchSite: headerText(req.headers['sec-fetch-site']),
          fetchMode: headerText(req.headers['sec-fetch-mode']),
          rawRelay: isCodexPath(req.url ?? ''),
        },
        this.deps.config,
      );
      if (refusal) {
        req.resume();
        res.writeHead(refusal.status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(anthropicError('permission_error', refusal.message)),
        );
        return;
      }
      const maxBytes = this.deps.limits?.maxBytes ?? MAX_REQUEST_BYTES;
      // Task 47: a ChatGPT-login Codex's own traffic is forwarded as raw
      // bytes (its bodies are compressed), so it skips the text intake.
      if (isCodexPath(req.url ?? '')) {
        this.track(new Promise((resolve) => res.once('close', resolve)));
        this.deps.codexPassthrough(req, res, maxBytes);
        return;
      }
      // Bounded, Buffer-based intake (Task 27): the cap is enforced while the
      // body streams in, and chunks are decoded once so split multi-byte
      // characters survive.
      // Tracked to its end (Task 105): for a stream that is after the
      // usage event was emitted, which is what a shutdown waits for.
      // A caller without the access token is refused whatever it sends, so
      // its body is thrown away, not held in memory first (Task 142).
      const known = this.deps.authorized(req.headers as Record<string, string>);
      if (!known) {
        req.resume();
      }
      this.track(
        (known
          ? readRequestBody(req, maxBytes, req.headers['content-length'])
          : Promise.resolve({ ok: true as const, body: '' })
        )
          .then((read) => {
            if (!read.ok) {
              rejectOversizedBody(req, res, read.reason);
              return;
            }
            const request = {
              method: req.method ?? 'GET',
              url: req.url ?? '/',
              headers: req.headers as Record<string, string>,
              body: read.body,
              signal: controller.signal,
            };
            return this.deps.handle(request).then((response) =>
              // Fixture recording (subtask 1.3) sits here, at the client
              // boundary, so it observes the exchange the client actually had.
              // It returns the same object untouched unless
              // AIPP_RECORD_FIXTURES is set.
              writeResponse(
                res,
                tapExchange(request, response),
                controller.signal,
              ),
            );
          })
          .catch((cause: unknown) =>
            // The body stream failed, a handler threw, or the response could
            // not be written: answer or close, never leave the client waiting.
            // The query string is left out: it can carry a key (?key=...).
            failResponse(
              res,
              `${req.method ?? 'GET'} ${(req.url ?? '/').split('?')[0]}`,
              cause,
            ),
          ),
      );
    });
    // Task 143: a port in use is this call's error, not an exception that
    // ends the process with its stores open.
    const { server } = this;
    server.maxConnections = this.deps.config.server.maxConnections;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = this.server.address() as AddressInfo | null;
    return { host, port: address?.port ?? port };
  }

  /** Count a request as running until `work` settles. */
  private track(work: Promise<unknown>): void {
    const done = (): void => {
      this.inFlight.delete(tracked);
    };
    const tracked: Promise<void> = work.then(done, done);
    this.inFlight.add(tracked);
  }

  /** How many requests are being handled right now (Task 105). */
  activeRequests(): number {
    return this.inFlight.size;
  }

  /**
   * First step of an orderly stop (Task 105): accept no new connections,
   * refuse new requests on kept-alive ones, close idle connections. Requests
   * already running continue; wait for them with {@link whenIdle}.
   */
  beginShutdown(): void {
    if (this.draining) {
      return;
    }
    this.draining = true;
    this.server?.close();
    this.server?.closeIdleConnections();
  }

  /**
   * Resolves when no request is running. For a streamed request that is
   * after its usage event was handed to the sinks.
   */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight]);
    }
  }

  /**
   * Cut every open connection (Task 105). A running stream is recorded as
   * cancelled, with its usage estimated, exactly as when its client leaves.
   */
  closeConnections(): void {
    this.server?.closeAllConnections();
  }

  close(): void {
    if (!this.draining) {
      this.server?.close();
    }
    this.server = undefined;
  }
}

/**
 * How long a rejected upload may keep streaming (into a discard sink) before
 * its socket is destroyed. Closing the socket while upload bytes are still
 * arriving makes the kernel answer with a TCP reset, and on some stacks
 * (Windows) that reset discards the 413 the client has not read yet; a short
 * lingering close lets the client read the response first.
 */
const OVERSIZE_LINGER_MS = 1000;

/**
 * Answer an oversized request with 413 without buffering the rest of the body
 * (Task 27). The request stream is resumed into a discard sink so the client
 * can finish writing and read the 413; if the upload is still going after
 * {@link OVERSIZE_LINGER_MS} the socket is destroyed.
 */
function rejectOversizedBody(
  req: IncomingMessage,
  res: ServerResponse,
  reason: string,
): void {
  res.on('finish', () => {
    setTimeout(() => {
      if (!req.complete) {
        req.destroy();
      }
    }, OVERSIZE_LINGER_MS).unref();
  });
  // Discard the remaining upload instead of buffering it.
  req.resume();
  res.writeHead(413, { 'content-type': 'application/json' });
  res.end(
    surfaceErrorBody(
      (req.url ?? '').split('?')[0],
      'invalid_request_error',
      reason,
    ),
  );
}

/**
 * Wait for the socket's write buffer to drain, or for the client to hang up.
 *
 * Racing `close` against `drain` matters: a client that disappears mid-stream
 * never drains, so awaiting `drain` alone would hang the handler forever.
 */
function drained(res: ServerResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      res.off('drain', finish);
      res.off('close', finish);
      resolve();
    };
    res.once('drain', finish);
    res.once('close', finish);
  });
}

/**
 * Write a gateway response to the node:http socket (Task 17, subtask 17.2).
 *
 * A buffered response is a single `end()`, exactly as before. A streamed
 * response flushes the headers immediately -- so a streaming client sees the
 * response open before the first token exists -- then writes each chunk the
 * moment it is produced, honouring backpressure so a slow client cannot make
 * the gateway buffer the whole transcript in memory.
 *
 * @param res The node response.
 * @param response The gateway response, buffered or streamed.
 * @param signal Aborted when the client disconnects.
 */
/**
 * Close a stream nobody will read (Task 32.3). An async generator that never
 * started ignores `return()` without running its `finally`, so it is stepped
 * once first; that costs at most one upstream chunk.
 */
async function abandonStream(stream: AsyncIterable<string>): Promise<void> {
  const iterator = stream[Symbol.asyncIterator]();
  try {
    const first = await iterator.next();
    if (!first.done) {
      await iterator.return?.();
    }
  } catch {
    // The upstream failed while being abandoned; nothing is left to release.
  }
}

/** The longest value of a header aipp writes itself. */
const MAX_OWN_HEADER_CHARS = 2048;

/**
 * Headers node:http accepts (Task 142). aipp's own headers repeat names from
 * the request, and one character outside Latin-1 made the whole response
 * fail after the provider had been paid for it.
 */
export function sendableHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      name.toLowerCase().startsWith('x-aipp-')
        ? value.replace(/[^\t\x20-\x7e]/g, '?').slice(0, MAX_OWN_HEADER_CHARS)
        : value,
    ]),
  );
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export async function writeResponse(
  res: ServerResponse,
  response: GatewayResponse,
  signal: AbortSignal,
): Promise<void> {
  if (res.writableEnded || signal.aborted) {
    // Client already gone; nothing to write. A stream must still be closed:
    // its pipeline records the usage event (as client_cancelled) and releases
    // the upstream reader in its `finally`, which only runs once started.
    if (response.stream) {
      await abandonStream(response.stream);
    }
    return;
  }
  // Chunks handed to the socket but not yet written out by it. Only the
  // failure path below needs the count: it must not cut the connection
  // while the error frame is still queued.
  let unflushed = 0;
  let onFlushed: (() => void) | undefined;
  const wrote = (): void => {
    unflushed -= 1;
    if (unflushed === 0) {
      onFlushed?.();
    }
  };
  try {
    res.writeHead(response.status, sendableHeaders(response.headers));
    if (!response.stream) {
      res.end(response.body);
      return;
    }
    res.flushHeaders();
    for await (const chunk of response.stream) {
      if (res.writableEnded || signal.aborted) {
        // Client hung up mid-stream. Leaving the loop closes the iterator,
        // which releases the upstream reader.
        return;
      }
      unflushed += 1;
      if (!res.write(chunk, wrote)) {
        await drained(res);
      }
    }
  } catch (cause) {
    // The upstream stream broke after the status was committed. Nothing can
    // be renegotiated -- post-stream retry is forbidden -- and the surface's
    // error frame has already been written. Ending the body here would send
    // the final chunk marker, which tells the client the response arrived
    // whole; destroying the socket shows it was cut short (Task 104).
    if (cause instanceof UpstreamStreamError) {
      if (unflushed > 0) {
        // Let the error frame reach the client first. `close` covers a
        // client that is already gone.
        await new Promise<void>((resolve) => {
          onFlushed = resolve;
          res.once('close', resolve);
        });
      }
      res.destroy();
      return;
    }
    if (!res.headersSent) {
      // The response could not even start (Task 142): the client gets an
      // error, not an empty 200, and the provider's stream is closed so that
      // its usage is recorded.
      if (response.stream) {
        await abandonStream(response.stream);
      }
      throw cause;
    }
    // Anything else is the client's socket failing: close what is left.
  }
  if (!res.writableEnded) {
    res.end();
  }
}

/**
 * Finish a request whose handler threw or whose body could not be read (Task
 * 84). Before any byte of the response went out, the client gets a complete
 * 500; after that, the socket is destroyed so the client sees the response cut
 * short.
 *
 * `req.destroy()` is not enough: once a request body has been read to the end,
 * node:http no longer treats the request as aborted and leaves the socket
 * open, so the client waits for a response that never comes.
 *
 * @param res The node response.
 * @param context What failed, e.g. `GET /api/summary`, for the log line.
 * @param cause The thrown value.
 * @param warn Where the log line goes; stderr (the gateway's error log) by
 *   default.
 */
export function failResponse(
  res: ServerResponse,
  context: string,
  cause: unknown,
  warn: (message: string) => void = (m) =>
    process.stderr.write(`[gateway] ${m}\n`),
): void {
  warn(
    `${context} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
  if (res.writableEnded) {
    return;
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  try {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        anthropicError(
          'api_error',
          'internal gateway error; see the gateway log',
        ),
      ),
    );
  } catch {
    res.destroy();
  }
}
