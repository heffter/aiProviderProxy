/**
 * AWS Signature Version 4 for one HTTPS request, without the AWS SDK
 * (Task 107).
 *
 * The signature covers the method, the path, the query, a chosen set of
 * headers and the SHA-256 of the exact body bytes. That is why signing is
 * the last thing done to a request: any later change to the body or to a
 * signed header makes AWS answer 403.
 *
 * The algorithm is the published one ("Create a signed AWS API request" in
 * the IAM user guide) and is tested against AWS's own worked example.
 */

import { createHash, createHmac } from 'node:crypto';

/** Long-term or temporary AWS credentials. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Present for temporary credentials (STS, SSO, an assumed role). */
  sessionToken?: string;
}

/** What is signed. */
export interface SigV4Request {
  method: string;
  /** Absolute URL. Its path must already be encoded as it will be sent. */
  url: string;
  headers: Readonly<Record<string, string>>;
  body?: string;
}

/** Where and when it is signed. */
export interface SigV4Options {
  region: string;
  /** The service's signing name, `bedrock` for Bedrock Runtime. */
  service: string;
  /** Epoch ms; defaults to now. Requests are valid for 5 minutes around it. */
  now?: number;
  /**
   * Whether each path segment is URI-encoded once more for the canonical
   * request. True for every service but S3, and required here: a Bedrock
   * model id contains `:`, which is sent as `%3A` and signed as `%253A`.
   */
  doubleEncodePath?: boolean;
}

const ALGORITHM = 'AWS4-HMAC-SHA256';

const sha256Hex = (data: string): string =>
  createHash('sha256').update(data, 'utf8').digest('hex');

const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest();

/** RFC 3986 encoding as AWS wants it: everything but `A-Za-z0-9-_.~`. */
export function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `20150830T123600Z` and `20150830` for an instant. */
function amzDates(now: number): { stamp: string; day: string } {
  const stamp = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, '');
  return { stamp, day: stamp.slice(0, 8) };
}

function canonicalQuery(params: URLSearchParams): string {
  return [...params.entries()]
    .map(([k, v]) => [awsUriEncode(k), awsUriEncode(v)] as const)
    .sort(([ak, av], [bk, bv]) =>
      ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1,
    )
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/**
 * The key a day's requests to one service in one Region are signed with.
 * Exported for the test against AWS's published value.
 */
export function signingKey(
  secretAccessKey: string,
  day: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/**
 * Sign a request.
 *
 * Every header given is signed, plus `host` and `x-amz-date` (and
 * `x-amz-security-token` for temporary credentials). So a header added
 * after signing is harmless, and a header changed after signing breaks the
 * request: pass exactly the headers that will be sent.
 *
 * @returns The headers to send: the given ones, `x-amz-date`,
 *   `x-amz-content-sha256`, the session token if any, and `authorization`.
 *   `host` is signed but not returned; the HTTP client sets it from the URL.
 */
export function signSigV4(
  request: SigV4Request,
  credentials: AwsCredentials,
  options: SigV4Options,
): Record<string, string> {
  const url = new URL(request.url);
  const { stamp, day } = amzDates(options.now ?? Date.now());
  const payloadHash = sha256Hex(request.body ?? '');

  const sent: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    // Never sign (or forward) a stale signature or a hop-by-hop header.
    if (lower !== 'authorization' && lower !== 'host') {
      sent[lower] = value;
    }
  }
  sent['x-amz-date'] = stamp;
  if (credentials.sessionToken) {
    sent['x-amz-security-token'] = credentials.sessionToken;
  }
  const signed: Record<string, string> = { ...sent, host: url.host };

  const names = Object.keys(signed).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${signed[n].trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = names.join(';');
  const path =
    (options.doubleEncodePath ?? true)
      ? url.pathname
          .split('/')
          .map((segment) => awsUriEncode(segment))
          .join('/')
      : url.pathname;
  const canonicalRequest = [
    request.method.toUpperCase(),
    path === '' ? '/' : path,
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${day}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = [
    ALGORITHM,
    stamp,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const signature = createHmac(
    'sha256',
    signingKey(
      credentials.secretAccessKey,
      day,
      options.region,
      options.service,
    ),
  )
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    ...sent,
    'x-amz-content-sha256': payloadHash,
    authorization:
      `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
