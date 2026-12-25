/**
 * Native route fidelity (Task 35; PRD v2.3 section 6.1).
 *
 * On a native (same-protocol) route the client's request body bytes are
 * forwarded unchanged when the gateway changed nothing in it: unknown fields,
 * key order, whitespace and number spelling all survive. Whether anything
 * changed is decided by comparing the body the adapter serialized with the
 * parsed original, not by a list of known rewrites. Any mutation, declared or
 * not, therefore disables byte preservation, and the changed top-level fields
 * are reported in {@link TRANSFORM_HEADER}. A translated route is always
 * reported as transformed.
 *
 * Upstream error bodies and approved rate-limit headers are relayed on native
 * routes so the client sees what the provider said ({@link relayedHeaders}).
 */

import { redactString } from '../config/redact.js';

/** Response header listing what the gateway changed on the way upstream. */
export const TRANSFORM_HEADER = 'x-aipp-transform';

/**
 * Upstream response headers relayed to the client on native routes: rate-limit
 * state, retry hints and request ids. A fixed allowlist, so nothing else
 * (cookies, internal routing headers) leaks through.
 */
export const RELAYED_HEADER_PREFIXES: readonly string[] = [
  'anthropic-ratelimit-',
  'x-ratelimit-',
];
export const RELAYED_HEADERS: readonly string[] = [
  'retry-after',
  'retry-after-ms',
  'request-id',
  'x-request-id',
  'openai-processing-ms',
];

/** Structural JSON equality: object key order is ignored, array order is not. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a === null ||
    b === null ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return (
      a.length === other.length && a.every((v, i) => jsonEqual(v, other[i]))
    );
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  return (
    keys.length === Object.keys(bo).length &&
    keys.every((k) => Object.hasOwn(bo, k) && jsonEqual(ao[k], bo[k]))
  );
}

function parseOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Where the string that opens at `start` ends: the index of its quote. */
function closingQuote(text: string, start: number): number {
  let at = start;
  for (;;) {
    at = text.indexOf('"', at + 1);
    if (at === -1) {
      return text.length;
    }
    let slashes = 0;
    while (text[at - 1 - slashes] === '\\') {
      slashes += 1;
    }
    if (slashes % 2 === 0) {
      return at;
    }
  }
}

/** Whether a valid JSON object names one of its own fields more than once. */
export function repeatsField(text: string): boolean {
  const seen = new Set<string>();
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
    } else if (ch === '"') {
      const end = closingQuote(text, i);
      if (depth === 1) {
        let next = end + 1;
        while (/\s/.test(text[next] ?? '')) {
          next += 1;
        }
        if (text[next] === ':') {
          // Parsed: `"m\\u006fdel"` is `model` too.
          const name = JSON.parse(text.slice(i, end + 1)) as string;
          if (seen.has(name)) {
            return true;
          }
          seen.add(name);
        }
      }
      i = end;
    }
  }
  return false;
}

/** Why a top-level field changed, when the gateway knows; keyed by field. */
export type TransformCauses = Partial<Record<string, string>>;

/** The outbound body for a native hop and what changed in it. */
export interface NativeBody {
  /** The bytes to send upstream. */
  body: string;
  /** True when {@link body} is the client's original bytes. */
  preserved: boolean;
  /** Changed top-level fields, as `field` or `field(cause)`; empty if preserved. */
  transforms: string[];
}

/**
 * Decide the outbound body of a native hop. `serialized` is what the adapter
 * produced; when it is JSON-equal to `original`, the original bytes are sent
 * instead. Not for a body that names a top-level field twice (Task 142): the
 * gateway checked the last one, and a provider may read the first.
 */
export function nativeBody(
  original: string,
  serialized: string,
  causes: TransformCauses = {},
): NativeBody {
  const before = parseOrUndefined(original);
  const after = parseOrUndefined(serialized);
  if (
    before !== undefined &&
    jsonEqual(before, after) &&
    !repeatsField(original)
  ) {
    return { body: original, preserved: true, transforms: [] };
  }
  return {
    body: serialized,
    preserved: false,
    transforms: changedFields(before, after).map((field) =>
      causes[field] ? `${field}(${causes[field]})` : field,
    ),
  };
}

/** Top-level fields that differ between two bodies, sorted. */
function changedFields(before: unknown, after: unknown): string[] {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(before) || !isObject(after)) {
    return ['body'];
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => !jsonEqual(before[k], after[k])).sort();
}

/** The transform entry for a translated (cross-protocol) route. */
export function protocolTransform(from: string, to: string): string {
  return `protocol(${from}->${to})`;
}

/** Set {@link TRANSFORM_HEADER} when anything was transformed. */
export function applyTransformHeader(
  headers: Record<string, string>,
  transforms: readonly string[],
): void {
  if (transforms.length > 0) {
    headers[TRANSFORM_HEADER] = transforms.join(', ');
  }
}

/** The allowlisted upstream headers to relay to the client. */
export function relayedHeaders(
  upstream: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(upstream)) {
    const key = name.toLowerCase();
    if (
      RELAYED_HEADERS.includes(key) ||
      RELAYED_HEADER_PREFIXES.some((p) => key.startsWith(p))
    ) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The content type of a relayed error body. An error status is always read
 * fully, never streamed, so an event-stream label is not relayed: JSON is
 * labelled as JSON, anything else keeps the upstream type or plain text.
 */
function errorContentType(
  upstream: Record<string, string>,
  body: string,
): string {
  if (parseOrUndefined(body) !== undefined) {
    return 'application/json';
  }
  const declared = Object.entries(upstream).find(
    ([k]) => k.toLowerCase() === 'content-type',
  )?.[1];
  return declared && !declared.includes('text/event-stream')
    ? declared
    : 'text/plain';
}

/**
 * The client response for an upstream error on a native route: the
 * provider's own status and body with the relayed headers, instead of a
 * gateway envelope. The body passes through the central secret redaction: a
 * provider may echo the credential it was sent, and on a configured-key route
 * that is the operator's key, which the client must never see.
 *
 * @param secrets The credentials this hop sent, redacted by exact value.
 */
export function relayUpstreamError(
  upstream: { status: number; headers: Record<string, string>; body: string },
  transforms: readonly string[],
  secrets: readonly string[] = [],
): { status: number; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = {
    ...relayedHeaders(upstream.headers),
    'content-type': errorContentType(upstream.headers, upstream.body),
  };
  applyTransformHeader(headers, transforms);
  return {
    status: upstream.status,
    headers,
    body: redactString(upstream.body, secrets),
  };
}

/** Longest upstream message a translated error carries (Task 54.6). */
const TRANSLATED_ERROR_MESSAGE_MAX = 500;

/**
 * The client-facing message for an upstream error on a translated route
 * (Task 54.6). The body cannot be relayed as is (the client speaks another
 * protocol), but the provider's own message tells the user what went wrong,
 * such as a deprecated model or a prompt that is too long. Secrets are
 * redacted, as on the native relay: a provider may echo the key it was sent.
 *
 * @param upstream The upstream status and raw body.
 * @param secrets The credentials this hop sent, redacted by exact value.
 * @returns `Upstream error <status>`, plus the provider's message if any.
 */
export function translatedUpstreamErrorMessage(
  upstream: { status: number; body: string },
  secrets: readonly string[] = [],
): string {
  const base = `Upstream error ${upstream.status}`;
  let message: unknown;
  try {
    const parsed = JSON.parse(upstream.body) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    message =
      typeof parsed.error === 'object' && parsed.error !== null
        ? parsed.error.message
        : (parsed.error ?? parsed.message);
  } catch {
    return base;
  }
  if (typeof message !== 'string' || message.trim().length === 0) {
    return base;
  }
  return `${base}: ${redactString(message.trim(), secrets).slice(0, TRANSLATED_ERROR_MESSAGE_MAX)}`;
}
