/**
 * Claude model ids across Anthropic, Bedrock and Vertex (Task 107).
 */

import { describe, it, expect } from 'vitest';
import {
  anthropicModelOf,
  parseBedrockClaude,
  platformModelId,
  platformPriceFactor,
  resolveModel,
  speaksAnthropicMessages,
} from '../../src/models/index.js';
import { ratesFor } from '../../src/ops/pricing/snapshot.js';
import type { PriceSnapshot } from '../../src/ops/pricing/snapshot.js';

describe('parseBedrockClaude', () => {
  it('reads the profile and the Anthropic id', () => {
    expect(parseBedrockClaude('us.anthropic.claude-sonnet-5-5')).toEqual({
      profile: 'us',
      anthropicModel: 'claude-sonnet-5-5',
    });
    expect(parseBedrockClaude('global.anthropic.claude-fable-5-2')).toEqual({
      profile: 'global',
      anthropicModel: 'claude-fable-5-2',
    });
    expect(parseBedrockClaude('us-gov.anthropic.claude-opus-4-8')).toEqual({
      profile: 'us-gov',
      anthropicModel: 'claude-opus-4-8',
    });
  });

  it('drops the version suffix of older ids', () => {
    expect(
      parseBedrockClaude('eu.anthropic.claude-haiku-4-5-20251001-v1:0'),
    ).toEqual({ profile: 'eu', anthropicModel: 'claude-haiku-4-5-20251001' });
    expect(parseBedrockClaude('anthropic.claude-opus-4-6-v1')).toEqual({
      anthropicModel: 'claude-opus-4-6',
    });
  });

  it('is undefined for other Bedrock models', () => {
    expect(parseBedrockClaude('us.amazon.ergo-1.0')).toBeUndefined();
    expect(parseBedrockClaude('claude-sonnet-5-5')).toBeUndefined();
    expect(parseBedrockClaude('xx.anthropic.claude-a')).toBeUndefined();
  });
});

describe('speaksAnthropicMessages', () => {
  it('is true for Claude on the three platforms only', () => {
    expect(speaksAnthropicMessages('anthropic', 'claude-sonnet-5-5')).toBe(
      true,
    );
    expect(
      speaksAnthropicMessages('bedrock', 'us.anthropic.claude-sonnet-5-5'),
    ).toBe(true);
    expect(speaksAnthropicMessages('vertex', 'claude-sonnet-5-5')).toBe(true);
    // Ergo on Bedrock speaks OpenAI's protocols.
    expect(speaksAnthropicMessages('bedrock', 'us.amazon.ergo-1.0')).toBe(
      false,
    );
    expect(speaksAnthropicMessages('vertex', 'gemini-4')).toBe(false);
    expect(speaksAnthropicMessages('openai', 'claude-sonnet-5-5')).toBe(false);
  });
});

describe('platformModelId', () => {
  it('derives the Bedrock id from the profile', () => {
    expect(platformModelId('bedrock', 'claude-sonnet-5-5')).toBe(
      'us.anthropic.claude-sonnet-5-5',
    );
    expect(
      platformModelId('bedrock', 'claude-opus-5-5', { bedrockProfile: 'eu' }),
    ).toBe('eu.anthropic.claude-opus-5-5');
  });

  it('keeps the Anthropic id on Vertex, with a date after an @', () => {
    expect(platformModelId('vertex', 'claude-sonnet-5-5')).toBe(
      'claude-sonnet-5-5',
    );
    expect(platformModelId('vertex', 'claude-haiku-4-5-20251001')).toBe(
      'claude-haiku-4-5@20251001',
    );
  });

  it("lets the owner's map override the rule", () => {
    const models = {
      'claude-haiku-4-5-20251001':
        'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    };
    expect(
      platformModelId('bedrock', 'claude-haiku-4-5-20251001', { models }),
    ).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(platformModelId('bedrock', 'claude-opus-5-5', { models })).toBe(
      'us.anthropic.claude-opus-5-5',
    );
  });

  it('round-trips through anthropicModelOf', () => {
    for (const id of ['claude-sonnet-5-5', 'claude-haiku-4-5-20251001']) {
      expect(anthropicModelOf('bedrock', platformModelId('bedrock', id))).toBe(
        id,
      );
      expect(anthropicModelOf('vertex', platformModelId('vertex', id))).toBe(
        id,
      );
    }
    expect(anthropicModelOf('bedrock', 'us.amazon.ergo-1.0')).toBeUndefined();
    expect(anthropicModelOf('anthropic', 'claude-sonnet-5-5')).toBeUndefined();
  });
});

describe('model names a client can use', () => {
  it('resolves a Bedrock profile id and a vertex/ name', () => {
    expect(resolveModel('us.anthropic.claude-sonnet-5-5')).toMatchObject({
      provider: 'bedrock',
      model: 'us.anthropic.claude-sonnet-5-5',
    });
    expect(resolveModel('vertex/claude-sonnet-5-5')).toMatchObject({
      provider: 'vertex',
      model: 'claude-sonnet-5-5',
    });
  });
});

describe('prices', () => {
  const snapshot = {
    models: {
      'anthropic/claude-sonnet-5-5': {
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWriteShort: 3.75,
      },
      'bedrock/us.anthropic.claude-opus-5-5': { input: 99, output: 999 },
    },
  } as unknown as PriceSnapshot;

  it('charges 10 percent more for a regional Bedrock profile', () => {
    expect(platformPriceFactor('bedrock', 'us.anthropic.claude-x')).toBe(1.1);
    expect(platformPriceFactor('bedrock', 'global.anthropic.claude-x')).toBe(1);
    expect(platformPriceFactor('vertex', 'claude-x')).toBe(1);
    expect(platformPriceFactor('anthropic', 'claude-x')).toBe(1);
  });

  it('prices a platform hop from the Anthropic card', () => {
    const regional = ratesFor(
      snapshot,
      'bedrock',
      'us.anthropic.claude-sonnet-5-5',
    );
    expect(regional?.input).toBeCloseTo(3.3);
    expect(regional?.output).toBeCloseTo(16.5);
    expect(regional?.cacheRead).toBeCloseTo(0.33);
    expect(regional?.cacheWriteShort).toBeCloseTo(4.125);
    expect(
      ratesFor(snapshot, 'bedrock', 'global.anthropic.claude-sonnet-5-5'),
    ).toEqual(snapshot.models['anthropic/claude-sonnet-5-5']);
    expect(ratesFor(snapshot, 'vertex', 'claude-sonnet-5-5')).toEqual(
      snapshot.models['anthropic/claude-sonnet-5-5'],
    );
  });

  it("prefers the platform's own card when the snapshot has one", () => {
    expect(
      ratesFor(snapshot, 'bedrock', 'us.anthropic.claude-opus-5-5'),
    ).toEqual({ input: 99, output: 999 });
  });

  it('has no price for a model with no Anthropic card, or another vendor', () => {
    expect(
      ratesFor(snapshot, 'bedrock', 'us.anthropic.claude-unknown-9'),
    ).toBeUndefined();
    expect(ratesFor(snapshot, 'bedrock', 'us.amazon.ergo-1.0')).toBeUndefined();
  });
});
