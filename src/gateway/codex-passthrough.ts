/**
 * Codex ChatGPT-login pass-through (Task 47, owner Decision 4, 2026-12-12).
 *
 * A Codex signed in with ChatGPT talks to `https://chatgpt.com/backend-api/
 * codex`. `aipp connect codex` points Codex's `openai_base_url` at
 * `<gateway>/backend-api/codex`, and this module forwards that traffic to
 * ChatGPT unchanged: the same bytes (Codex compresses request bodies), the
 * same headers, the client's own credential. aipp reads only the plan's
 * window headers (`x-codex-primary-*`, `x-codex-secondary-*`) for the
 * subscription-window tracker.
 *
 * Boundaries, as for the Claude subscription (D-012, D-021):
 * - the destination is fixed: chatgpt.com, under /backend-api/codex/ only;
 * - the credential is never stored, logged, refreshed or used for anything
 *   but the request that carried it;
 * - nothing is rewritten, retried or sent to another provider.
 *
 * WebSocket upgrades are not proxied; Codex falls back to HTTP (verified
 * with Codex 0.174, 2026-12-12).
 */

import { request as httpsRequest } from 'node:https';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from 'node:http';
import { createHash } from 'node:crypto';
import type {
  WindowReading,
  WindowSnapshot,
} from '../ops/subscription/windows.js';

/** The path prefix Codex uses in ChatGPT mode. */
export const CODEX_PATH_PREFIX = '/backend-api/codex/';
/** The only destination. */
export const CHATGPT_ORIGIN = 'https://chatgpt.com';

/** Headers that belong to one hop and are never forwarded. */
const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'content-length',
  // aipp's own headers never leave the gateway.
  'x-aipp-token',
  'x-aipp-project',
]);

/** Whether a request path is Codex pass-through traffic. */
export function isCodexPath(url: string): boolean {
  return (
    url.startsWith(CODEX_PATH_PREFIX) || url === CODEX_PATH_PREFIX.slice(0, -1)
  );
}

/**
 * The upstream URL for a client path, or undefined when the path would leave
 * /backend-api/codex/ on chatgpt.com (dot segments, encoded slashes, an
 * absolute URL).
 */
export function codexTarget(path: string): URL | undefined {
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    /%2f|%5c|\\/i.test(path)
  ) {
    return undefined;
  }
  let target: URL;
  try {
    target = new URL(path, CHATGPT_ORIGIN);
  } catch {
    return undefined;
  }
  return target.origin === CHATGPT_ORIGIN &&
    // The prefix with its slash, so `/backend-api/codexevil` stays out.
    (target.pathname === CODEX_PATH_PREFIX.slice(0, -1) ||
      target.pathname.startsWith(CODEX_PATH_PREFIX))
    ? target
    : undefined;
}

/** Request headers to send upstream: the client's, minus hop-by-hop ones. */
export function forwardHeaders(
  headers: IncomingHttpHeaders,
  bodyLength: number,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    // aipp's own headers are for the gateway, never for a provider
    // (Task 119).
    if (
      value !== undefined &&
      !HOP_BY_HOP.has(lower) &&
      !lower.startsWith('x-aipp-') &&
      // Nor is an Anthropic credential for chatgpt.com (Task 141).
      !String(value).includes('sk-ant-')
    ) {
      out[name] = value;
    }
  }
  if (bodyLength > 0) {
    out['content-length'] = String(bodyLength);
  }
  return out;
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** A window's label from its length in minutes: 300 is `5h`, 10080 `7d`. */
export function windowLabel(minutes: number): string {
  if (minutes % 1440 === 0) {
    return `${minutes / 1440}d`;
  }
  if (minutes % 60 === 0) {
    return `${minutes / 60}h`;
  }
  return `${minutes}m`;
}

/** A one-way fingerprint of the ChatGPT account id; the id is never stored. */
export function codexAccount(accountId: string): string {
  return createHash('sha256')
    .update(`codex:${accountId}`)
    .digest('hex')
    .slice(0, 16);
}

/** From this use on a window counts as the one that was reached. */
const FULL_WINDOW = 0.98;

/**
 * Parse Codex's plan-window response headers into a snapshot, or undefined
 * when there are none. `primary` and `secondary` are the two windows; their
 * lengths come from `*-window-minutes`.
 */
export function parseCodexHeaders(
  headers: IncomingHttpHeaders,
  account: string,
  now: number,
): WindowSnapshot | undefined {
  const windows: WindowReading[] = [];
  for (const which of ['primary', 'secondary']) {
    const used = Number(first(headers[`x-codex-${which}-used-percent`]));
    const minutes = Number(first(headers[`x-codex-${which}-window-minutes`]));
    if (!Number.isFinite(used) || !Number.isFinite(minutes) || minutes <= 0) {
      continue;
    }
    const resetAt = Number(first(headers[`x-codex-${which}-reset-at`]));
    windows.push({
      window: windowLabel(minutes),
      name: which,
      utilization: Math.max(0, used / 100),
      ...(Number.isFinite(resetAt) && resetAt > 0
        ? { resetsAt: resetAt * 1000 }
        : {}),
    });
  }
  if (windows.length === 0) {
    return undefined;
  }
  const reached = first(headers['x-codex-rate-limit-reached-type']);
  if (reached) {
    // One window is used up, not both (Task 146): the one that is named, else
    // those that are full or nearly. With neither it is another limit, such as
    // the credits of a workspace, and only the plan as a whole is stopped.
    const named = windows.filter((w) => reached.includes(w.name ?? '-'));
    const full = windows.filter((w) => w.utilization >= FULL_WINDOW);
    for (const w of named.length > 0 ? named : full) {
      w.status = 'rejected';
    }
  }
  windows.sort((a, b) => a.window.localeCompare(b.window));
  const limit = first(headers['x-codex-active-limit']);
  return {
    account,
    provider: 'openai',
    observedAt: now,
    ...(reached ? { status: 'rejected' } : {}),
    ...(limit ? { representativeClaim: limit } : {}),
    windows,
  };
}

/** What the pass-through needs from the gateway. */
export interface CodexPassthroughDeps {
  maxBytes: number;
  /** Receives each response's window readings (Task 67 tracker). */
  onWindows?: (snapshot: WindowSnapshot) => void;
  now?: () => number;
  /** Test seam: the upstream request function (node:https by default). */
  requestImpl?: typeof httpsRequest;
}

function reject(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({ error: { type: 'aipp_codex_passthrough', message } }),
  );
}

/**
 * Forward one Codex request to ChatGPT and stream the answer back unchanged.
 * Never throws; a failure answers 4xx/502 and closes cleanly.
 */
export function handleCodexPassthrough(
  req: IncomingMessage,
  res: ServerResponse,
  deps: CodexPassthroughDeps,
): void {
  const target = codexTarget(req.url ?? '');
  if (!target) {
    reject(res, 400, 'path must stay under /backend-api/codex/');
    return;
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > deps.maxBytes) {
    req.resume();
    reject(res, 413, `request body exceeds ${deps.maxBytes} bytes`);
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > deps.maxBytes) {
      tooLarge = true;
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', () => res.destroy());
  req.on('end', () => {
    if (tooLarge) {
      reject(res, 413, `request body exceeds ${deps.maxBytes} bytes`);
      return;
    }
    // Raw bytes, never decoded: Codex sends compressed bodies.
    const body = Buffer.concat(chunks);
    const send = deps.requestImpl ?? httpsRequest;
    const upstream = send(
      target,
      {
        method: req.method ?? 'GET',
        headers: forwardHeaders(req.headers, body.length),
      },
      (up) => {
        const account = first(req.headers['chatgpt-account-id']);
        if (account && deps.onWindows) {
          try {
            const snap = parseCodexHeaders(
              up.headers,
              codexAccount(account),
              (deps.now ?? Date.now)(),
            );
            if (snap) {
              deps.onWindows(snap);
            }
          } catch {
            // Readings are an observation; they never fail the request.
          }
        }
        const headers: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(up.headers)) {
          if (value !== undefined && !HOP_BY_HOP.has(name.toLowerCase())) {
            headers[name] = value;
          }
        }
        res.writeHead(up.statusCode ?? 502, headers);
        up.pipe(res);
        up.on('error', () => res.destroy());
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) {
        reject(res, 502, 'ChatGPT backend unreachable');
      } else {
        res.destroy();
      }
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        upstream.destroy();
      }
    });
    upstream.end(body);
  });
}
