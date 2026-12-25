/**
 * Central redaction utility (epic AIPP-2, subtask 2.4; FR-CONFIG-006, FR-AUTH-004).
 *
 * The single place that turns config, headers, errors, and arbitrary diagnostic
 * objects into secret-free output. Redaction happens two ways:
 * - by value: known credential shapes (sk-ant-, sk-, Bearer tokens, Google/xAI/
 *   Groq/AWS keys) are replaced wherever they appear in a string;
 * - by key: values under sensitive keys (accessToken, apiKey, authorization,
 *   x-api-key, cookie, credential, password, ...) are dropped entirely.
 *
 * `logger`, the error formatter, `aipp config show`, and DLQ writes must route
 * output through here; an ESLint rule flags direct `JSON.stringify(config)` /
 * `JSON.stringify(headers)` to steer callers to {@link safeStringify}.
 */

/** Replacement for a value dropped by key. */
export const REDACTED = '<redacted>';

/** Replacement for a secret matched by pattern inside a string. */
export const REDACTED_SECRET = '<redacted:secret>';

/** Prefix-anchored credential patterns. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-(?:ant|or|proj|live|test|svcacct|None)-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9]{16,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{8,}=*/g,
  /authorization["']?\s*[:=]\s*["']?bearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  // Elsewhere in lower case it is also an English word: "bearer
  // authentication".
  /bearer\s+(?=\S*\d)[A-Za-z0-9._~+/-]{16,}=*/gi,
  /AIza[0-9A-Za-z_-]{35}/g,
  /xai-[A-Za-z0-9]{16,}/g,
  /gsk_[A-Za-z0-9]{20,}/g,
  /A[KS]IA[0-9A-Z]{16}/g,
  /pplx-[A-Za-z0-9]{16,}/g,
  /ya29\.[A-Za-z0-9._-]{16,}/g,
  // aipp's own local keys, and a password in a URL (Task 147).
  /aippk_[A-Za-z0-9_-]{8,}/g,
  // Not a port with other text after it: `http://host:80;a@b`.
  /(?<=:\/\/[^:@/\s]{0,256}:)(?!\d{1,5}[;&|\\,(){}[\]`])[^@/\s"'<>?#]+(?=@)/g,
];

/** A shorter value is a placeholder, and would match ordinary text. */
const MIN_EXACT_SECRET_CHARS = 8;

/** Keys whose values are dropped regardless of content. */
const SENSITIVE_KEY_RE =
  /(?:access[_-]?token|api[_-]?key|client[_-]?key|secret|password|passwd|authorization|cookie|bearer|credentials?|private[_-]?key|session[_-]?token|x-api-key)/i;

/**
 * Replace every credential-shaped substring in `input`.
 *
 * @param secrets Known secrets, replaced by exact value whatever their shape
 *   (Task 141): several providers' keys have no recognizable prefix.
 */
export function redactString(
  input: string,
  secrets: readonly string[] = [],
): string {
  let out = input;
  for (const secret of secrets) {
    if (secret.length >= MIN_EXACT_SECRET_CHARS) {
      out = out.replaceAll(secret, REDACTED_SECRET);
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, REDACTED_SECRET);
  }
  return out;
}

/**
 * Whether a key can be told from ordinary text (Task 145). A local server's
 * key is often a word, such as `lm-studio` or `not-needed`; taking that out of
 * an answer would change the answer.
 */
function looksRandom(secret: string): boolean {
  return secret.length >= 16 && /\d/.test(secret) && /[a-z]/i.test(secret);
}

/**
 * A text stream without the given secrets (Task 141). A stream that is relayed
 * as it comes can hold an error in which the provider repeats the key it was
 * sent. Text is held back only while it may be the start of a secret, so an
 * answer is not delayed.
 */
export async function* redactStream(
  chunks: AsyncIterable<string>,
  secrets: readonly string[],
): AsyncIterable<string> {
  const known = secrets.filter(looksRandom);
  let held = '';
  for await (const chunk of chunks) {
    let text = held + chunk;
    for (const secret of known) {
      text = text.replaceAll(secret, REDACTED_SECRET);
    }
    let keep = 0;
    for (const secret of known) {
      for (let n = Math.min(secret.length - 1, text.length); n > keep; n -= 1) {
        if (text.endsWith(secret.slice(0, n))) {
          keep = n;
        }
      }
    }
    held = keep > 0 ? text.slice(-keep) : '';
    const ready = keep > 0 ? text.slice(0, -keep) : text;
    if (ready.length > 0) {
      yield ready;
    }
  }
  if (held.length > 0) {
    yield held;
  }
}

/** True if a value under `key` should be dropped wholesale. */
export function isSensitiveKey(key: string): boolean {
  // `credentialMode` says how to sign in, not with what.
  return SENSITIVE_KEY_RE.test(key) && !/mode$/i.test(key);
}

/**
 * Recursively redact a value. Values under a sensitive key are dropped (unless
 * null/undefined, which are kept so "not set" stays distinguishable); strings
 * are pattern-redacted; numbers/booleans and structure are preserved. Idempotent:
 * `redactValue(redactValue(x))` deep-equals `redactValue(x)`.
 */
export function redactValue(value: unknown, key?: string): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (key !== undefined && isSensitiveKey(key)) {
    return REDACTED;
  }
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v, k);
    }
    return out;
  }
  return value;
}

/** Redact then JSON-stringify a value for safe logging/diagnostics. */
export function safeStringify(
  value: unknown,
  space: number | undefined = 2,
): string {
  return JSON.stringify(redactValue(value), null, space);
}

/** Redact an error's message for safe display. */
export function redactError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactString(message);
}

/** Names of query parameters that carry a secret, beside the sensitive keys. */
const SECRET_PARAM_RE = /^(?:key|token|sig|signature|code|auth)$/i;

/** The path of a webhook URL is its secret (Slack, Discord, Teams). */
const WEBHOOK_KEY_RE = /webhook[_-]?url$/i;

function redactWebhook(url: string): string {
  try {
    return `${new URL(url).origin}/${REDACTED}`;
  } catch {
    return REDACTED;
  }
}

/**
 * An address without what signs in with it: everything before the `@`, and the
 * values of secret parameters.
 */
function redactAddress(url: string): string {
  let out = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, `$1${REDACTED}@`);
  if (out === url && (!/^https?:/i.test(url) || !URL.canParse(url))) {
    // A password with a `/` in it: where it ends cannot be told.
    out = url.replace(/^([a-z][a-z0-9+.-]*:\/\/).*@/i, `$1${REDACTED}@`);
  }
  return out.replace(
    /([?&])([^=&#?]+)=([^&#]*)/g,
    (whole, mark: string, name: string) =>
      SECRET_PARAM_RE.test(name) || isSensitiveKey(name)
        ? `${mark}${name}=${REDACTED}`
        : whole,
  );
}

/**
 * Redact the settings, for `aipp config show` (Task 147). Beyond
 * {@link redactValue} this hides what a setting can carry a secret in: addresses,
 * webhook paths and header values. Not for prompts and answers, where the same
 * text is ordinary and must stay as it is.
 */
export function redactSettings(value: unknown): unknown {
  const walk = (v: unknown, key: string, inHeaders: boolean): unknown => {
    if (Array.isArray(v)) {
      return v.map((item) => walk(item, key, inHeaders));
    }
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v).map(([k, item]) => [
          k,
          walk(item, k, inHeaders || /headers$/i.test(k)),
        ]),
      );
    }
    if (typeof v !== 'string') {
      return v;
    }
    if (inHeaders) {
      return REDACTED;
    }
    if (WEBHOOK_KEY_RE.test(key)) {
      return redactWebhook(v);
    }
    return /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(v) ? redactAddress(v) : v;
  };
  return redactValue(walk(value, '', false));
}
