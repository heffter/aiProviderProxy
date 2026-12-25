/**
 * Per-project data-region rule (Task 69, owner Decision 2, 2026-12-12):
 * China-hosted providers are refused unless the project is allowlisted.
 */
import { describe, it, expect } from 'vitest';
import {
  awsDataRegion,
  checkDataRegion,
  projectFromHeader,
  regionOf,
  type DataRegionConfig,
} from '../../src/routing/data-region.js';

const base: DataRegionConfig = {
  default: ['us', 'eu', 'global', 'local'],
  projects: {},
  providers: {},
  models: [],
};

describe('regionOf', () => {
  it('knows the built-in providers', () => {
    expect(regionOf(base, 'anthropic', 'claude-opus-5-5')).toBe('us');
    expect(regionOf(base, 'deepseek', 'deepseek-chat')).toBe('cn');
    expect(regionOf(base, 'zai', 'glm-5.3')).toBe('cn');
    expect(regionOf(base, 'mistral', 'devstral-2')).toBe('eu');
    expect(regionOf(base, 'ollama', 'llama3')).toBe('local');
  });

  it('rates OpenRouter by the model vendor prefix', () => {
    expect(regionOf(base, 'openrouter', 'deepseek/deepseek-v4')).toBe('cn');
    expect(regionOf(base, 'openrouter', 'moonshotai/kimi-k3')).toBe('cn');
    expect(regionOf(base, 'openrouter', 'anthropic/claude-sonnet-5-5')).toBe(
      'us',
    );
  });

  it('has no region for an OpenRouter vendor it does not know (Task 142)', () => {
    expect(regionOf(base, 'openrouter', 'openrouter/auto')).toBeUndefined();
    expect(regionOf(base, 'openrouter', 'tencent/hunyuan')).toBeUndefined();
  });

  it('knows nothing about an OpenRouter preset, whatever stands before it (Task 145)', () => {
    const model = 'openai/gpt-4o@preset/mine';
    expect(regionOf(base, 'openrouter', model)).toBeUndefined();
    const wide = {
      ...base,
      providers: { openrouter: 'us' },
      models: [
        { provider: 'openrouter', modelPrefix: 'openai/', region: 'us' },
      ],
    };
    expect(regionOf(wide, 'openrouter', model)).toBeUndefined();
    const named = {
      ...base,
      models: [{ provider: 'openrouter', modelPrefix: model, region: 'us' }],
    };
    expect(regionOf(named, 'openrouter', model)).toBe('us');
  });

  it('rates Bedrock by its profile, else by the AWS Region it is called in (Task 142)', () => {
    const rate = (model: string, region?: string) =>
      regionOf(base, 'bedrock', model, awsDataRegion(region));
    expect(rate('anthropic.claude', 'eu-central-1')).toBe('eu');
    expect(rate('anthropic.claude', 'ap-south-1')).toBe('apac');
    expect(rate('us.anthropic.claude', 'eu-central-1')).toBe('us');
    expect(rate('apac.anthropic.claude', 'us-east-1')).toBe('apac');
    expect(rate('anthropic.claude')).toBe('us');
  });

  it('rates a Bedrock global inference profile as global', () => {
    expect(regionOf(base, 'bedrock', 'global.amazon.ergo-1.0')).toBe('global');
    expect(regionOf(base, 'bedrock', 'us.amazon.ergo-1.0')).toBe('us');
  });

  it('lets config override providers and models, longest prefix first', () => {
    const cfg: DataRegionConfig = {
      ...base,
      providers: { together: 'eu', custom: 'us' },
      models: [
        { provider: 'openrouter', modelPrefix: 'qwen/', region: 'us' },
        { provider: 'openrouter', modelPrefix: 'qwen/qwen3-max', region: 'cn' },
      ],
    };
    expect(regionOf(cfg, 'together', 'x')).toBe('eu');
    expect(regionOf(cfg, 'custom', 'x')).toBe('us');
    expect(regionOf(cfg, 'openrouter', 'qwen/qwen3-coder')).toBe('us');
    expect(regionOf(cfg, 'openrouter', 'qwen/qwen3-max-2')).toBe('cn');
  });

  it('has no region for an unknown provider', () => {
    expect(regionOf(base, 'somebody', 'm')).toBeUndefined();
  });
});

describe('checkDataRegion', () => {
  it('refuses China-hosted by default, with and without a project', () => {
    const none = checkDataRegion(base, {
      provider: 'deepseek',
      model: 'deepseek-chat',
    });
    expect(none.allowed).toBe(false);
    expect(none.reason).toBe('region:denied:cn:project=none:deepseek');
    const named = checkDataRegion(base, {
      provider: 'deepseek',
      model: 'deepseek-chat',
      project: 'client-app',
    });
    expect(named.allowed).toBe(false);
    expect(named.reason).toBe('region:denied:cn:project=client-app:deepseek');
  });

  it('allows China-hosted for an allowlisted project only', () => {
    const cfg: DataRegionConfig = {
      ...base,
      projects: { aiProviderProxy: ['us', 'eu', 'global', 'local', 'cn'] },
    };
    expect(
      checkDataRegion(cfg, {
        provider: 'zai',
        model: 'glm-5.3',
        project: 'aiProviderProxy',
      }).allowed,
    ).toBe(true);
    expect(
      checkDataRegion(cfg, {
        provider: 'zai',
        model: 'glm-5.3',
        project: 'other',
      }).allowed,
    ).toBe(false);
  });

  it('allows US providers for any project', () => {
    expect(
      checkDataRegion(base, { provider: 'anthropic', model: 'claude-x' })
        .allowed,
    ).toBe(true);
  });

  it('refuses a provider whose region is unknown', () => {
    const d = checkDataRegion(base, { provider: 'somebody', model: 'm' });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('region:unknown:project=none:somebody');
  });
});

describe('projectFromHeader', () => {
  it('accepts a plain project name', () => {
    expect(projectFromHeader(' aiProviderProxy ')).toBe('aiProviderProxy');
    expect(projectFromHeader('my.repo_2-x')).toBe('my.repo_2-x');
  });

  it('treats a missing or malformed value as no project', () => {
    expect(projectFromHeader(undefined)).toBeUndefined();
    expect(projectFromHeader('')).toBeUndefined();
    expect(projectFromHeader('a b')).toBeUndefined();
    expect(projectFromHeader('x'.repeat(129))).toBeUndefined();
    expect(projectFromHeader('../etc')).toBeUndefined();
  });
});
