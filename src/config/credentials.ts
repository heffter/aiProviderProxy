/**
 * Credential-reference resolution shared by config loading, the gateway and the
 * runtime composition root.
 *
 * Secrets are referenced by environment variable or file ({@link CredentialRef})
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
  // type === 'file'
  const value = readFileSync(ref.path, 'utf8').trim();
  return value.length > 0 ? value : undefined;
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
