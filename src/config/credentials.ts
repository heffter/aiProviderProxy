/**
 * Credential-reference resolution shared by config loading, the gateway and the
 * runtime composition root.
 *
 * Secrets are referenced by environment variable, file or dotenv entry
 * ({@link CredentialRef})
 * so they do not have to be embedded in the config file. Resolution happens
 * once at startup; callers keep the resolved string in memory only.
 */

import { readFileSync } from 'node:fs';
import type { CredentialRef } from './schema.js';

/**
 * Resolve a {@link CredentialRef} (env var or file) to its secret string.
 * Returns undefined when the ref is absent or resolves to an empty value.
 * A missing file throws (the operator asked for a file that is not there).
 */
export function resolveCredential(
  ref: CredentialRef | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!ref) {
    return undefined;
  }
  if (ref.type === 'env') {
    const value = env[ref.name];
    return value && value.length > 0 ? value : undefined;
  }
  if (ref.type === 'dotenv') {
    // A missing file throws like a file ref; a missing or empty entry is a
    // key not filled in yet.
    const value = parseDotenv(readFileSync(ref.path, 'utf8'))[ref.name];
    return value && value.length > 0 ? value : undefined;
  }
  // type === 'file'
  const value = readFileSync(ref.path, 'utf8').trim();
  return value.length > 0 ? value : undefined;
}

const DOTENV_LINE =
  /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/;

/**
 * Parse dotenv text with the rules Node's `util.parseEnv` and the dotenv
 * package share (Node 18 lacks `parseEnv`): `#` comment lines, an optional
 * `export ` prefix, single, double or backtick quotes, `\n` escapes inside
 * double quotes, and a ` #` comment after an unquoted value. A `#` with no
 * space before it is part of the value. Lines that are not `KEY=VALUE` are
 * skipped; a later duplicate wins.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) {
      continue;
    }
    const m = DOTENV_LINE.exec(line);
    if (!m) {
      continue;
    }
    const [, key, raw] = m;
    const quote = raw[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      const end = raw.indexOf(quote, 1);
      if (end > 0) {
        const inner = raw.slice(1, end);
        out[key] = quote === '"' ? inner.replace(/\\n/g, '\n') : inner;
        continue;
      }
    }
    out[key] = raw.replace(/\s+#.*$/, '').trim();
  }
  return out;
}

/**
 * Resolve a secret that may be given inline (legacy) or as a credential
 * reference. Returns undefined when unset or empty.
 */
export function resolveSecret(
  value: string | CredentialRef | null | undefined,
): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value.length > 0 ? value : undefined;
  }
  return resolveCredential(value);
}
