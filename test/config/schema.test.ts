/**
 * Unit tests for config schema v1 (epic AIPP-2, subtask 2.3).
 */

import { describe, it, expect } from 'vitest';
import {
  CONFIG_VERSION,
  configSchema,
  credentialRefSchema,
  defaultConfig,
} from '../../src/config/schema.js';

describe('defaultConfig', () => {
  const cfg = defaultConfig();

  it('applies the documented defaults', () => {
    expect(cfg.version).toBe(CONFIG_VERSION);
    expect(cfg.server).toMatchObject({
      port: 4100,
      host: '127.0.0.1',
      accessToken: null,
    });
    expect(cfg.protocols).toEqual({
      anthropicMessages: true,
      openaiChat: true,
      chatDefaultMaxTokens: 4096,
      chatStreamUsage: true,
      openaiResponses: { enabled: true, allowedHostedTools: [] },
    });
    expect(cfg.contentLog).toEqual({
      enabled: true,
      retentionDays: 7,
      maxEntries: 10000,
      maxBytes: 500 * 1024 * 1024,
      pruneIntervalMinutes: 60,
    });
    expect(cfg.routing.mode).toBe('standard');
    expect(cfg.integrations.tokemetry.enabled).toBe(false);
    expect(cfg.integrations.tokemetry.project.mode).toBe('hash');
    // Off by default since Task 29 (OD-4).
    expect(cfg.cache.enabled).toBe(false);
  });

  it('defaults cross-provider cascade trigger statuses', () => {
    expect(cfg.routing.crossProviderCascade.triggerStatuses).toEqual([
      429, 529, 503,
    ]);
  });

  it('defaults the budget-downgrade block to disabled at 80%', () => {
    expect(cfg.routing.downgrade).toMatchObject({
      enabled: false,
      thresholdPercent: 80,
      mapping: {},
    });
  });
});

describe('server validation', () => {
  it('rejects an out-of-range port', () => {
    expect(configSchema.safeParse({ server: { port: 70000 } }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ server: { port: 0 } }).success).toBe(false);
  });

  it('caps the prune interval below the Node timer overflow (Task 85 review)', () => {
    const ok = (m: number) =>
      configSchema.safeParse({ contentLog: { pruneIntervalMinutes: m } })
        .success;
    expect(ok(35791)).toBe(true);
    // 30 days: past 2^31-1 ms, which Node would run every 1 ms.
    expect(ok(43200)).toBe(false);
  });

  it('accepts a nullable access token', () => {
    const parsed = configSchema.parse({ server: { accessToken: 'secret' } });
    expect(parsed.server.accessToken).toBe('secret');
  });
});

describe('credentialRef', () => {
  it('requires name for env and path for file', () => {
    expect(
      credentialRefSchema.safeParse({ type: 'env', name: 'ANTHROPIC_API_KEY' })
        .success,
    ).toBe(true);
    expect(
      credentialRefSchema.safeParse({ type: 'file', path: '/creds.json' })
        .success,
    ).toBe(true);
    expect(credentialRefSchema.safeParse({ type: 'env' }).success).toBe(false);
    expect(
      credentialRefSchema.safeParse({ type: 'other', name: 'x' }).success,
    ).toBe(false);
  });
});

describe('providers', () => {
  it('validates openai-compatible custom entries via catchall', () => {
    const parsed = configSchema.parse({
      providers: {
        anthropic: { credential: { type: 'env', name: 'ANTHROPIC_API_KEY' } },
        'my-openai-compat': {
          baseUrl: 'https://example.com/v1',
          credential: { type: 'file', path: '/c' },
        },
      },
    });
    expect(parsed.providers['my-openai-compat']).toMatchObject({
      enabled: true,
    });
  });

  it('rejects a malformed provider credential', () => {
    expect(
      configSchema.safeParse({
        providers: { openai: { credential: { type: 'env' } } },
      }).success,
    ).toBe(false);
  });
});

describe('routing / tokemetry enums', () => {
  it('rejects an unknown routing mode', () => {
    expect(configSchema.safeParse({ routing: { mode: 'nope' } }).success).toBe(
      false,
    );
  });

  it('rejects an unknown tokemetry project mode', () => {
    expect(
      configSchema.safeParse({
        integrations: { tokemetry: { project: { mode: 'nope' } } },
      }).success,
    ).toBe(false);
  });
});

describe('version', () => {
  it('rejects a non-v1 config', () => {
    expect(configSchema.safeParse({ version: 2 }).success).toBe(false);
  });
});

describe('unknown-key preservation', () => {
  it('preserves unknown top-level keys via passthrough', () => {
    const parsed = configSchema.parse({
      experimental: { flag: true },
    }) as Record<string, unknown>;
    expect(parsed.experimental).toEqual({ flag: true });
  });
});

describe('providers.<id>.timeouts (Task 104)', () => {
  it('is absent by default, so the adapter defaults apply', () => {
    const parsed = configSchema.parse({});
    for (const provider of Object.values(parsed.providers)) {
      expect((provider as { timeouts?: unknown }).timeouts).toBeUndefined();
    }
  });

  it('accepts any subset of the four timeouts', () => {
    const parsed = configSchema.parse({
      providers: { anthropic: { timeouts: { streamIdleMs: 30000 } } },
    });
    expect(
      (parsed.providers.anthropic as { timeouts?: unknown }).timeouts,
    ).toEqual({ streamIdleMs: 30000 });
  });

  it('rejects zero, a fraction and a misspelt key', () => {
    for (const timeouts of [
      { connectMs: 0 },
      { requestMs: 1.5 },
      { streamIdleMS: 1000 },
    ]) {
      expect(
        configSchema.safeParse({ providers: { anthropic: { timeouts } } })
          .success,
        JSON.stringify(timeouts),
      ).toBe(false);
    }
  });
});
