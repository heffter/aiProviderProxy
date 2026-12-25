/**
 * Claude on Vertex AI: the request and the Google token (Task 107).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGoogleTokenSource,
  createVertexAdapter,
  GOOGLE_TOKEN_URL,
  googleCredentialsFile,
  serviceAccountAssertion,
  vertexHost,
} from '../../../src/providers/vertex/index.js';
import type {
  CanonicalProviderRequest,
  Transport,
  TransportRequest,
} from '../../../src/providers/types.js';

let dir: string;
let serviceAccountFile: string;
let userFile: string;
let publicKey: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-gcp-'));
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  publicKey = pair.publicKey;
  serviceAccountFile = join(dir, 'sa.json');
  writeFileSync(
    serviceAccountFile,
    JSON.stringify({
      type: 'service_account',
      project_id: 'my-project-123',
      private_key_id: 'kid-1',
      private_key: pair.privateKey,
      client_email: 'aipp@my-project-123.iam.gserviceaccount.com',
      // A tampered file must not redirect the exchange.
      token_uri: 'https://attacker.example/token',
    }),
  );
  userFile = join(dir, 'user.json');
  writeFileSync(
    userFile,
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'client-id.apps.googleusercontent.com',
      client_secret: 'client-secret-value',
      refresh_token: 'refresh-token-value',
      quota_project_id: 'quota-project-1',
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A token endpoint that counts its calls and records the requests. */
function tokenEndpoint(
  answer: () => { status: number; body: string } = () => ({
    status: 200,
    body: JSON.stringify({ access_token: 'ya29.token-1', expires_in: 3600 }),
  }),
) {
  const requests: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    requests.push(req);
    return { headers: {}, ...answer() };
  };
  return { transport, requests };
}

function request(
  over: Partial<CanonicalProviderRequest> = {},
): CanonicalProviderRequest {
  return {
    model: 'claude-sonnet-5-5',
    stream: false,
    upstreamProtocol: 'anthropic',
    headers: {
      authorization: 'Bearer sk-ant-oat01-client-subscription',
      'x-api-key': 'sk-ant-api03-client',
      'anthropic-beta': 'oauth-2025-04-20,context-1m-2025-08-07,a-b',
    },
    body: {
      model: 'claude-sonnet-5-5',
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    },
    ...over,
  };
}

describe('vertexHost', () => {
  it('names the host of each kind of location', () => {
    expect(vertexHost('global')).toBe('aiplatform.googleapis.com');
    expect(vertexHost('us')).toBe('aiplatform.us.rep.googleapis.com');
    expect(vertexHost('eu')).toBe('aiplatform.eu.rep.googleapis.com');
    expect(vertexHost('us-east5')).toBe('us-east5-aiplatform.googleapis.com');
    expect(vertexHost('europe-west1')).toBe(
      'europe-west1-aiplatform.googleapis.com',
    );
  });

  it('refuses a location that could change the host', () => {
    expect(() => vertexHost('evil.example/x')).toThrow(/Invalid Vertex/);
    expect(() => vertexHost('')).toThrow(/Invalid Vertex/);
  });
});

describe('the rawPredict request', () => {
  const adapter = () =>
    createVertexAdapter({
      env: {},
      project: 'my-project-123',
      credentialsFile: serviceAccountFile,
    });

  it('puts project, location and model in the URL and the version in the body', () => {
    const out = adapter().serializeRequest(request());
    expect(out.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/my-project-123/' +
        'locations/global/publishers/anthropic/models/claude-sonnet-5-5:rawPredict',
    );
    expect(JSON.parse(out.body ?? '')).toEqual({
      anthropic_version: 'vertex-2023-10-16',
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('streams through streamRawPredict and keeps stream in the body', () => {
    const out = adapter().serializeRequest(
      request({
        stream: true,
        body: { ...request().body, stream: true },
      }),
    );
    expect(out.url.endsWith(':streamRawPredict')).toBe(true);
    expect(JSON.parse(out.body ?? '').stream).toBe(true);
  });

  it('sends only the forwarded betas of the client headers', () => {
    const out = adapter().serializeRequest(request());
    expect(out.headers).toEqual({
      'content-type': 'application/json',
      'anthropic-beta': 'context-1m-2025-08-07,a-b',
    });
  });

  it('uses the configured location, or CLOUD_ML_REGION', () => {
    const eu = createVertexAdapter({
      env: {},
      project: 'my-project-123',
      location: 'eu',
    }).serializeRequest(request());
    expect(eu.url).toContain(
      'https://aiplatform.eu.rep.googleapis.com/v1/projects/my-project-123/locations/eu/',
    );
    const fromEnv = createVertexAdapter({
      env: {
        CLOUD_ML_REGION: 'us-east5',
        GOOGLE_CLOUD_PROJECT: 'env-project-1',
      },
    }).serializeRequest(request());
    expect(fromEnv.url).toContain(
      'https://us-east5-aiplatform.googleapis.com/v1/projects/env-project-1/locations/us-east5/',
    );
    // An env value that is not a location is ignored, not put in a host.
    const bad = createVertexAdapter({
      env: {
        CLOUD_ML_REGION: 'x.evil.example',
        GOOGLE_CLOUD_PROJECT: 'env-project-1',
      },
    }).serializeRequest(request());
    expect(bad.url).toContain('https://aiplatform.googleapis.com/');
  });

  it('takes the project from the credentials file when nothing names one', () => {
    const out = createVertexAdapter({
      env: {},
      credentialsFile: serviceAccountFile,
    }).serializeRequest(request());
    expect(out.url).toContain('/projects/my-project-123/');
  });

  it('refuses to build a request without a project', () => {
    const adapter = createVertexAdapter({
      env: {},
      credentialsFile: join(dir, 'missing.json'),
    });
    expect(() => adapter.serializeRequest(request())).toThrow(
      /No Google Cloud project/,
    );
    expect(adapter.hasCredential()).toBe(false);
  });

  it('adds the Google token and never a client credential', async () => {
    const a = adapter();
    const endpoint = tokenEndpoint();
    const out = await a.authorize!(a.serializeRequest(request()), endpoint);
    expect(out.headers.authorization).toBe('Bearer ya29.token-1');
    const all = `${out.url} ${Object.entries(out.headers).flat().join(' ')} ${out.body}`;
    expect(all).not.toContain('sk-ant-');
    expect(all).not.toContain('oauth-2025-04-20');
    expect(a.hasCredential()).toBe(true);
    await expect(a.healthCheck(endpoint.transport)).resolves.toBe(true);
  });

  it('classifies by status, whatever Google put in the body', () => {
    const a = adapter();
    expect(
      a.classifyError({
        status: 429,
        body: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
      }),
    ).toBe('provider_rate_limited');
    expect(a.classifyError({ status: 403, body: '{}' })).toBe(
      'provider_auth_error',
    );
  });
});

describe('the service account exchange', () => {
  it('signs an assertion Google can verify', () => {
    const now = Date.UTC(2026, 11, 23, 8, 0, 0);
    const account = JSON.parse(readFileSync(serviceAccountFile, 'utf8')) as {
      client_email: string;
      private_key: string;
      private_key_id: string;
    };
    const jwt = serviceAccountAssertion(account, now);
    const [header, claims, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'kid-1',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iss: 'aipp@my-project-123.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now / 1000,
      exp: now / 1000 + 3600,
    });
    expect(
      createVerify('RSA-SHA256')
        .update(`${header}.${claims}`)
        .verify(publicKey, Buffer.from(signature, 'base64url')),
    ).toBe(true);
  });

  it('posts the assertion to the fixed endpoint, not the one in the file', async () => {
    const endpoint = tokenEndpoint();
    const source = createGoogleTokenSource({
      env: {},
      credentialsFile: serviceAccountFile,
    });
    await expect(source.token(endpoint.transport)).resolves.toBe(
      'ya29.token-1',
    );
    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0].url).toBe(GOOGLE_TOKEN_URL);
    expect(endpoint.requests[0].url).not.toContain('attacker');
    const form = new URLSearchParams(endpoint.requests[0].body);
    expect(form.get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    );
    expect(form.get('assertion')?.split('.')).toHaveLength(3);
    expect(source.projectId()).toBe('my-project-123');
  });

  it('reports a key that cannot sign as a missing credential', () => {
    expect(() =>
      serviceAccountAssertion(
        { client_email: 'a@b', private_key: 'not a key' },
        0,
      ),
    ).toThrow(/cannot sign/);
  });
});

describe('the user login exchange', () => {
  it('trades the refresh token for an access token', async () => {
    const endpoint = tokenEndpoint();
    const source = createGoogleTokenSource({
      env: {},
      credentialsFile: userFile,
    });
    await source.token(endpoint.transport);
    const form = new URLSearchParams(endpoint.requests[0].body);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'refresh_token',
      client_id: 'client-id.apps.googleusercontent.com',
      client_secret: 'client-secret-value',
      refresh_token: 'refresh-token-value',
    });
    expect(endpoint.requests[0].url).toBe(GOOGLE_TOKEN_URL);
    expect(source.projectId()).toBe('quota-project-1');
  });
});

describe('the token cache', () => {
  it('fetches once and reuses the token until shortly before it expires', async () => {
    let t = 1_800_000_000_000;
    let n = 0;
    const endpoint = tokenEndpoint(() => ({
      status: 200,
      body: JSON.stringify({
        access_token: `tok-${(n += 1)}`,
        expires_in: 3600,
      }),
    }));
    const source = createGoogleTokenSource({
      env: {},
      credentialsFile: userFile,
      now: () => t,
    });
    expect(await source.token(endpoint.transport)).toBe('tok-1');
    t += 54 * 60 * 1000; // 6 minutes left: still outside the margin
    expect(await source.token(endpoint.transport)).toBe('tok-1');
    t += 2 * 60 * 1000; // 4 minutes left: inside the 5-minute margin
    expect(await source.token(endpoint.transport)).toBe('tok-2');
    expect(endpoint.requests).toHaveLength(2);
  });

  it('shares one fetch between concurrent requests', async () => {
    const endpoint = tokenEndpoint();
    const source = createGoogleTokenSource({
      env: {},
      credentialsFile: userFile,
    });
    const tokens = await Promise.all([
      source.token(endpoint.transport),
      source.token(endpoint.transport),
      source.token(endpoint.transport),
    ]);
    expect(tokens).toEqual(['ya29.token-1', 'ya29.token-1', 'ya29.token-1']);
    expect(endpoint.requests).toHaveLength(1);
  });

  it('does not fail for all when one of them is cancelled (Task 147)', async () => {
    let answer: (() => void) | undefined;
    const signals: Array<AbortSignal | undefined> = [];
    const source = createGoogleTokenSource({
      env: {},
      credentialsFile: userFile,
    });
    const transport = ((
      _request: unknown,
      options: { signal?: AbortSignal },
    ) => {
      signals.push(options.signal);
      return new Promise((resolve) => {
        answer = () =>
          resolve({
            status: 200,
            headers: {},
            body: '{"access_token":"ok","expires_in":3600}',
          });
      });
    }) as unknown as Parameters<typeof source.token>[0];
    const client = new AbortController();
    const first = source.token(transport, client.signal);
    const second = source.token(transport, new AbortController().signal);
    client.abort();
    await expect(first).rejects.toMatchObject({
      code: 'AIPP_CREDENTIAL_UNAVAILABLE',
    });
    // One that comes cancelled does not wait either.
    await expect(source.token(transport, client.signal)).rejects.toThrow(
      'the request ended',
    );
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    answer?.();
    await expect(second).resolves.toBe('ok');
  });

  it('tries again after a failed fetch', async () => {
    let fail = true;
    const endpoint = tokenEndpoint(() =>
      fail
        ? {
            status: 400,
            body: '{"error":"invalid_grant","error_description":"Token has been expired: refresh-token-value"}',
          }
        : { status: 200, body: '{"access_token":"ok","expires_in":60}' },
    );
    const source = createGoogleTokenSource({
      env: {},
      credentialsFile: userFile,
    });
    const failure = await source
      .token(endpoint.transport)
      .catch((e: Error) => e);
    expect(failure).toMatchObject({ code: 'AIPP_CREDENTIAL_UNAVAILABLE' });
    // The error names the code, never the description that quotes secrets.
    expect((failure as Error).message).toContain('400 (invalid_grant)');
    expect((failure as Error).message).not.toContain('refresh-token-value');
    fail = false;
    await expect(source.token(endpoint.transport)).resolves.toBe('ok');
  });
});

describe('credential files', () => {
  it('reports an unreachable endpoint, a bad answer and a bad file', async () => {
    const source = createGoogleTokenSource({
      env: {},
      credentialsFile: userFile,
    });
    await expect(
      source.token(async () => {
        throw new Error('ECONNREFUSED');
      }),
    ).rejects.toThrow(/could not be reached/);
    await expect(
      source.token(async () => ({
        status: 200,
        headers: {},
        body: 'not json',
      })),
    ).rejects.toThrow(/answered 200/);

    const other = join(dir, 'external.json');
    writeFileSync(other, JSON.stringify({ type: 'external_account' }));
    const external = createGoogleTokenSource({
      env: {},
      credentialsFile: other,
    });
    expect(external.available()).toBe(false);
    expect(external.projectId()).toBeUndefined();
    await expect(external.token(tokenEndpoint().transport)).rejects.toThrow(
      /type "external_account"/,
    );
    await expect(
      createGoogleTokenSource({
        env: {},
        credentialsFile: join(dir, 'none.json'),
      }).token(tokenEndpoint().transport),
    ).rejects.toThrow(/cannot read/);
  });

  it('looks in the configured file, then the env, then the gcloud default', () => {
    expect(
      googleCredentialsFile({
        env: { GOOGLE_APPLICATION_CREDENTIALS: '/env.json' },
        credentialsFile: '/cfg.json',
      }),
    ).toBe('/cfg.json');
    expect(
      googleCredentialsFile({
        env: { GOOGLE_APPLICATION_CREDENTIALS: '/env.json' },
      }),
    ).toBe('/env.json');
    expect(
      googleCredentialsFile({ env: {}, home: '/home/u', platform: 'linux' }),
    ).toBe(
      join(
        '/home/u',
        '.config',
        'gcloud',
        'application_default_credentials.json',
      ),
    );
    expect(
      googleCredentialsFile({
        env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
        platform: 'win32',
      }),
    ).toBe(
      join(
        'C:\\Users\\u\\AppData\\Roaming',
        'gcloud',
        'application_default_credentials.json',
      ),
    );
  });
});
