/**
 * Amazon Bedrock OpenAI-compatible adapter (Task 39): base URL per Region,
 * Bedrock API key auth with no client passthrough, store:false on Responses,
 * request ids, usage normalization and Ergo model resolution.
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  bedrockBaseUrl,
  createBedrockAdapter,
} from '../../src/providers/bedrock/index.js';
import { resolveModel } from '../../src/models/aliases.js';
import { priceUsage } from '../../src/ops/pricing/snapshot.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { rateCard, snapshotOf } from '../ops/pricing-fixture.js';
import type { CanonicalProviderRequest } from '../../src/providers/types.js';

const KEY = { AWS_BEARER_TOKEN_BEDROCK: 'ABSK-test-key' };

function request(
  over: Partial<CanonicalProviderRequest> = {},
): CanonicalProviderRequest {
  return {
    model: 'us.amazon.ergo-1.0',
    stream: false,
    body: { model: 'us.amazon.ergo-1.0', input: 'hi', store: true },
    headers: { authorization: 'Bearer sk-openai-client-key' },
    upstreamProtocol: 'openai_responses',
    ...over,
  };
}

describe('Bedrock base URL', () => {
  it('uses the configured Region, then AWS_REGION, then us-east-1', () => {
    expect(
      createBedrockAdapter({
        env: { AWS_REGION: 'us-west-2' },
        region: 'eu-west-1',
      }).resolveBaseUrl(),
    ).toBe('https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1');
    expect(
      createBedrockAdapter({
        env: { AWS_REGION: 'us-west-2' },
      }).resolveBaseUrl(),
    ).toBe('https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1');
    expect(createBedrockAdapter({ env: {} }).resolveBaseUrl()).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
    );
  });

  it('ignores a malformed env Region; rejects a malformed configured one', () => {
    expect(
      createBedrockAdapter({
        env: { AWS_REGION: 'evil.com/x' },
      }).resolveBaseUrl(),
    ).toBe('https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1');
    expect(() => bedrockBaseUrl('attacker.example')).toThrow(
      /Invalid AWS Region/,
    );
    expect(bedrockBaseUrl('us-gov-west-1')).toContain('us-gov-west-1');
  });

  it('honours a baseUrl override', () => {
    const out = createBedrockAdapter({ env: KEY }).serializeRequest(request(), {
      baseUrl: 'https://vpce.example/openai/v1',
    });
    expect(out.url).toBe('https://vpce.example/openai/v1/responses');
  });
});

describe('Bedrock request serialization', () => {
  const adapter = createBedrockAdapter({ env: KEY });

  it('sends Responses with store:false even when the client asked to store', () => {
    const out = adapter.serializeRequest(request());
    expect(out.url).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses',
    );
    expect(JSON.parse(out.body ?? '{}')).toMatchObject({ store: false });
  });

  it('leaves a Chat Completions body as sent', () => {
    const body = { model: 'us.amazon.ergo-1.0', messages: [] };
    const out = adapter.serializeRequest(
      request({ upstreamProtocol: 'openai_chat', body }),
    );
    expect(out.url.endsWith('/chat/completions')).toBe(true);
    expect(JSON.parse(out.body ?? '{}')).toEqual(body);
  });

  const send = {
    transport: async () => ({ status: 200, headers: {}, body: '' }),
  };

  it('authenticates with the Bedrock key, never the client credential', async () => {
    // The serializer writes no credential; authorize() adds the key.
    const serialized = adapter.serializeRequest(request());
    expect(serialized.headers.authorization).toBeUndefined();
    const out = await adapter.authorize!(serialized, send);
    expect(out.headers.authorization).toBe('Bearer ABSK-test-key');
    expect(Object.values(out.headers).join(' ')).not.toContain(
      'sk-openai-client-key',
    );
  });

  it('refuses to send when no AWS credential can be found', async () => {
    const keyless = createBedrockAdapter({
      env: {},
      home: join(tmpdir(), 'aipp-no-such-home'),
    });
    await expect(
      keyless.authorize!(keyless.serializeRequest(request()), send),
    ).rejects.toMatchObject({ code: 'AIPP_CREDENTIAL_UNAVAILABLE' });
  });

  it('takes the key from providers.bedrock.credential', async () => {
    const registry = buildProviderRegistry({
      env: { MY_BEDROCK: 'ABSK-from-ref' },
      providers: {
        bedrock: { credential: { type: 'env', name: 'MY_BEDROCK' } },
      },
    });
    const bedrock = registry.get('bedrock');
    const out = await bedrock.authorize!(
      bedrock.serializeRequest(request()),
      send,
    );
    expect(out.headers.authorization).toBe('Bearer ABSK-from-ref');
    expect(registry.hasKey('bedrock')).toBe(true);
  });
});

describe('Bedrock responses', () => {
  const adapter = createBedrockAdapter({ env: KEY });

  it('reads the AWS request id and OpenAI-shape usage', () => {
    const parsed = adapter.parseResponse({
      status: 200,
      headers: { 'x-amzn-requestid': 'aws-req-1' },
      body: JSON.stringify({
        id: 'resp_1',
        status: 'completed',
        usage: {
          input_tokens: 1200,
          output_tokens: 300,
          input_tokens_details: { cached_tokens: 1000 },
          output_tokens_details: { reasoning_tokens: 200 },
        },
      }),
    });
    expect(parsed.providerRequestId).toBe('aws-req-1');
    expect(parsed.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 1000,
      reasoningTokens: 200,
    });
  });

  it('prices cached tokens once (a subset of the input count)', () => {
    // Ergo, US profile (model card 2026-12): $1.10 in, $3.30 out, $0.033 read.
    const snapshot = snapshotOf([
      rateCard('bedrock', 'us.amazon.ergo-1.0', 'input_token', 1.1),
      rateCard('bedrock', 'us.amazon.ergo-1.0', 'output_token', 3.3),
      rateCard('bedrock', 'us.amazon.ergo-1.0', 'cache_read_token', 0.033),
    ]);
    const cost = priceUsage(snapshot, {
      provider: 'bedrock',
      model: 'us.amazon.ergo-1.0',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 800_000,
    });
    // 200K fresh at $1.10/M + 800K cached at $0.033/M.
    expect(cost).toBeCloseTo(0.22 + 0.0264, 6);
  });
});

describe('Ergo model resolution', () => {
  it('maps the aliases to the US inference profile by default', () => {
    for (const name of ['ergo', 'ergo-1.0', 'amazon.ergo-1.0']) {
      expect(resolveModel(name)).toEqual({
        provider: 'bedrock',
        model: 'us.amazon.ergo-1.0',
      });
    }
    expect(resolveModel('ergo-global')).toEqual({
      provider: 'bedrock',
      model: 'global.amazon.ergo-1.0',
    });
  });

  it('routes inference-profile ids and bedrock/ names to Bedrock', () => {
    expect(resolveModel('global.amazon.ergo-1.0')).toEqual({
      provider: 'bedrock',
      model: 'global.amazon.ergo-1.0',
    });
    expect(resolveModel('bedrock/us.amazon.ergo-1.0')).toEqual({
      provider: 'bedrock',
      model: 'us.amazon.ergo-1.0',
    });
    // Not every dotted name is a profile id.
    expect(resolveModel('gpt-4.1')?.provider).toBe('openai');
  });
});
