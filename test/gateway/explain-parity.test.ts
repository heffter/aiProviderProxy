/**
 * `aipp policy explain` matches the live route (Task 58, review L4): a
 * subscription token pins the Messages route, and a budget downgrade is
 * shown on the primary hop.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;

function complexity(): Config {
  const config = defaultConfig();
  config.routing.mode = 'complexity';
  (config.routing.complexity as Record<string, unknown>).enabled = true;
  (config.routing.complexity as Record<string, unknown>).complex = 'glm-5.2';
  (config.routing.complexity as Record<string, unknown>).simple = 'glm-5.2';
  return config;
}

const gateway = (config: Config) =>
  createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport: async () => {
      throw new Error('never dispatched');
    },
  });

const body = {
  model: 'claude-sonnet-4-6',
  max_tokens: 100,
  messages: [{ role: 'user', content: 'hello' }],
};

describe('policy explain parity (Task 58)', () => {
  it('pins a subscription request to the requested model', () => {
    const g = gateway(complexity());
    const open = g.explain({ surface: 'anthropic_messages', body });
    expect(open?.hops[0].provider).toBe('zai'); // complexity rewrite
    const sub = g.explain({
      surface: 'anthropic_messages',
      body,
      headers: { authorization: 'Bearer sk-ant-oat01-subscription' },
    });
    expect(sub?.pinned).toBe(true);
    expect(sub?.hops.map((h) => `${h.provider}/${h.model}`)).toEqual([
      'anthropic/claude-sonnet-4-6',
    ]);
  });

  it('shows the downgrade a reached budget ceiling applies', () => {
    const g = gateway(defaultConfig());
    const e = g.explain({
      surface: 'anthropic_messages',
      body,
      budget: {
        percent: 0,
        breach: { model: 'claude-haiku-4-5', breachType: 'hourly' },
      },
    });
    expect(e?.downgrade).toMatchObject({
      from: 'claude-sonnet-4-6',
      to: 'claude-haiku-4-5',
    });
    expect(e?.hops[0].model).toBe('claude-haiku-4-5');
  });

  it('shows the threshold downgrade routing.downgrade applies', () => {
    const config = defaultConfig();
    config.routing.downgrade.enabled = true;
    const e = gateway(config).explain({
      surface: 'anthropic_messages',
      body,
      budget: { percent: 90 },
    });
    expect(e?.downgrade?.to).toBe('claude-haiku-4-5');
    expect(e?.hops[0].model).toBe('claude-haiku-4-5');
  });
});
