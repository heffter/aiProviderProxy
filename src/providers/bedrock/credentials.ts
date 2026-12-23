/**
 * Where the gateway finds AWS credentials for Bedrock (Task 107).
 *
 * By reference only: the config never holds a key. In this order:
 *
 * 1. A Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`, sent as a bearer
 *    token. No signing.
 * 2. `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (and
 *    `AWS_SESSION_TOKEN`) in the environment, used to sign with SigV4.
 * 3. A profile of the shared credentials file: `providers.bedrock.profile`,
 *    else `AWS_PROFILE`, else `default`; the file is
 *    `AWS_SHARED_CREDENTIALS_FILE`, else `~/.aws/credentials`.
 *
 * Not supported, and said so in the error: profiles that only exist in
 * `~/.aws/config` (SSO, `role_arn`, `credential_process`), the instance
 * metadata service and web identity. Tools that produce temporary keys for
 * those (`aws configure export-credentials`, `aws-vault`) can write them to
 * the environment or the credentials file, which is re-read when it changes.
 */

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CredentialUnavailableError } from '../errors.js';
import type { AwsCredentials } from './sigv4.js';

/** The env var holding a Bedrock API key (the AWS SDK's own name). */
export const BEDROCK_KEY_ENV = 'AWS_BEARER_TOKEN_BEDROCK';

/** What a request to Bedrock is authenticated with. */
export type BedrockCredential =
  | { kind: 'bearer'; token: string }
  | { kind: 'sigv4'; credentials: AwsCredentials; source: string };

/** Inputs of {@link resolveBedrockCredential}. */
export interface BedrockCredentialOptions {
  env?: NodeJS.ProcessEnv;
  /** `providers.bedrock.profile`. */
  profile?: string;
  /** The user's home directory; injectable for tests. */
  home?: string;
}

/**
 * The home directory an environment implies: `USERPROFILE` or `HOME`, as
 * the AWS SDK reads it. The operating system's own answer is used only
 * with the real process environment, so a caller that passes its own
 * environment (a test, an embedding) never reads the real user's files.
 */
export function homeOf(env: NodeJS.ProcessEnv): string | undefined {
  return (
    env.USERPROFILE || env.HOME || (env === process.env ? homedir() : undefined)
  );
}

/** The shared credentials file in effect; undefined when there is no home. */
export function sharedCredentialsFile(
  env: NodeJS.ProcessEnv,
  home: string | undefined = homeOf(env),
): string | undefined {
  return (
    env.AWS_SHARED_CREDENTIALS_FILE ||
    (home ? join(home, '.aws', 'credentials') : undefined)
  );
}

/**
 * Parse the shared credentials file: INI sections named by profile, with
 * `key = value` lines; `#` and `;` start a comment line.
 */
export function parseSharedCredentials(
  text: string,
): Record<string, Record<string, string>> {
  const profiles: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const section = /^\[\s*(?:profile\s+)?([^\]]+?)\s*\]$/.exec(line);
    if (section) {
      current = profiles[section[1]] ??= {};
      continue;
    }
    const eq = line.indexOf('=');
    if (current && eq > 0) {
      current[line.slice(0, eq).trim().toLowerCase()] = line
        .slice(eq + 1)
        .trim();
    }
  }
  return profiles;
}

interface FileCache {
  file: string;
  mtimeMs: number;
  profiles: Record<string, Record<string, string>>;
}

/**
 * A credential source that reads the environment each time and the shared
 * file only when its modification time changed, so keys rotated by another
 * tool are picked up without a restart and a request costs one `stat`.
 */
export function createBedrockCredentialSource(
  options: BedrockCredentialOptions = {},
): { resolve(): BedrockCredential; available(): boolean } {
  const env = options.env ?? process.env;
  let cache: FileCache | undefined;

  const readProfiles = (
    file: string,
  ): Record<string, Record<string, string>> | undefined => {
    try {
      const { mtimeMs } = statSync(file);
      if (!cache || cache.file !== file || cache.mtimeMs !== mtimeMs) {
        cache = {
          file,
          mtimeMs,
          profiles: parseSharedCredentials(readFileSync(file, 'utf8')),
        };
      }
      return cache.profiles;
    } catch {
      return undefined;
    }
  };

  const resolve = (): BedrockCredential => {
    const bearer = env[BEDROCK_KEY_ENV];
    if (bearer) {
      return { kind: 'bearer', token: bearer };
    }
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
      return {
        kind: 'sigv4',
        source: 'environment',
        credentials: {
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          ...(env.AWS_SESSION_TOKEN
            ? { sessionToken: env.AWS_SESSION_TOKEN }
            : {}),
        },
      };
    }
    const profile = options.profile ?? env.AWS_PROFILE ?? 'default';
    const file = sharedCredentialsFile(env, options.home);
    const entry = file ? readProfiles(file)?.[profile] : undefined;
    if (entry?.aws_access_key_id && entry.aws_secret_access_key) {
      return {
        kind: 'sigv4',
        source: `profile ${profile}`,
        credentials: {
          accessKeyId: entry.aws_access_key_id,
          secretAccessKey: entry.aws_secret_access_key,
          ...(entry.aws_session_token
            ? { sessionToken: entry.aws_session_token }
            : {}),
        },
      };
    }
    throw new CredentialUnavailableError(
      `No AWS credential for Amazon Bedrock: ${BEDROCK_KEY_ENV} is not set, ` +
        `AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are not set, and ` +
        `profile "${profile}" has no access key in ${file ?? 'a credentials file (no home directory)'}. SSO, assumed-role ` +
        `and credential_process profiles are not read; export their ` +
        `temporary keys to the environment or the credentials file.`,
    );
  };

  return {
    resolve,
    available: () => {
      try {
        resolve();
        return true;
      } catch {
        return false;
      }
    },
  };
}
