/**
 * Model alias equivalence + capability tests (epic AIPP-4, subtask 4.2).
 */

import { describe, it, expect } from 'vitest';
import {
  buildSmartAliases,
  DEFAULT_SMART_ALIASES,
  MODEL_MAPPING,
  resolveModel,
} from '../../src/models/aliases.js';
import { ModelRegistry, modelRecord } from '../../src/models/registry.js';
import { supportsCapability } from '../../src/models/capabilities.js';
import { DEFAULT_DOWNGRADE_MAPPING } from '../../src/routing/fallback.js';
import { BUILT_IN_MODEL_MAPPING } from '../../src/routing/cross-provider.js';

describe('legacy alias equivalence', () => {
  it('resolves every MODEL_MAPPING alias to the same provider/model as before', () => {
    for (const [alias, expected] of Object.entries(MODEL_MAPPING)) {
      expect(resolveModel(alias), alias).toEqual(expected);
    }
  });

  it('preserves the prefix rules', () => {
    expect(resolveModel('claude-opus-4-6')).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-4-6',
    });
    expect(resolveModel('gpt-4o-2024-11-20')).toEqual({
      provider: 'openai',
      model: 'gpt-4o-2024-11-20',
    });
    expect(resolveModel('o1-preview')).toEqual({
      provider: 'openai',
      model: 'o1-preview',
    });
    expect(resolveModel('gemini-2.5-pro-preview')).toEqual({
      provider: 'google',
      model: 'gemini-2.5-pro-preview',
    });
    expect(resolveModel('grok-4-latest')).toEqual({
      provider: 'xai',
      model: 'grok-4-latest',
    });
    // A bare deepseek-* id is DeepSeek's own model (proven live 2026-12-16:
    // OpenRouter rejected `deepseek-flash` as not a valid model ID).
    expect(resolveModel('deepseek-flash')).toEqual({
      provider: 'deepseek',
      model: 'deepseek-flash',
    });
    expect(resolveModel('openrouter/deepseek/deepseek-chat')).toEqual({
      provider: 'openrouter',
      model: 'deepseek/deepseek-chat',
    });
    // groq-* still routes to openrouter (legacy behaviour).
    expect(resolveModel('groq-llama')).toEqual({
      provider: 'openrouter',
      model: 'groq-llama',
    });
    expect(resolveModel('openrouter/google/gemini-2.5-pro')).toEqual({
      provider: 'openrouter',
      model: 'google/gemini-2.5-pro',
    });
    expect(resolveModel('ollama/llama3.1')).toEqual({
      provider: 'ollama',
      model: 'llama3.1',
    });
    expect(resolveModel('anthropic/claude-3-5-sonnet-latest')).toEqual({
      provider: 'anthropic',
      model: 'claude-3-5-sonnet-latest',
    });
  });

  it('names every built-in OpenAI-compatible provider, keeping nested ids (Task 75.2)', () => {
    expect(
      resolveModel('together/meta-llama/Llama-3.2-3B-Instruct-Turbo'),
    ).toEqual({
      provider: 'together',
      model: 'meta-llama/Llama-3.2-3B-Instruct-Turbo',
    });
    expect(resolveModel('perplexity/sonar')).toEqual({
      provider: 'perplexity',
      model: 'sonar',
    });
    expect(
      resolveModel(
        'fireworks/accounts/fireworks/models/llama-v3p1-8b-instruct',
      ),
    ).toEqual({
      provider: 'fireworks',
      model: 'accounts/fireworks/models/llama-v3p1-8b-instruct',
    });
    expect(resolveModel('mistral/mistral-small-latest')).toEqual({
      provider: 'mistral',
      model: 'mistral-small-latest',
    });
    expect(resolveModel('groq/meta-llama/llama-4-scout')).toEqual({
      provider: 'groq',
      model: 'meta-llama/llama-4-scout',
    });
    expect(resolveModel('together/')).toBeNull();
  });

  it('returns null for an unresolvable model (never a fallthrough)', () => {
    expect(resolveModel('totally-unknown-model')).toBeNull();
    expect(resolveModel('vendorx/model')).toBeNull(); // unknown slash provider
  });
});

describe('smart aliases and rp/aipp prefixes', () => {
  it('resolves default rp:* smart aliases', () => {
    expect(resolveModel('rp:balanced')).toEqual(
      DEFAULT_SMART_ALIASES['rp:balanced'],
    );
  });

  it('treats aipp:* as equivalent to rp:* without a warning', () => {
    const warnings: string[] = [];
    expect(
      resolveModel('aipp:best', { warn: (m) => warnings.push(m) }),
    ).toEqual(DEFAULT_SMART_ALIASES['rp:best']);
    expect(warnings).toEqual([]);
  });

  it('warns when the deprecated rp:/relayplane: prefixes are used', () => {
    const rp: string[] = [];
    resolveModel('rp:fast', { warn: (m) => rp.push(m) });
    expect(rp.some((w) => w.includes('deprecated'))).toBe(true);

    const legacy: string[] = [];
    resolveModel('relayplane:auto', { warn: (m) => legacy.push(m) }); // -> rp:auto -> rp:balanced
    expect(legacy.some((w) => w.includes('deprecated'))).toBe(true);
    expect(resolveModel('relayplane:auto')).toEqual(
      DEFAULT_SMART_ALIASES['rp:balanced'],
    );
  });

  it('rebuilds smart aliases from available keys', () => {
    expect(
      buildSmartAliases({ OPENROUTER_API_KEY: 'x' } as NodeJS.ProcessEnv).via,
    ).toBe('openrouter');
    expect(
      buildSmartAliases({ OPENAI_API_KEY: 'x' } as NodeJS.ProcessEnv).aliases[
        'rp:best'
      ],
    ).toEqual({ provider: 'openai', model: 'gpt-4o' });
    expect(buildSmartAliases({} as NodeJS.ProcessEnv).via).toContain(
      'passthrough',
    );
  });

  it('applies config models.overrides before resolution', () => {
    expect(
      resolveModel('fast', { overrides: { fast: 'claude-3-5-haiku' } }),
    ).toEqual({ provider: 'anthropic', model: 'claude-haiku-4-5' });
  });
});

describe('capability registry and filtering', () => {
  const registry = new ModelRegistry();
  registry.registerAll([
    modelRecord({
      nativeId: 'claude-sonnet-4-6',
      provider: 'anthropic',
      lifecycle: 'ga',
      capabilities: {
        streaming: 'supported',
        tools: 'supported',
        vision: 'supported',
        promptCaching: 'supported',
        reasoning: 'conditional',
      },
    }),
    modelRecord({
      nativeId: 'gpt-4o',
      provider: 'openai',
      capabilities: {
        streaming: 'supported',
        tools: 'supported',
        vision: 'supported',
        promptCaching: 'unsupported',
        reasoning: 'unsupported',
      },
    }),
    modelRecord({
      nativeId: 'o3',
      provider: 'openai',
      capabilities: {
        streaming: 'supported',
        tools: 'supported',
        vision: 'unknown',
        promptCaching: 'unsupported',
        reasoning: 'supported',
      },
    }),
  ]);

  it('looks up records and filters by capability', () => {
    expect(registry.get('gpt-4o')?.provider).toBe('openai');
    expect(
      registry.filterByCapability('promptCaching').map((r) => r.nativeId),
    ).toEqual(['claude-sonnet-4-6']);
    expect(
      registry.filterByCapability('reasoning').map((r) => r.nativeId),
    ).toEqual(['o3']);
  });

  it('honours conditional capabilities only when requested', () => {
    const caps = registry.get('claude-sonnet-4-6')!.capabilities;
    expect(supportsCapability(caps, 'reasoning')).toBe(false);
    expect(
      supportsCapability(caps, 'reasoning', { conditionalCounts: true }),
    ).toBe(true);
    expect(
      registry
        .filterByCapability('reasoning', { conditionalCounts: true })
        .map((r) => r.nativeId),
    ).toEqual(['claude-sonnet-4-6', 'o3']);
  });

  it('defaults unregistered capabilities to unknown (not supported)', () => {
    const rec = modelRecord({ nativeId: 'x', provider: 'p' });
    expect(supportsCapability(rec.capabilities, 'tools')).toBe(false);
  });
});

describe('no retired models in the built-in tables (Task 60.4)', () => {
  // Evidence (2026-12-11): absent from the OpenAI account's /v1/models; listed
  // as retired or shut down on the Anthropic and Google deprecation pages.
  const RETIRED = [
    'gpt-4.1-nano',
    'o3-mini',
    'o4-mini',
    'o3-pro',
    'gpt-5.3-chat',
    'gpt-4-turbo',
    'o1',
    'claude-3-5-sonnet-latest',
    'claude-3-5-sonnet-20241022',
    'claude-3-5-haiku-latest',
    'claude-3-5-haiku-20241022',
    'claude-3-opus-latest',
    'claude-3-opus-20240229',
    'claude-sonnet-4-latest',
    'claude-opus-4-latest',
    'gemini-1.5-pro',
    'gemini-1.5-flash',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-3-pro-preview',
  ];
  const isRetired = (id: string) =>
    RETIRED.some(
      (r) =>
        id === r ||
        id.endsWith(`/${r}`) ||
        id.endsWith(`/${r.replace(/-(latest|\d{8})$/, '')}`),
    );

  it('aliases, smart aliases, downgrade and family maps name none', () => {
    const named: string[] = [];
    for (const [k, v] of Object.entries(MODEL_MAPPING)) named.push(k, v.model);
    for (const env of [
      { OPENROUTER_API_KEY: 'x' },
      { ANTHROPIC_API_KEY: 'x' },
      { OPENAI_API_KEY: 'x' },
      {},
    ]) {
      for (const v of Object.values(
        buildSmartAliases(env as NodeJS.ProcessEnv).aliases,
      )) {
        named.push(v.model);
      }
    }
    for (const [k, v] of Object.entries(DEFAULT_DOWNGRADE_MAPPING))
      named.push(k, v);
    for (const to of Object.values(BUILT_IN_MODEL_MAPPING)) {
      for (const map of Object.values(to)) {
        for (const [k, v] of Object.entries(map)) named.push(k, v);
      }
    }
    expect(named.filter(isRetired)).toEqual([]);
  });
});

describe('current OpenAI models (Task 61.2)', () => {
  it('resolves each to OpenAI under its own id', () => {
    for (const id of [
      'gpt-5.6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
    ]) {
      expect(MODEL_MAPPING[id]).toEqual({ provider: 'openai', model: id });
      expect(resolveModel(id)).toEqual({ provider: 'openai', model: id });
    }
  });
});

describe('OpenRouter ids and current Claude models (Task 62)', () => {
  // OpenRouter writes Claude versions with dots (anthropic/claude-sonnet-4.6);
  // its public /api/v1/models listed no hyphenated form on 2026-12-11.
  const openrouterIds = (): string[] => {
    const ids: string[] = [];
    const mapping = BUILT_IN_MODEL_MAPPING as Record<
      string,
      Record<string, Record<string, string>>
    >;
    for (const [from, targets] of Object.entries(mapping)) {
      for (const [to, pairs] of Object.entries(targets)) {
        for (const [src, dst] of Object.entries(pairs)) {
          if (to === 'openrouter') ids.push(dst);
          if (from === 'openrouter') ids.push(src);
        }
      }
    }
    const smart = buildSmartAliases({ OPENROUTER_API_KEY: 'k' });
    for (const a of Object.values(smart.aliases)) ids.push(a.model);
    return ids;
  };

  it('names Claude models the way OpenRouter does', () => {
    const claude = openrouterIds().filter((id) => id.startsWith('anthropic/'));
    expect(claude.length).toBeGreaterThan(0);
    for (const id of claude) {
      expect(id).toMatch(/^anthropic\/claude-[a-z]+-\d+(\.\d+)?$/);
    }
  });

  it('maps the current Claude models for fallback and downgrade', () => {
    const toOpenRouter = BUILT_IN_MODEL_MAPPING.anthropic?.openrouter ?? {};
    expect(toOpenRouter['claude-opus-5-5']).toBe('anthropic/claude-opus-5.5');
    expect(toOpenRouter['claude-sonnet-5-5']).toBe(
      'anthropic/claude-sonnet-5.5',
    );
    expect(toOpenRouter['claude-haiku-5-5']).toBe('anthropic/claude-haiku-5.5');
    expect(DEFAULT_DOWNGRADE_MAPPING['claude-opus-5-5']).toBe(
      'claude-sonnet-5-5',
    );
    // Pairs whose request surface differs are left out on purpose.
    expect(DEFAULT_DOWNGRADE_MAPPING['claude-sonnet-5-5']).toBeUndefined();
    expect(DEFAULT_DOWNGRADE_MAPPING['claude-opus-4-8']).toBeUndefined();
  });
});
