/**
 * The routing tables checked against the model catalogue (Task 109).
 */

import { describe, it, expect } from 'vitest';
import { buildCatalogue } from '../../src/models/catalogue.js';
import { loadCatalogue } from '../../src/models/shipped.js';
import { routingTableGaps } from '../../src/routing/table-check.js';
import { lacksCapability, knownUnsupported } from '../../src/routing/engine.js';
import { modelRecord } from '../../src/models/registry.js';
import {
  MODEL_ALIAS_HEADER,
  modelAliasNotice,
  resolveModel,
} from '../../src/models/aliases.js';

const tiny = buildCatalogue({
  shipped: {
    schemaVersion: 1,
    generatedAt: '2026-12-01T00:00:00Z',
    source: 'test',
    models: [
      { provider: 'anthropic', id: 'claude-a' },
      { provider: 'openrouter', id: 'anthropic/claude-a' },
      { provider: 'anthropic', id: 'claude-opus-5-5' },
    ],
  },
});

describe('routingTableGaps', () => {
  it('lists what the given tables name and the catalogue does not hold', () => {
    const gaps = routingTableGaps(tiny, {
      crossProvider: {
        anthropic: {
          openrouter: { 'claude-a': 'anthropic/claude-a' },
          google: { 'claude-a': 'gemini-gone' },
        },
      },
      downgrade: { 'claude-a': 'claude-b' },
      quality: ['anthropic/claude-a', 'openai/gpt-gone'],
    });
    const named = gaps.filter((g) => g.table !== 'alias');
    expect(named).toEqual([
      { model: 'claude-b', table: 'downgrade' },
      { model: 'google/gemini-gone', table: 'cross-provider' },
      { model: 'openai/gpt-gone', table: 'quality' },
    ]);
  });

  it('counts Claude on a platform as known through its Anthropic record', () => {
    const gaps = routingTableGaps(tiny, {
      crossProvider: {},
      downgrade: {},
      quality: [
        'bedrock/global.anthropic.claude-opus-5-5',
        'bedrock/global.anthropic.claude-nope',
      ],
    }).filter((g) => g.table === 'quality');
    expect(gaps.map((g) => g.model)).toEqual([
      'bedrock/global.anthropic.claude-nope',
    ]);
  });

  it('names each model once', () => {
    const gaps = routingTableGaps(tiny, {
      crossProvider: {
        anthropic: { google: { 'claude-a': 'gemini-gone' } },
        openai: { google: { 'gpt-x': 'gemini-gone' } },
      },
      downgrade: {},
      quality: ['google/gemini-gone'],
    }).filter((g) => g.model === 'google/gemini-gone');
    expect(gaps).toHaveLength(1);
  });

  // Pins what the shipped tables name today that the shipped catalogue does
  // not hold. A new entry here is a table naming a model nobody checked; an
  // entry that disappears means the table or the snapshot was brought up to
  // date, and the list is shortened with it.
  it('reports the shipped tables against the shipped catalogue', () => {
    expect(routingTableGaps(loadCatalogue()).map((g) => g.model)).toEqual([
      'deepseek/deepseek-chat',
      'deepseek/deepseek-reasoner',
      'openai/gpt-5-mini',
      'openai/gpt-5-nano',
      'openai/o3',
      'xai/grok-3',
      'xai/grok-3-mini',
      'xai/grok-4',
      'xai/grok-4-fast',
      'xai/grok-4.1-fast',
      'xai/grok-4.20-beta',
    ]);
  });
});

describe('lacksCapability', () => {
  const record = modelRecord({
    nativeId: 'm',
    provider: 'p',
    capabilities: {
      tools: 'supported',
      vision: 'unsupported',
      reasoning: 'conditional',
    },
  });

  it('requires nothing of a request that needs nothing', () => {
    expect(lacksCapability(undefined, [])).toBe(false);
    expect(lacksCapability(record, [])).toBe(false);
  });

  it('counts no record and an unknown capability as lacking', () => {
    expect(lacksCapability(undefined, ['tools'])).toBe(true);
    expect(lacksCapability(record, ['documents'])).toBe(true);
    expect(lacksCapability(record, ['vision'])).toBe(true);
  });

  it('accepts supported and conditional', () => {
    expect(lacksCapability(record, ['tools', 'reasoning'])).toBe(false);
    expect(lacksCapability(record, ['tools', 'vision'])).toBe(true);
  });

  it('differs from knownUnsupported exactly on what is not known', () => {
    expect(knownUnsupported(record, ['documents'])).toBe(false);
    expect(knownUnsupported(undefined, ['tools'])).toBe(false);
    expect(knownUnsupported(record, ['vision'])).toBe(true);
  });
});

describe('modelAliasNotice', () => {
  it('declares a name that stands for another model', () => {
    expect(
      modelAliasNotice('claude-opus-4-5', resolveModel('claude-opus-4-5')),
    ).toBe('claude-opus-4-5=anthropic/claude-opus-4-6');
    expect(modelAliasNotice('sonnet', resolveModel('sonnet'))).toBe(
      'sonnet=anthropic/claude-sonnet-4-6',
    );
  });

  it('says nothing for the model id itself, with or without its provider', () => {
    expect(
      modelAliasNotice('claude-opus-4-6', resolveModel('claude-opus-4-6')),
    ).toBeUndefined();
    expect(
      modelAliasNotice(
        'anthropic/claude-opus-4-6',
        resolveModel('anthropic/claude-opus-4-6'),
      ),
    ).toBeUndefined();
    expect(modelAliasNotice('nope', null)).toBeUndefined();
  });

  it('declares an owner override', () => {
    expect(
      modelAliasNotice(
        'my-model',
        resolveModel('my-model', { overrides: { 'my-model': 'glm-5.2' } }),
      ),
    ).toBe('my-model=zai/glm-5.2');
  });

  it('keeps a client-supplied name fit for a header', () => {
    const notice = modelAliasNotice(`bad\r\nname ${'x'.repeat(300)}`, {
      provider: 'anthropic',
      model: 'claude-opus-4-6',
    });
    expect(notice).toMatch(/^[\x21-\x7e]+$/);
    expect(notice?.startsWith('badname')).toBe(true);
    expect(notice?.length).toBe(120 + '=anthropic/claude-opus-4-6'.length);
    expect(MODEL_ALIAS_HEADER).toBe('x-aipp-model-alias');
  });
});
