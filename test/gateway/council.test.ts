/**
 * `POST /api/council` (Task 74.2): each stage is an ordinary request through
 * the gateway, sent with aipp's own keys, priced from the snapshot.
 */
import { describe, expect, it } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import type {
  Transport,
  TransportRequest,
  TransportResponse,
} from '../../src/providers/types.js';
import type { PriceSnapshot } from '../../src/ops/pricing/snapshot.js';
import type { PriceSource } from '../../src/ops/pricing/store.js';
import { familyOf } from '../../src/council/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalKeyGate, createLocalKey } from '../../src/clients/local-keys.js';

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-configured',
  OPENAI_API_KEY: 'sk-openai-configured',
} as NodeJS.ProcessEnv;

const snapshot: PriceSnapshot = {
  schemaVersion: 1,
  source: 'tokemetry',
  fetchedAt: '2026-12-12T00:00:00Z',
  expiresAt: '2099-01-01T00:00:00Z',
  activeOn: '2026-12-12',
  models: {
    'anthropic/claude-opus-5-5': { input: 4e-6, output: 2e-5 },
    'openai/gpt-6.2-sol': { input: 3e-6, output: 1.5e-5 },
  },
};
const pricing: PriceSource = {
  current: () => snapshot,
  stats: () => ({}) as ReturnType<PriceSource['stats']>,
  refreshIfExpired: () => undefined,
};

function anthropicReply(text: string) {
  return JSON.stringify({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 50 },
  });
}

function setup(
  tweak: (c: Config) => void = () => undefined,
  extra: Partial<Parameters<typeof createGateway>[0]> = {},
) {
  const config = defaultConfig();
  config.routing.retry.maxAttempts = 1;
  config.council = { ...config.council, enabled: true };
  tweak(config);
  const requests: TransportRequest[] = [];
  let answers = 0;
  const transport: Transport = async (req): Promise<TransportResponse> => {
    requests.push(req);
    if (req.url.includes('openai.com')) {
      return {
        status: 200,
        headers: { 'x-request-id': 'r' },
        body: JSON.stringify({
          id: 'chatcmpl-1',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  'Response B is best.\n\nFINAL RANKING:\n1. Response B\n2. Response A\n3. Response C',
              },
            },
          ],
          usage: { prompt_tokens: 300, completion_tokens: 80 },
        }),
      };
    }
    const prompt = (
      JSON.parse(req.body ?? '{}') as { messages: Array<{ content: string }> }
    ).messages[0].content;
    answers++;
    return {
      status: 200,
      headers: { 'request-id': 'r' },
      body: anthropicReply(
        prompt.startsWith('You are the Chairman')
          ? 'the synthesis'
          : `answer-${answers}`,
      ),
    };
  };
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    pricing,
    ...extra,
  });
  const ask = (body: unknown, headers: Record<string, string> = {}) =>
    gateway.handle({
      method: 'POST',
      url: '/api/council',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  return { ask, requests };
}

describe('council family', () => {
  it('groups models by family', () => {
    expect(familyOf('claude-opus-5-5')).toBe('anthropic');
    expect(familyOf('gpt-6.2-sol')).toBe('openai');
    expect(familyOf('o4-mini')).toBe('openai');
    expect(familyOf('gemini-3.8-flash')).toBe('google');
    expect(familyOf('deepseek-v4')).toBe('deepseek');
  });
});

describe('POST /api/council', () => {
  it('runs Self-MoA through the gateway with its own keys', async () => {
    const { ask, requests } = setup();
    const res = await ask(
      { question: 'How should I shard this table?' },
      { authorization: 'Bearer sk-ant-oat01-client-subscription' },
    );
    expect(res.status).toBe(200);
    const result = JSON.parse(res.body) as {
      answer: string;
      source: string;
      costUsd: number;
      stages: Array<{ stage: string; model: string }>;
    };
    expect(result.answer).toBe('the synthesis');
    expect(result.source).toBe('chairman');
    expect(result.stages.map((s) => `${s.stage}:${s.model}`)).toEqual([
      'propose:claude-opus-5-5',
      'propose:claude-opus-5-5',
      'propose:claude-opus-5-5',
      'judge:gpt-6.2-sol',
      'chair:claude-opus-5-5',
    ]);
    // 4 Opus calls of 100 in / 50 out, one judge call of 300 in / 80 out.
    expect(result.costUsd).toBeCloseTo(
      4 * (100 * 4e-6 + 50 * 2e-5) + (300 * 3e-6 + 80 * 1.5e-5),
    );
    expect(requests).toHaveLength(5);
    // aipp's own keys, never the caller's subscription token (D-012).
    for (const r of requests) {
      expect(JSON.stringify(r.headers)).not.toContain('sk-ant-oat01');
    }
    expect(requests[0].headers['x-api-key']).toBe('sk-ant-api03-configured');
    expect(requests[3].headers.authorization).toBe(
      'Bearer sk-openai-configured',
    );
  });

  it('is off unless enabled', async () => {
    const { ask, requests } = setup((c) => {
      c.council.enabled = false;
    });
    const res = await ask({ question: 'Q?' });
    expect(res.status).toBe(403);
    expect(requests).toHaveLength(0);
  });

  it('rejects a bad body', async () => {
    const { ask } = setup();
    expect((await ask({ question: '' })).status).toBe(400);
    expect((await ask({ question: 'Q?', extra: 1 })).status).toBe(400);
  });

  it('refuses a council whose model has no price', async () => {
    const { ask, requests } = setup((c) => {
      c.council.judges = ['gpt-unpriced'];
    });
    const res = await ask({ question: 'Q?' });
    expect(res.status).toBe(422);
    expect(res.body).toContain('no price');
    // Nothing was asked, so nothing was spent (Task 146).
    expect(JSON.parse(res.body)).toMatchObject({ costUsd: 0 });
    expect(requests).toHaveLength(0);
  });

  it('never raises the configured cap', async () => {
    const { ask, requests } = setup((c) => {
      c.council.maxCostUsd = 0.0001;
    });
    const res = await ask({ question: 'Q?', maxCostUsd: 100 });
    expect(res.status).toBe(422);
    expect(res.body).toContain('cap');
    expect(requests).toHaveLength(0);
  });

  it('its own requests carry the local key of the caller (Task 122)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'aipp-council-key-'));
    try {
      const { key } = createLocalKey(home, 'council-user');
      // Required mode: a stage request without the caller's key would be
      // refused, and the council with it.
      const { ask, requests } = setup(
        (c) => {
          c.server.localKeys.mode = 'required';
        },
        { localKeys: new LocalKeyGate(home) },
      );
      expect((await ask({ question: 'Q?' })).status).toBe(401);
      expect(requests).toHaveLength(0);
      const res = await ask({ question: 'Q?' }, { 'x-aipp-key': key });
      expect(res.status).toBe(200);
      expect(requests.length).toBeGreaterThan(1);
      for (const r of requests) {
        expect(JSON.stringify(r.headers)).not.toContain(key);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('needs the gateway token off loopback', async () => {
    const { ask, requests } = setup((c) => {
      c.server = { ...c.server, host: '0.0.0.0', accessToken: 'gw-token-xx' };
    });
    expect((await ask({ question: 'Q?' })).status).toBe(401);
    expect(requests).toHaveLength(0);
  });
});
