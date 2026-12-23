/**
 * Claude on Bedrock: the request, the credential and the stream (Task 107).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bedrockClaudeSse,
  bedrockRuntimeRoot,
  createBedrockAdapter,
  createBedrockCredentialSource,
  encodeEventStreamMessage,
  parseSharedCredentials,
} from '../../../src/providers/bedrock/index.js';
import type {
  CanonicalProviderRequest,
  TransportRequest,
} from '../../../src/providers/types.js';

const utf8 = (s: string) => new TextEncoder().encode(s);

function request(
  over: Partial<CanonicalProviderRequest> = {},
): CanonicalProviderRequest {
  return {
    model: 'us.anthropic.claude-sonnet-5-5',
    stream: false,
    upstreamProtocol: 'anthropic',
    headers: {
      authorization: 'Bearer sk-ant-oat01-client-subscription',
      'x-api-key': 'sk-ant-api03-client',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20,interleaved-thinking-2025-05-14',
    },
    body: {
      model: 'us.anthropic.claude-sonnet-5-5',
      max_tokens: 64,
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    },
    ...over,
  };
}

const send = {
  transport: async () => ({ status: 200, headers: {}, body: '' }),
};
const flat = (r: TransportRequest) =>
  `${r.url} ${Object.entries(r.headers).flat().join(' ')} ${r.body ?? ''}`;

describe('the InvokeModel request', () => {
  const adapter = createBedrockAdapter({
    env: { AWS_BEARER_TOKEN_BEDROCK: 'ABSK-test' },
    region: 'eu-central-1',
  });

  it('declares both protocols', () => {
    expect(adapter.upstreamProtocols).toContain('anthropic');
    expect(adapter.upstreamProtocols).toContain('openai_responses');
  });

  it('puts the model in the URL and the version and betas in the body', () => {
    const out = adapter.serializeRequest(request());
    expect(out.url).toBe(
      'https://bedrock-runtime.eu-central-1.amazonaws.com/model/' +
        'us.anthropic.claude-sonnet-5-5/invoke',
    );
    expect(out.method).toBe('POST');
    expect(JSON.parse(out.body ?? '')).toEqual({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      anthropic_beta: ['interleaved-thinking-2025-05-14'],
    });
    expect(out.headers).toEqual({
      'content-type': 'application/json',
      accept: 'application/json',
    });
  });

  it('uses the streaming action for a stream', () => {
    const out = adapter.serializeRequest(request({ stream: true }));
    expect(out.url.endsWith('/invoke-with-response-stream')).toBe(true);
    expect(out.headers.accept).toBe('application/vnd.amazon.eventstream');
    expect(JSON.parse(out.body ?? '').stream).toBeUndefined();
  });

  it('percent-encodes an id with a colon or a slash', () => {
    const out = adapter.serializeRequest(
      request({ model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0' }),
    );
    expect(out.url).toContain(
      '/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke',
    );
    const arn = adapter.serializeRequest(
      request({ model: 'arn:aws:bedrock:us-east-1:1:inference-profile/x' }),
    );
    expect(arn.url).toContain('inference-profile%2Fx/invoke');
  });

  it('never sends a client header, before or after authorizing', async () => {
    const serialized = adapter.serializeRequest(request());
    const out = await adapter.authorize!(serialized, send);
    expect(flat(out)).not.toContain('sk-ant-');
    expect(flat(out)).not.toContain('oauth-2025-04-20');
    expect(out.headers['anthropic-version']).toBeUndefined();
    expect(out.headers.authorization).toBe('Bearer ABSK-test');
  });

  it('keeps the OpenAI path as it was for other models', () => {
    const out = adapter.serializeRequest(
      request({
        model: 'us.amazon.ergo-1.0',
        upstreamProtocol: 'openai_chat',
        body: { model: 'us.amazon.ergo-1.0', messages: [] },
      }),
    );
    expect(out.url).toBe(
      'https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1/chat/completions',
    );
  });

  it('finds the runtime root of a configured base URL', () => {
    expect(bedrockRuntimeRoot('https://vpce-1.example/openai/v1')).toBe(
      'https://vpce-1.example',
    );
    expect(bedrockRuntimeRoot('https://vpce-1.example/')).toBe(
      'https://vpce-1.example',
    );
  });

  it('reads a Claude answer the Anthropic way', () => {
    const parsed = adapter.parseResponse({
      status: 200,
      headers: { 'x-amzn-requestid': 'aws-9' },
      body: JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_read_input_tokens: 100,
        },
      }),
    });
    expect(parsed.providerRequestId).toBe('aws-9');
    expect(parsed.providerResponseId).toBe('msg_1');
    expect(parsed.stopReason).toBe('end_turn');
    expect(parsed.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 100,
    });
  });

  it('treats a model error (424) as a server failure', () => {
    expect(adapter.classifyError({ status: 424, body: '{}' })).toBe(
      adapter.classifyError({ status: 500, body: '{}' }),
    );
    expect(adapter.classifyError({ status: 429, body: '{}' })).toBe(
      'provider_rate_limited',
    );
  });
});

describe('signing with AWS keys', () => {
  it('signs with SigV4 when there is no Bedrock API key', async () => {
    const adapter = createBedrockAdapter({
      env: {
        AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'secret-example',
        AWS_SESSION_TOKEN: 'session-example',
      },
      region: 'us-west-2',
      now: () => Date.UTC(2026, 11, 23, 8, 0, 0),
    });
    const serialized = adapter.serializeRequest(request({ stream: true }));
    const out = await adapter.authorize!(serialized, send);
    expect(out.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261223\/us-west-2\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date;x-amz-security-token;x-amzn-bedrock-accept, Signature=[0-9a-f]{64}$/,
    );
    expect(out.headers['x-amz-date']).toBe('20261223T080000Z');
    expect(out.headers['x-amz-security-token']).toBe('session-example');
    expect(out.body).toBe(serialized.body);
    expect(flat(out)).not.toContain('secret-example');
  });

  it('signs for the Region of a configured Bedrock host', async () => {
    const adapter = createBedrockAdapter({
      env: { AWS_ACCESS_KEY_ID: 'AKID', AWS_SECRET_ACCESS_KEY: 's' },
      region: 'us-east-1',
    });
    const out = await adapter.authorize!(
      adapter.serializeRequest(request(), {
        baseUrl:
          'https://bedrock-runtime.ap-northeast-1.amazonaws.com/openai/v1',
      }),
      send,
    );
    expect(out.headers.authorization).toContain('/ap-northeast-1/bedrock/');
  });
});

describe('where AWS credentials come from', () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'aipp-aws-'));
    mkdirSync(join(home, '.aws'));
    writeFileSync(
      join(home, '.aws', 'credentials'),
      [
        '# a comment',
        '[default]',
        'aws_access_key_id = AKIDDEFAULT',
        'aws_secret_access_key = default-secret',
        '',
        '[work]',
        'AWS_ACCESS_KEY_ID=AKIDWORK',
        'aws_secret_access_key=work-secret',
        'aws_session_token = work-token',
        '[broken]',
        'aws_access_key_id = AKIDBROKEN',
      ].join('\r\n'),
    );
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('prefers a Bedrock API key, then environment keys, then the profile', () => {
    expect(
      createBedrockCredentialSource({
        env: {
          AWS_BEARER_TOKEN_BEDROCK: 'ABSK',
          AWS_ACCESS_KEY_ID: 'A',
          AWS_SECRET_ACCESS_KEY: 'S',
        },
        home,
      }).resolve(),
    ).toEqual({ kind: 'bearer', token: 'ABSK' });
    expect(
      createBedrockCredentialSource({
        env: { AWS_ACCESS_KEY_ID: 'A', AWS_SECRET_ACCESS_KEY: 'S' },
        home,
      }).resolve(),
    ).toEqual({
      kind: 'sigv4',
      source: 'environment',
      credentials: { accessKeyId: 'A', secretAccessKey: 'S' },
    });
    expect(createBedrockCredentialSource({ env: {}, home }).resolve()).toEqual({
      kind: 'sigv4',
      source: 'profile default',
      credentials: {
        accessKeyId: 'AKIDDEFAULT',
        secretAccessKey: 'default-secret',
      },
    });
  });

  it('reads the configured profile, then AWS_PROFILE', () => {
    const work = {
      kind: 'sigv4',
      source: 'profile work',
      credentials: {
        accessKeyId: 'AKIDWORK',
        secretAccessKey: 'work-secret',
        sessionToken: 'work-token',
      },
    };
    expect(
      createBedrockCredentialSource({
        env: {},
        home,
        profile: 'work',
      }).resolve(),
    ).toEqual(work);
    expect(
      createBedrockCredentialSource({
        env: { AWS_PROFILE: 'work' },
        home,
      }).resolve(),
    ).toEqual(work);
  });

  it('says where it looked when nothing is found, without any value', () => {
    const source = createBedrockCredentialSource({
      env: {},
      home,
      profile: 'broken',
    });
    expect(source.available()).toBe(false);
    expect(() => source.resolve()).toThrow(
      /profile "broken" has no access key/,
    );
    expect(() => source.resolve()).not.toThrow(/AKIDBROKEN/);
    expect(
      createBedrockCredentialSource({
        env: { AWS_SHARED_CREDENTIALS_FILE: join(home, 'missing') },
        home,
      }).available(),
    ).toBe(false);
  });

  it('picks up keys another tool rotated into the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-aws-rot-'));
    const file = join(dir, 'credentials');
    const env = { AWS_SHARED_CREDENTIALS_FILE: file };
    try {
      writeFileSync(
        file,
        '[default]\naws_access_key_id=OLD\naws_secret_access_key=o\n',
      );
      const source = createBedrockCredentialSource({ env, home });
      expect(source.resolve()).toMatchObject({
        credentials: { accessKeyId: 'OLD' },
      });
      writeFileSync(
        file,
        '[default]\naws_access_key_id=NEW\naws_secret_access_key=n\n',
      );
      // Make the change visible whatever the file system's time resolution.
      utimesSync(file, new Date(), new Date(Date.now() + 5000));
      expect(source.resolve()).toMatchObject({
        credentials: { accessKeyId: 'NEW' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses sections, comments and "profile x" headers', () => {
    expect(
      parseSharedCredentials('; c\n[profile dev]\na = 1\nb=2=3\nnot a pair\n'),
    ).toEqual({ dev: { a: '1', b: '2=3' } });
    expect(parseSharedCredentials('a = 1\n')).toEqual({});
  });
});

describe('the Bedrock stream as Anthropic server-sent events', () => {
  const chunk = (event: Record<string, unknown>) =>
    encodeEventStreamMessage(
      { ':message-type': 'event', ':event-type': 'chunk' },
      utf8(
        JSON.stringify({
          bytes: Buffer.from(JSON.stringify(event)).toString('base64'),
        }),
      ),
    );
  async function* feed(...parts: Uint8Array[]) {
    for (const p of parts) {
      yield p;
    }
  }
  async function collect(stream: AsyncIterable<string>) {
    let out = '';
    for await (const s of stream) {
      out += s;
    }
    return out;
  }

  it('rebuilds each event with its name', async () => {
    const start = { type: 'message_start', message: { id: 'msg_1' } };
    const delta = {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'héllo' },
    };
    const out = await collect(
      bedrockClaudeSse(feed(chunk(start), chunk(delta))),
    );
    expect(out).toBe(
      `event: message_start\ndata: ${JSON.stringify(start)}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify(delta)}\n\n`,
    );
  });

  it("removes Bedrock's own counters from the last event", async () => {
    const out = await collect(
      bedrockClaudeSse(
        feed(
          chunk({
            type: 'message_stop',
            'amazon-bedrock-invocationMetrics': { inputTokenCount: 5 },
          }),
        ),
      ),
    );
    expect(out).toBe('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });

  it('survives frames split at any byte', async () => {
    const all = new Uint8Array([
      ...chunk({ type: 'ping' }),
      ...chunk({ type: 'message_stop' }),
    ]);
    const bytes = [...all].map((b) => new Uint8Array([b]));
    const out = await collect(bedrockClaudeSse(feed(...bytes)));
    expect(out).toBe(
      'event: ping\ndata: {"type":"ping"}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
  });

  it('turns an exception into an Anthropic error event', async () => {
    const exception = (name: string, message: string) =>
      encodeEventStreamMessage(
        { ':message-type': 'exception', ':exception-type': name },
        utf8(message),
      );
    const out = await collect(
      bedrockClaudeSse(
        feed(
          exception('throttlingException', '{"message":"Too many requests"}'),
          exception('modelStreamErrorException', 'not json'),
          exception('somethingNew', '{}'),
        ),
      ),
    );
    const events = out
      .trim()
      .split('\n\n')
      .map((e) => JSON.parse(e.split('\ndata: ')[1]) as { error: unknown });
    expect(out.startsWith('event: error\n')).toBe(true);
    expect(events.map((e) => e.error)).toEqual([
      {
        type: 'rate_limit_error',
        message: 'throttlingException: Too many requests',
      },
      { type: 'api_error', message: 'modelStreamErrorException' },
      { type: 'api_error', message: 'somethingNew' },
    ]);
  });

  it('skips frames that carry no typed event', async () => {
    const raw = (payload: string) =>
      encodeEventStreamMessage({ ':message-type': 'event' }, utf8(payload));
    const out = await collect(
      bedrockClaudeSse(
        feed(
          raw('{"bytes":"bm90IGpzb24="}'),
          raw('{"other":1}'),
          raw('garbage'),
          chunk({ noType: true }),
          chunk({ type: 'ping' }),
        ),
      ),
    );
    expect(out).toBe('event: ping\ndata: {"type":"ping"}\n\n');
  });

  it('fails on a corrupted frame instead of relaying part of it', async () => {
    const bad = chunk({ type: 'ping' });
    bad[bad.length - 1] ^= 0xff;
    await expect(collect(bedrockClaudeSse(feed(bad)))).rejects.toThrow(
      /checksum/,
    );
  });
});
