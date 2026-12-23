/**
 * Task 114: the helpers the provider adapters share, and the health probe
 * that no longer calls a rejected key healthy.
 */

import { describe, it, expect } from 'vitest';
import {
  headerValue,
  jsonOrText,
  probeHealth,
  sseFrames,
} from '../../src/providers/shared.js';
import type {
  ProviderAdapter,
  Transport,
  TransportRequest,
} from '../../src/providers/types.js';
import {
  createAnthropicAdapter,
  parseAnthropicSse,
} from '../../src/providers/anthropic/adapter.js';
import {
  createOpenAIAdapter,
  parseOpenAIStream,
} from '../../src/providers/openai/adapter.js';
import { createZaiAdapter } from '../../src/providers/zai/adapter.js';
import { createGoogleAdapter } from '../../src/providers/google/adapter.js';
import { createOllamaAdapter } from '../../src/providers/ollama/adapter.js';
import { createBedrockAdapter } from '../../src/providers/bedrock/adapter.js';
import {
  createOpenAICompatibleAdapter,
  OPENAI_COMPATIBLE_PROVIDERS,
  parseOpenAISse,
} from '../../src/providers/openai-compatible.js';

describe('headerValue', () => {
  it('finds a header whatever its case', () => {
    expect(headerValue({ 'X-Request-Id': 'r1' }, 'x-request-id')).toBe('r1');
    expect(headerValue({ 'x-request-id': 'r1' }, 'X-REQUEST-ID')).toBe('r1');
    expect(headerValue({ a: '1' }, 'b')).toBeUndefined();
    expect(headerValue(undefined, 'a')).toBeUndefined();
  });
});

describe('jsonOrText', () => {
  it('parses JSON and returns anything else as it is', () => {
    expect(jsonOrText('{"a":[1,2]}')).toEqual({ a: [1, 2] });
    expect(jsonOrText('<html>502</html>')).toBe('<html>502</html>');
    expect(jsonOrText('')).toBe('');
    expect(jsonOrText('{"cut":')).toBe('{"cut":');
  });
});

describe('sseFrames', () => {
  it('splits frames on a blank line, LF or CRLF', () => {
    const lf = 'event: a\ndata: {"n":1}\n\ndata: two\n\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    const expected = [
      { event: 'a', data: '{"n":1}' },
      { event: '', data: 'two' },
    ];
    expect(sseFrames(lf)).toEqual(expected);
    expect(sseFrames(crlf)).toEqual(expected);
  });

  it('joins the data lines of one frame and trims them', () => {
    expect(sseFrames('data:  first \ndata:second\n\n')).toEqual([
      { event: '', data: 'first\nsecond' },
    ]);
  });

  it('keeps a frame that has only an event name and drops comments', () => {
    expect(sseFrames(': keep-alive\n\nevent: ping\n\nid: 7\n\n')).toEqual([
      { event: 'ping', data: '' },
    ]);
    expect(sseFrames('')).toEqual([]);
  });
});

describe('the three SSE readers on the shared splitter', () => {
  const raw =
    'event: ping\n\ndata: {"type":"response.created","n":1}\n\ndata: not json\n\ndata: [DONE]\n\n';

  it('OpenAI-compatible: data only, every chunk a chat chunk', () => {
    // A frame with just an event line carries nothing for this protocol.
    expect(parseOpenAISse(raw)).toEqual([
      {
        event: 'chat.completion.chunk',
        data: { type: 'response.created', n: 1 },
      },
      { event: 'chat.completion.chunk', data: 'not json' },
      { event: 'done', data: '[DONE]' },
    ]);
  });

  it('OpenAI: names an unnamed frame by its type, else as a chat chunk', () => {
    expect(parseOpenAIStream(raw)).toEqual([
      { event: 'ping', data: '' },
      { event: 'response.created', data: { type: 'response.created', n: 1 } },
      { event: 'chat.completion.chunk', data: 'not json' },
      { event: 'done', data: '[DONE]' },
    ]);
  });

  it('Anthropic: names an unnamed frame by its type, else "message"', () => {
    expect(parseAnthropicSse(raw)).toEqual([
      { event: 'ping', data: '' },
      { event: 'response.created', data: { type: 'response.created', n: 1 } },
      { event: 'message', data: 'not json' },
      { event: 'message', data: '[DONE]' },
    ]);
  });
});

describe('probeHealth', () => {
  const answering =
    (status: number): Transport =>
    async () => ({ status, headers: {}, body: '' });

  it('is healthy only for a success answer', async () => {
    for (const [status, healthy] of [
      [200, true],
      [204, true],
      [301, false],
      [401, false],
      [403, false],
      [404, false],
      [429, false],
      [500, false],
      [503, false],
    ] as const) {
      expect(await probeHealth(answering(status), 'u', {}), `${status}`).toBe(
        healthy,
      );
    }
  });

  it('is unhealthy when the provider cannot be reached', async () => {
    const down: Transport = async () => {
      throw new Error('ECONNREFUSED');
    };
    expect(await probeHealth(down, 'u', {})).toBe(false);
  });

  it('sends a GET with the given headers', async () => {
    let seen: TransportRequest | undefined;
    await probeHealth(
      async (req) => {
        seen = req;
        return { status: 200, headers: {}, body: '' };
      },
      'https://x.test/models',
      { authorization: 'Bearer k' },
    );
    expect(seen).toEqual({
      url: 'https://x.test/models',
      method: 'GET',
      headers: { authorization: 'Bearer k' },
    });
  });
});

/** What an adapter's probe sent, and its verdict for a given status. */
async function probe(
  adapter: ProviderAdapter,
  status: number,
): Promise<{ healthy: boolean; request: TransportRequest | undefined }> {
  let request: TransportRequest | undefined;
  const healthy = await adapter.healthCheck(async (req) => {
    request = req;
    return { status, headers: {}, body: '{}' };
  });
  return { healthy, request };
}

describe('provider health checks', () => {
  const xai = OPENAI_COMPATIBLE_PROVIDERS.find((p) => p.id === 'xai')!;
  const keyed: Array<{
    name: string;
    make: (env: NodeJS.ProcessEnv) => ProviderAdapter;
    env: NodeJS.ProcessEnv;
    header: string;
    value: string;
    url: RegExp;
  }> = [
    {
      name: 'anthropic',
      make: (env) => createAnthropicAdapter({ env }),
      env: { ANTHROPIC_API_KEY: 'sk-ant-key' },
      header: 'x-api-key',
      value: 'sk-ant-key',
      url: /\/v1\/models$/,
    },
    {
      name: 'openai',
      make: (env) => createOpenAIAdapter({ env }),
      env: { OPENAI_API_KEY: 'sk-oa' },
      header: 'authorization',
      value: 'Bearer sk-oa',
      url: /\/v1\/models$/,
    },
    {
      name: 'zai',
      make: (env) => createZaiAdapter({ env }),
      env: { ZAI_API_KEY: 'zk' },
      header: 'authorization',
      value: 'Bearer zk',
      url: /\/models$/,
    },
    {
      name: 'google',
      make: (env) => createGoogleAdapter({ env }),
      env: { GOOGLE_API_KEY: 'gk' },
      header: 'x-goog-api-key',
      value: 'gk',
      url: /\/models$/,
    },
    {
      name: 'xai (OpenAI-compatible)',
      make: (env) => createOpenAICompatibleAdapter(xai, { env }),
      env: { [xai.apiKeyEnv]: 'xk' },
      header: 'authorization',
      value: 'Bearer xk',
      url: /\/models$/,
    },
  ];

  for (const c of keyed) {
    it(`${c.name}: sends the configured key, and a rejected key is not healthy`, async () => {
      const ok = await probe(c.make(c.env), 200);
      expect(ok.healthy).toBe(true);
      expect(ok.request?.method).toBe('GET');
      expect(ok.request?.url).toMatch(c.url);
      expect(ok.request?.headers[c.header]).toBe(c.value);

      // Before Task 114 every status below 500 counted as healthy.
      expect((await probe(c.make(c.env), 401)).healthy).toBe(false);
      expect((await probe(c.make(c.env), 403)).healthy).toBe(false);
      expect((await probe(c.make(c.env), 500)).healthy).toBe(false);

      // No key configured: nothing is invented, and the provider's 401
      // makes it unhealthy.
      const bare = await probe(c.make({}), 401);
      expect(bare.request?.headers[c.header]).toBeUndefined();
      expect(bare.healthy).toBe(false);
    });
  }

  it('anthropic: the probe names an API version', async () => {
    const { request } = await probe(
      createAnthropicAdapter({ env: { ANTHROPIC_API_KEY: 'k' } }),
      200,
    );
    expect(request?.headers['anthropic-version']).toBe('2023-06-01');
  });

  it('ollama: a local server needs no key', async () => {
    const up = await probe(createOllamaAdapter(), 200);
    expect(up.healthy).toBe(true);
    expect(up.request?.url).toMatch(/\/api\/tags$/);
    expect(up.request?.headers).toEqual({});
    expect((await probe(createOllamaAdapter(), 404)).healthy).toBe(false);
  });

  it('bedrock: healthy means credentials are configured; nothing is sent', async () => {
    const withKeys = await probe(
      createBedrockAdapter({
        env: { AWS_ACCESS_KEY_ID: 'AKID', AWS_SECRET_ACCESS_KEY: 's' },
      }),
      403,
    );
    expect(withKeys.healthy).toBe(true);
    expect(withKeys.request).toBeUndefined();
    const without = await probe(
      createBedrockAdapter({ env: { HOME: '/nonexistent-aipp-home' } }),
      200,
    );
    expect(without.healthy).toBe(false);
    expect(without.request).toBeUndefined();
  });
});
