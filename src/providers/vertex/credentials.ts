/**
 * Google access tokens for Vertex AI, without the Google SDK (Task 107).
 *
 * By reference only: the config names a credentials file, never a key. The
 * file is the one Google's own tools write and read ("Application Default
 * Credentials"):
 *
 * 1. `providers.vertex.credentialsFile`, else
 * 2. `GOOGLE_APPLICATION_CREDENTIALS`, else
 * 3. the file `gcloud auth application-default login` writes
 *    (`%APPDATA%\gcloud\application_default_credentials.json` on Windows,
 *    `~/.config/gcloud/application_default_credentials.json` elsewhere).
 *
 * Two kinds of file are understood:
 *
 * - `service_account`: a signed JWT (RS256) is exchanged for a token
 *   (RFC 7523, the "JWT bearer" grant).
 * - `authorized_user`: the stored refresh token is exchanged for a token.
 *
 * Not supported, and said so in the error: external accounts (workload
 * identity federation), impersonated service accounts and the metadata
 * server.
 *
 * The token endpoint is fixed. A `token_uri` in the file is not followed:
 * a tampered file must not be able to send a signed assertion, or a refresh
 * token and client secret, to another host.
 */

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CredentialUnavailableError } from '../errors.js';
import type { Transport } from '../types.js';

/** Google's OAuth 2.0 token endpoint. */
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** The scope Vertex AI calls need. */
export const CLOUD_PLATFORM_SCOPE =
  'https://www.googleapis.com/auth/cloud-platform';

/** Lifetime asked for a service-account assertion, seconds (Google's maximum). */
const ASSERTION_LIFETIME_S = 3600;

/**
 * A cached token is replaced this long before it expires, so a request
 * that starts now does not arrive with an expired token.
 */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Stands in for the home directory of an injected environment that names
 * none: a relative path that does not exist, so nothing is found there and
 * the real user's files are never read.
 */
const NO_HOME = 'no-home-directory';

/** Inputs of {@link createGoogleTokenSource}. */
export interface GoogleTokenSourceOptions {
  env?: NodeJS.ProcessEnv;
  /** `providers.vertex.credentialsFile`. */
  credentialsFile?: string;
  /** The user's home directory; injectable for tests. */
  home?: string;
  now?: () => number;
  /** The platform, for the default file location; injectable for tests. */
  platform?: NodeJS.Platform;
}

/** A source of access tokens with a cache. */
export interface GoogleTokenSource {
  /** A valid access token, fetched through `transport` when needed. */
  token(transport: Transport, signal?: AbortSignal): Promise<string>;
  /** Whether a credentials file of a supported kind exists. */
  available(): boolean;
  /** The `project_id` (or `quota_project_id`) of the file, if it has one. */
  projectId(): string | undefined;
  /** The file in effect. */
  file(): string;
}

/** The credentials file in effect. */
export function googleCredentialsFile(
  options: GoogleTokenSourceOptions = {},
): string {
  const env = options.env ?? process.env;
  if (options.credentialsFile) {
    return options.credentialsFile;
  }
  if (env.GOOGLE_APPLICATION_CREDENTIALS) {
    return env.GOOGLE_APPLICATION_CREDENTIALS;
  }
  // The real home only with the real environment; see homeOf().
  const home =
    options.home ??
    (env.USERPROFILE ||
      env.HOME ||
      (env === process.env ? homedir() : NO_HOME));
  const name = 'application_default_credentials.json';
  return (options.platform ?? process.platform) === 'win32'
    ? join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'gcloud', name)
    : join(env.CLOUDSDK_CONFIG ?? join(home, '.config', 'gcloud'), name);
}

interface ServiceAccountFile {
  type: 'service_account';
  client_email: string;
  private_key: string;
  private_key_id?: string;
  project_id?: string;
}

interface AuthorizedUserFile {
  type: 'authorized_user';
  client_id: string;
  client_secret: string;
  refresh_token: string;
  quota_project_id?: string;
}

type CredentialsFile = ServiceAccountFile | AuthorizedUserFile;

const isString = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0;

function readCredentials(file: string): CredentialsFile {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (cause) {
    throw new CredentialUnavailableError(
      `No Google credential for Vertex AI: cannot read ${file}. Set ` +
        `providers.vertex.credentialsFile or GOOGLE_APPLICATION_CREDENTIALS, ` +
        `or run "gcloud auth application-default login".`,
      { cause },
    );
  }
  if (
    parsed.type === 'service_account' &&
    isString(parsed.client_email) &&
    isString(parsed.private_key)
  ) {
    return parsed as unknown as ServiceAccountFile;
  }
  if (
    parsed.type === 'authorized_user' &&
    isString(parsed.client_id) &&
    isString(parsed.client_secret) &&
    isString(parsed.refresh_token)
  ) {
    return parsed as unknown as AuthorizedUserFile;
  }
  throw new CredentialUnavailableError(
    `No Google credential for Vertex AI: ${file} is of type ` +
      `"${String(parsed.type)}", or lacks its fields. Only service_account ` +
      `and authorized_user files are read; external-account and ` +
      `impersonation files are not.`,
  );
}

const base64url = (data: string | Buffer): string =>
  Buffer.from(data).toString('base64url');

/**
 * The signed assertion a service account exchanges for a token. Exported
 * for the test that verifies it with the public key.
 */
export function serviceAccountAssertion(
  account: Pick<
    ServiceAccountFile,
    'client_email' | 'private_key' | 'private_key_id'
  >,
  nowMs: number,
): string {
  const iat = Math.floor(nowMs / 1000);
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(account.private_key_id ? { kid: account.private_key_id } : {}),
  };
  const claims = {
    iss: account.client_email,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat,
    exp: iat + ASSERTION_LIFETIME_S,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(
    JSON.stringify(claims),
  )}`;
  let signature: Buffer;
  try {
    signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(account.private_key);
  } catch (cause) {
    throw new CredentialUnavailableError(
      'No Google credential for Vertex AI: the private key of the service ' +
        'account file cannot sign.',
      { cause },
    );
  }
  return `${unsigned}.${base64url(signature)}`;
}

/** How long the token endpoint may take, ms. */
const TOKEN_FETCH_TIMEOUT_MS = 30_000;

/** `shared`, or a failure as soon as this caller's signal aborts. */
function unlessAborted(
  shared: Promise<string>,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (!signal) {
    return shared;
  }
  return new Promise((resolve, reject) => {
    const abort = (): void =>
      reject(
        new CredentialUnavailableError(
          'No Google credential for Vertex AI: the request ended before the ' +
            'token came.',
          { cause: signal.reason },
        ),
      );
    signal.addEventListener('abort', abort, { once: true });
    shared
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) {
      abort();
    }
  });
}

/** Build a token source. Nothing is read or fetched until it is used. */
export function createGoogleTokenSource(
  options: GoogleTokenSourceOptions = {},
): GoogleTokenSource {
  const now = options.now ?? Date.now;
  const file = (): string => googleCredentialsFile(options);
  let cached: { token: string; expiresAt: number; file: string } | undefined;
  let pending: Promise<string> | undefined;

  const fetchToken = async (transport: Transport): Promise<string> => {
    const path = file();
    const credentials = readCredentials(path);
    const form =
      credentials.type === 'service_account'
        ? new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: serviceAccountAssertion(credentials, now()),
          })
        : new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: credentials.client_id,
            client_secret: credentials.client_secret,
            refresh_token: credentials.refresh_token,
          });
    let response;
    try {
      response = await transport(
        {
          url: GOOGLE_TOKEN_URL,
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        },
        { signal: AbortSignal.timeout(TOKEN_FETCH_TIMEOUT_MS) },
      );
    } catch (cause) {
      throw new CredentialUnavailableError(
        'No Google credential for Vertex AI: the token endpoint could not ' +
          'be reached.',
        { cause },
      );
    }
    let body: { access_token?: unknown; expires_in?: unknown; error?: unknown };
    try {
      body = JSON.parse(response.body) as typeof body;
    } catch {
      body = {};
    }
    if (response.status !== 200 || !isString(body.access_token)) {
      // The error code only (for example "invalid_grant"): the description
      // may quote parts of the request.
      const code = isString(body.error) ? ` (${body.error})` : '';
      throw new CredentialUnavailableError(
        `No Google credential for Vertex AI: the token endpoint answered ` +
          `${response.status}${code} for ${path}.`,
      );
    }
    const lifetimeS =
      typeof body.expires_in === 'number' && body.expires_in > 0
        ? body.expires_in
        : ASSERTION_LIFETIME_S;
    cached = {
      token: body.access_token,
      expiresAt: now() + lifetimeS * 1000,
      file: path,
    };
    return body.access_token;
  };

  return {
    file,
    token(transport, signal) {
      if (
        cached &&
        cached.file === file() &&
        cached.expiresAt - now() > TOKEN_REFRESH_MARGIN_MS
      ) {
        return Promise.resolve(cached.token);
      }
      // One fetch at a time: concurrent requests share it. It belongs to none
      // of them, so one that is cancelled only stops waiting (Task 147).
      pending ??= fetchToken(transport).finally(() => {
        pending = undefined;
      });
      return unlessAborted(pending, signal);
    },
    available() {
      try {
        readCredentials(file());
        return true;
      } catch {
        return false;
      }
    },
    projectId() {
      try {
        const c = readCredentials(file());
        return c.type === 'service_account' ? c.project_id : c.quota_project_id;
      } catch {
        return undefined;
      }
    },
  };
}
