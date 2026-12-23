/**
 * Outbound secret scan (Task 120).
 *
 * The keys in these tests are generated when the tests run: this file
 * holds no key-shaped literal that a repository scanner could report.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MIN_KEY_ENTROPY,
  SECRET_RULE_IDS,
  SECRET_SCAN_FILE,
  SecretScanRecorder,
  buildSecretScanReport,
  findingText,
  findingTotal,
  redactSecrets,
  redactionMarker,
  scanSecrets,
  secretAction,
  secretScanLines,
  shannonEntropy,
  type SecretScanRecord,
  type SecretScanSettings,
} from '../../src/routing/secret-scan.js';
import {
  SECRET_REDACTION_TRANSFORM,
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { RoutePlanner } from '../../src/gateway/route-planner.js';
import type { RoutingDecision } from '../../src/routing/index.js';
import { defaultConfig, type Config } from '../../src/config/index.js';
import { configSchema } from '../../src/config/schema.js';
import { isHotSetting } from '../../src/config/reload.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { runCli } from '../../src/cli/cli.js';
import { explainReport } from '../../src/cli/operator.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import type {
  Transport,
  TransportRequest,
  TransportResponse,
} from '../../src/providers/types.js';

/** Deterministic random text from an alphabet. */
function random(length: number, alphabet: string, seed: number): string {
  let state = seed * 2654435761 + 1;
  let out = '';
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet[(state >> 8) % alphabet.length];
  }
  return out;
}
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const LETTERS = B62.slice(0, 52);
const HEX = '0123456789abcdef';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** A key of each built-in rule's shape. */
const KEYS: Record<string, string> = {
  'anthropic-key': `sk-ant-${'api'}03-${random(93, B62, 1)}AA`,
  'openrouter-key': `sk-or-${'v1'}-${random(64, HEX, 2)}`,
  'openai-key': `sk-${'proj'}-${random(120, B62, 3)}`,
  'aws-access-key-id': `AK${'IA'}${random(16, B32, 4)}`,
  'github-token': `gh${'p'}_${random(36, B62, 5)}`,
  'github-fine-grained-token': `github_${'pat'}_${random(82, B62, 6)}`,
  'gitlab-token': `gl${'pat'}-${random(20, B62, 7)}`,
  'slack-token': `xo${'xb'}-${random(12, '0123456789', 8)}-${random(24, B62, 9)}`,
  'google-api-key': `AI${'za'}${random(35, B62, 10)}`,
  'stripe-key': `sk_${'live'}_${random(24, B62, 11)}`,
  'npm-token': `np${'m'}_${random(36, B62, 12)}`,
  'huggingface-token': `h${'f'}_${random(34, LETTERS, 13)}`,
  'xai-key': `xa${'i'}-${random(80, B62, 14)}`,
  'groq-key': `gs${'k'}_${random(52, B62, 15)}`,
};
const PEM = [
  `-----BEGIN RSA ${'PRIVATE'} KEY-----`,
  random(64, B62, 20),
  random(64, B62, 21),
  `${random(40, B62, 22)}==`,
  `-----END RSA ${'PRIVATE'} KEY-----`,
].join('\n');

const OFF = { generic: { enabled: false, minEntropy: 3.5, minLength: 20 } };
const GENERIC = { generic: { enabled: true, minEntropy: 3.5, minLength: 20 } };

/** A request body with the text in a user message, as JSON text. */
const body = (text: string) =>
  JSON.stringify({ messages: [{ role: 'user', content: text }] });

describe('scanSecrets', () => {
  it.each(Object.entries(KEYS))('finds a %s', (rule, key) => {
    expect(scanSecrets(body(`use ${key} for the call`), OFF)).toEqual([
      { rule, count: 1 },
    ]);
    // Also at the very start and end, and next to punctuation.
    expect(scanSecrets(key, OFF)).toEqual([{ rule, count: 1 }]);
    expect(scanSecrets(`key="${key}";`, OFF)).toEqual([{ rule, count: 1 }]);
  });

  it('has a test key for every built-in rule', () => {
    expect(
      [...Object.keys(KEYS), 'private-key', 'generic-secret'].sort(),
    ).toEqual([...SECRET_RULE_IDS].sort());
  });

  it('finds a private key block in JSON text', () => {
    expect(scanSecrets(body(`my key:\n${PEM}\nthanks`), OFF)).toEqual([
      { rule: 'private-key', count: 1 },
    ]);
    // The header alone, without its end, is not a key.
    expect(
      scanSecrets(body(`look for -----BEGIN ${'PRIVATE'} KEY----- lines`), OFF),
    ).toEqual([]);
  });

  it('counts each key, and lists the rules in a fixed order', () => {
    const second = `gh${'p'}_${random(36, B62, 70)}`;
    const text = body(
      `${KEYS['github-token']} ${KEYS['anthropic-key']} and ${second}`,
    );
    expect(scanSecrets(text, OFF)).toEqual([
      { rule: 'anthropic-key', count: 1 },
      { rule: 'github-token', count: 2 },
    ]);
  });

  it('reports the rule and the count, never the key', () => {
    const findings = scanSecrets(body(KEYS['openai-key']), OFF);
    expect(Object.keys(findings[0]).sort()).toEqual(['count', 'rule']);
    expect(findingText(findings)).toBe('openai-key');
    expect(findingText([{ rule: 'a', count: 2 }, ...findings])).toBe(
      'a x2, openai-key',
    );
  });

  it('ignores text that only looks like a key from far away', () => {
    for (const text of [
      // Too short to be real.
      `sk-ant-${'api'}03-test`,
      `gh${'p'}_abc123`,
      // Filler, not a key.
      `sk-ant-${'api'}03-${'x'.repeat(95)}`,
      `gh${'p'}_${'a'.repeat(36)}`,
      `gh${'p'}_${'ab'.repeat(18)}`,
      // The documentation key AWS itself publishes.
      `AK${'IA'}IOSFODNN7EXAMPLE`,
      `sk-${'proj'}-your_api_key_${random(60, B62, 30)}`,
      // Part of a longer word.
      `ri${KEYS['anthropic-key']}`,
      `x${KEYS['github-token']}`,
      `${KEYS['github-token']}extra`,
      // Ordinary prose and code.
      'task-anticipation risk-ant-hill npm_config_cache hf_hub_download xai-org',
    ]) {
      expect(scanSecrets(body(text), OFF), text.slice(0, 24)).toEqual([]);
    }
  });

  it('has an entropy floor between filler and random text', () => {
    expect(shannonEntropy('')).toBe(0);
    expect(shannonEntropy('aaaaaaaa')).toBe(0);
    expect(shannonEntropy('abababab')).toBe(1);
    expect(shannonEntropy('abcdefgh')).toBe(3);
    expect(shannonEntropy(random(40, B62, 40))).toBeGreaterThan(4);
    expect(MIN_KEY_ENTROPY).toBe(3);
  });
});

describe('the generic rule', () => {
  const secret = random(32, B62, 50);

  it('is off unless switched on', () => {
    const text = body(`DB_PASSWORD="${secret}"`);
    expect(scanSecrets(text, OFF)).toEqual([]);
    expect(scanSecrets(text, GENERIC)).toEqual([
      { rule: 'generic-secret', count: 1 },
    ]);
  });

  it('reads assignments in the forms a prompt has them', () => {
    for (const text of [
      `api_key = ${secret}`,
      `"apiKey": "${secret}"`,
      `MY_SERVICE_TOKEN: '${secret}'`,
      `export CLIENT_SECRET=${secret}`,
      `credentials=${secret}`,
    ]) {
      expect(scanSecrets(body(text), GENERIC), text.slice(0, 20)).toEqual([
        { rule: 'generic-secret', count: 1 },
      ]);
    }
  });

  it('wants a long value with enough entropy', () => {
    for (const text of [
      `password = ${secret.slice(0, 19)}`,
      `password = ${'a'.repeat(32)}`,
      `token = ${'abcabcabc'.repeat(4)}`,
      `the token count is high`,
      `username = ${secret}`,
    ]) {
      expect(scanSecrets(body(text), GENERIC), text.slice(0, 24)).toEqual([]);
    }
    // The limits are settings.
    expect(
      scanSecrets(body(`password = ${secret.slice(0, 19)}`), {
        generic: { enabled: true, minEntropy: 3.5, minLength: 12 },
      }),
    ).toHaveLength(1);
    expect(
      scanSecrets(body(`token = ${'abcabcabc'.repeat(4)}`), {
        generic: { enabled: true, minEntropy: 1.5, minLength: 20 },
      }),
    ).toHaveLength(1);
  });

  it('does not count a key twice that a built-in rule knows', () => {
    expect(
      scanSecrets(body(`api_key = "${KEYS['anthropic-key']}"`), GENERIC),
    ).toEqual([{ rule: 'anthropic-key', count: 1 }]);
  });
});

describe('redactSecrets', () => {
  it('replaces each key with a marker and leaves valid JSON', () => {
    const text = body(
      `first ${KEYS['github-token']} then "${KEYS['stripe-key']}" and\n${PEM}\nend`,
    );
    const { text: out, findings } = redactSecrets(text, OFF);
    expect(findings).toEqual(scanSecrets(text, OFF));
    expect(findingTotal(findings)).toBe(3);
    const parsed = JSON.parse(out) as { messages: Array<{ content: string }> };
    expect(parsed.messages[0].content).toBe(
      'first <redacted:github-token> then "<redacted:stripe-key>" and\n' +
        '<redacted:private-key>\nend',
    );
    for (const key of [KEYS['github-token'], KEYS['stripe-key']]) {
      expect(out).not.toContain(key);
    }
    expect(out).not.toContain('PRIVATE KEY');
    expect(redactionMarker('x')).toBe('<redacted:x>');
  });

  it('keeps the name and replaces the value for the generic rule', () => {
    const secret = random(32, B62, 60);
    const { text: out, findings } = redactSecrets(
      body(`"password": "${secret}", "user": "anna"`),
      GENERIC,
    );
    expect(findings).toEqual([{ rule: 'generic-secret', count: 1 }]);
    expect(
      (JSON.parse(out) as { messages: Array<{ content: string }> }).messages[0]
        .content,
    ).toBe('"password": "<redacted:generic-secret>", "user": "anna"');
  });

  it('returns the same text when there is nothing to replace', () => {
    const text = body(`nothing here, not even gh${'p'}_${'a'.repeat(36)}`);
    expect(redactSecrets(text, GENERIC)).toEqual({ text, findings: [] });
  });

  it('gives the same answer every time (no state between calls)', () => {
    const text = body(`${KEYS['npm-token']} ${KEYS['npm-token']}`);
    for (let i = 0; i < 3; i++) {
      expect(scanSecrets(text, OFF)).toEqual([{ rule: 'npm-token', count: 2 }]);
    }
  });
});

describe('secretAction', () => {
  const settings = (over: Partial<SecretScanSettings>): SecretScanSettings => ({
    enabled: true,
    action: 'log',
    providers: {},
    ...OFF,
    ...over,
  });

  it('is the provider`s own action, else the default, and allow when off', () => {
    const s = settings({
      action: 'redact',
      providers: { zai: 'refuse', openai: 'allow' },
    });
    expect(secretAction(s, 'zai')).toBe('refuse');
    expect(secretAction(s, 'openai')).toBe('allow');
    expect(secretAction(s, 'xai')).toBe('redact');
    // A provider id is a key of the record, not a property of every object.
    expect(secretAction(s, 'constructor')).toBe('redact');
    expect(
      secretAction(settings({ enabled: false, action: 'refuse' }), 'zai'),
    ).toBe('allow');
  });

  it('defaults to log only, with the generic rule off', () => {
    expect(defaultConfig().routing.secretScan).toEqual({
      enabled: true,
      action: 'log',
      providers: {},
      generic: { enabled: false, minEntropy: 3.5, minLength: 20 },
    });
    const parse = (secretScan: unknown) =>
      configSchema.safeParse({ routing: { secretScan } }).success;
    expect(parse({ action: 'allow' })).toBe(false);
    expect(parse({ providers: { zai: 'drop' } })).toBe(false);
    expect(parse({ providers: { zai: 'allow' } })).toBe(true);
    expect(parse({ rules: [] })).toBe(false);
    expect(isHotSetting('routing.secretScan')).toBe(true);
  });
});

const record = (over: Partial<SecretScanRecord>): SecretScanRecord => ({
  ts: '2026-12-20T10:00:00.000Z',
  requestId: 'r1',
  provider: 'zai',
  model: 'glm-5.2',
  action: 'log',
  findings: [{ rule: 'github-token', count: 1 }],
  chars: 1000,
  ...over,
});

describe('the secret scan report', () => {
  const since = new Date('2026-12-15T00:00:00Z');

  it('counts requests and matches per provider, rule and action', () => {
    const report = buildSecretScanReport(
      [
        record({}),
        record({
          requestId: 'r2',
          findings: [
            { rule: 'github-token', count: 3 },
            { rule: 'private-key', count: 1 },
          ],
        }),
        // The same request recorded again: still one request.
        record({
          requestId: 'r2',
          findings: [{ rule: 'github-token', count: 1 }],
        }),
        // The same request at a second provider.
        record({ requestId: 'r2', provider: 'xai', action: 'refuse' }),
        record({ requestId: 'old', ts: '2026-12-01T00:00:00.000Z' }),
      ],
      since,
    );
    expect(report).toEqual({
      requests: 2,
      rows: [
        {
          provider: 'zai',
          action: 'log',
          rule: 'github-token',
          requests: 2,
          matches: 5,
        },
        {
          provider: 'xai',
          action: 'refuse',
          rule: 'github-token',
          requests: 1,
          matches: 1,
        },
        {
          provider: 'zai',
          action: 'log',
          rule: 'private-key',
          requests: 1,
          matches: 1,
        },
      ],
    });
    expect(secretScanLines(report, 30)).toEqual([
      'Key-shaped strings in requests leaving for another provider, the last 30 days: 2 requests',
      '  requests  matches  provider      rule                        action',
      '         2        5  zai           github-token                sent, logged',
      '         1        1  xai           github-token                not sent',
      '         1        1  zai           private-key                 sent, logged',
    ]);
  });

  it('says so when there is nothing', () => {
    expect(secretScanLines(buildSecretScanReport([], since), 1)).toEqual([
      'No key-shaped strings were found in requests leaving for another provider in the last 1 day.',
    ]);
    expect(
      secretScanLines(
        buildSecretScanReport([record({ action: 'redact' })], since),
        2,
      )[2],
    ).toContain('sent redacted');
  });
});

let dir: string;
let savedHome: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-secrets-'));
  savedHome = process.env.AIPP_HOME;
  process.env.AIPP_HOME = dir;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.AIPP_HOME;
  else process.env.AIPP_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

const env = {
  ANTHROPIC_API_KEY: 'anthropic-env-key',
  ZAI_API_KEY: 'zk',
} as NodeJS.ProcessEnv;
const anthropicOk = JSON.stringify({
  id: 'msg_ok',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 3, output_tokens: 1 },
});
const chatOk = JSON.stringify({
  id: 'c1',
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: 'ok' },
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
});

type ScanConfig = Config['routing']['secretScan'];

/** Cascade mode: the models are tried in order, whatever the client asked. */
function cascade(
  models: string[],
  change: (scan: ScanConfig) => void = () => undefined,
): Config {
  const config = attestNoTraining(allowChinaHosted(defaultConfig()));
  config.routing.mode = 'cascade';
  (config.routing.cascade as Record<string, unknown>).models = models;
  change(config.routing.secretScan);
  return config;
}

let harnesses = 0;

function harness(
  config: Config,
  respond: (req: TransportRequest, n: number) => number = () => 200,
) {
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req): Promise<TransportResponse> => {
    sent.push(req);
    const status = respond(req, sent.length);
    if (status === 0) {
      // The connection broke before an answer: the kind of failure a hop
      // is tried again for.
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }
    return {
      status,
      headers: { 'content-type': 'application/json' },
      body:
        status !== 200
          ? '{"type":"error","error":{"type":"x","message":"upstream"}}'
          : req.url.includes('/chat/completions')
            ? chatOk
            : anthropicOk,
    };
  };
  harnesses += 1;
  const file = join(dir, `scan-${harnesses}.jsonl`);
  const recorder = new SecretScanRecorder({ file, flushIntervalMs: 0 });
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env }),
    transport,
    sleep: async () => {},
    secretScans: recorder,
  });
  const records = async (): Promise<SecretScanRecord[]> => {
    await recorder.flush();
    return existsSync(file)
      ? readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as SecretScanRecord)
      : [];
  };
  const toZai = () => sent.filter((r) => !r.url.includes('anthropic.com'));
  return { gateway, sent, records, toZai, file };
}

function ask(
  text: string,
  headers: Record<string, string> = {},
): GatewayRequest {
  return {
    method: 'POST',
    url: '/v1/messages',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: text }],
    }),
  };
}
const KEY = KEYS['github-token'];
const WITH_KEY = `deploy with ${KEY} please`;

describe('the scan in the gateway', () => {
  it('logs a key on its way to another provider, and sends the request as it is', async () => {
    const { gateway, toZai, records, file } = harness(cascade(['glm-5.2']));
    const res = await gateway.handle(ask(WITH_KEY));
    expect(res.status).toBe(200);
    expect(toZai()).toHaveLength(1);
    expect(toZai()[0].body).toContain(KEY);
    expect(res.headers['x-aipp-transform'] ?? '').not.toContain(
      SECRET_REDACTION_TRANSFORM,
    );
    const got = await records();
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      provider: 'zai',
      model: 'glm-5.2',
      action: 'log',
      findings: [{ rule: 'github-token', count: 1 }],
    });
    expect(got[0].requestId).toMatch(/\S/);
    expect(got[0].chars).toBe(ask(WITH_KEY).body.length);
    expect(Date.parse(got[0].ts)).toBeGreaterThan(Date.now() - 60_000);
    // The log holds the rule and the count, never the key.
    expect(readFileSync(file, 'utf8')).not.toContain(KEY);
  });

  it('records nothing for a request without a key', async () => {
    const { gateway, toZai, records } = harness(cascade(['glm-5.2']));
    await gateway.handle(ask('no secrets in here'));
    expect(toZai()).toHaveLength(1);
    expect(await records()).toEqual([]);
  });

  it('leaves the provider the client addressed alone, whatever the action', async () => {
    const { gateway, sent, records } = harness(
      cascade(['claude-sonnet-4-5'], (scan) => {
        scan.action = 'refuse';
      }),
    );
    const res = await gateway.handle(ask(WITH_KEY));
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('anthropic.com');
    expect(sent[0].body).toContain(KEY);
    expect(await records()).toEqual([]);
  });

  it('never looks at a hop on a subscription', () => {
    // A subscription request stays with the provider its model belongs
    // to, so the gateway cannot be made to send one elsewhere. The rule
    // is asked directly: whatever the provider, a subscription hop is
    // not scanned.
    const planner = new RoutePlanner({
      config: cascade(['glm-5.2'], (scan) => {
        scan.action = 'refuse';
      }),
      registry: buildProviderRegistry({ env }),
      transport: (async () => ({
        status: 200,
        headers: {},
        body: chatOk,
      })) as Transport,
    });
    const route = { requestedModel: 'claude-sonnet-4-5' } as RoutingDecision;
    expect(planner.secretScanAction(route, 'zai', 'subscription')).toBe(
      'allow',
    );
    expect(planner.secretScanAction(route, 'zai', 'configured')).toBe('refuse');
    expect(planner.secretScanAction(route, 'anthropic', 'configured')).toBe(
      'allow',
    );
  });

  it('refuse: the request does not go to that provider', async () => {
    const config = cascade(['glm-5.2'], (scan) => {
      scan.providers = { zai: 'refuse' };
    });
    const { gateway, sent, records } = harness(config);
    const res = await gateway.handle(ask(WITH_KEY));
    expect(sent).toEqual([]);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body).toContain(
      'the request holds key-shaped text (github-token) and zai is set to refuse it (routing.secretScan)',
    );
    expect(res.body).not.toContain(KEY);
    expect((await records()).map((r) => [r.provider, r.action])).toEqual([
      ['zai', 'refuse'],
    ]);

    // Without a key the same route is open.
    const clean = harness(config);
    expect((await clean.gateway.handle(ask('hello'))).status).toBe(200);
    expect(clean.toZai()).toHaveLength(1);
    expect(await clean.records()).toEqual([]);
  });

  it('refuse: a fallback that would carry the key is skipped, and the first error stands', async () => {
    const { gateway, sent, toZai, records } = harness(
      cascade(['claude-sonnet-4-5', 'glm-5.2'], (scan) => {
        scan.action = 'refuse';
      }),
      (req) => (req.url.includes('anthropic.com') ? 529 : 200),
    );
    const res = await gateway.handle(ask(WITH_KEY));
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(toZai()).toEqual([]);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await records()).map((r) => r.action)).toEqual(['refuse']);
  });

  it('redact: the provider gets markers, and the response says so', async () => {
    const config = cascade(['glm-5.2'], (scan) => {
      scan.providers = { zai: 'redact' };
    });
    const { gateway, toZai, records } = harness(config);
    const res = await gateway.handle(
      ask(`${WITH_KEY} and ${KEYS['npm-token']}`),
    );
    expect(res.status).toBe(200);
    const sentBody = toZai()[0].body ?? '';
    expect(sentBody).not.toContain(KEY);
    expect(sentBody).not.toContain(KEYS['npm-token']);
    expect(sentBody).toContain(
      'deploy with <redacted:github-token> please and <redacted:npm-token>',
    );
    expect(() => JSON.parse(sentBody) as unknown).not.toThrow();
    expect(res.headers['x-aipp-transform']).toContain(
      SECRET_REDACTION_TRANSFORM,
    );
    expect((await records())[0]).toMatchObject({
      action: 'redact',
      findings: [
        { rule: 'github-token', count: 1 },
        { rule: 'npm-token', count: 1 },
      ],
    });

    // Nothing to redact: nothing declared, nothing logged.
    const clean = harness(config);
    const plain = await clean.gateway.handle(ask('hello'));
    expect(plain.headers['x-aipp-transform'] ?? '').not.toContain(
      SECRET_REDACTION_TRANSFORM,
    );
    expect(await clean.records()).toEqual([]);
  });

  it('allow for one provider and off for all send without a look', async () => {
    for (const change of [
      (scan: ScanConfig) => {
        scan.action = 'refuse';
        scan.providers = { zai: 'allow' };
      },
      (scan: ScanConfig) => {
        scan.enabled = false;
        scan.action = 'refuse';
      },
    ]) {
      const { gateway, toZai, records } = harness(cascade(['glm-5.2'], change));
      expect((await gateway.handle(ask(WITH_KEY))).status).toBe(200);
      expect(toZai()[0].body).toContain(KEY);
      expect(await records()).toEqual([]);
    }
  });

  it('logs a finding once for a provider, however often the hop is tried', async () => {
    for (const action of ['log', 'redact'] as const) {
      const config = cascade(['glm-5.2'], (scan) => {
        scan.action = action;
      });
      config.routing.retry.maxRetries = 2;
      const { gateway, toZai, records } = harness(config, (_req, n) =>
        n === 1 ? 0 : 200,
      );
      const res = await gateway.handle(ask(WITH_KEY));
      expect(res.status, action).toBe(200);
      expect(toZai().length, action).toBeGreaterThanOrEqual(2);
      expect(await records(), action).toHaveLength(1);
    }
  });

  it('works without a recorder', async () => {
    const gateway = createGateway({
      config: cascade(['glm-5.2'], (scan) => {
        scan.action = 'redact';
      }),
      registry: buildProviderRegistry({ env }),
      transport: (async () => ({
        status: 200,
        headers: {},
        body: chatOk,
      })) as Transport,
      sleep: async () => {},
    });
    expect((await gateway.handle(ask(WITH_KEY))).status).toBe(200);
  });

  it('explain shows the scan for each hop that leaves', () => {
    const explain = (config: Config, text: string) => {
      const { gateway } = harness(config);
      const explanation = gateway.explain({
        surface: 'anthropic_messages',
        body: JSON.parse(ask(text).body) as Record<string, unknown>,
      });
      if (!explanation) throw new Error('no explanation');
      return explanation;
    };
    const both = ['claude-sonnet-4-5', 'glm-5.2'];
    const logged = explain(cascade(both), WITH_KEY);
    expect(logged.hops.map((h) => h.secretScan)).toEqual([
      undefined,
      { action: 'log', findings: [{ rule: 'github-token', count: 1 }] },
    ]);
    expect(logged.hops[1].eligibility.status).toBe('allowed');

    const refused = explain(
      cascade(both, (scan) => {
        scan.action = 'refuse';
      }),
      WITH_KEY,
    );
    expect(refused.hops[1].eligibility).toEqual({
      status: 'disallowed',
      reason:
        'the request holds key-shaped text (github-token) and zai is set to refuse it (routing.secretScan)',
    });
    expect(refused.hops[0].eligibility.status).toBe('allowed');

    const redact = (text: string) =>
      explain(
        cascade(both, (scan) => {
          scan.action = 'redact';
        }),
        text,
      ).hops[1];
    expect(redact(WITH_KEY).transforms).toContain(SECRET_REDACTION_TRANSFORM);
    expect(redact('hello').transforms).not.toContain(
      SECRET_REDACTION_TRANSFORM,
    );
    expect(redact('hello').secretScan).toEqual({
      action: 'redact',
      findings: [],
    });

    const off = explain(
      cascade(both, (scan) => {
        scan.enabled = false;
      }),
      WITH_KEY,
    );
    expect(off.hops.map((h) => h.secretScan)).toEqual([undefined, undefined]);

    const lines = (e: typeof logged) =>
      explainReport(e, {
        budget: defaultConfig().budget,
        liability: [],
      }).lines.join('\n');
    expect(lines(logged)).toContain(
      'secret scan: log; this request holds github-token',
    );
    expect(lines(explain(cascade(both), 'hello'))).toContain(
      'secret scan: log; this request holds no key-shaped text',
    );
    expect(lines(logged)).not.toContain(KEY);
  });
});

describe('the scan log in the runtime and the CLI', () => {
  it('the runtime writes secret-scan.jsonl', async () => {
    const config = cascade(['glm-5.2']);
    (config.providers as Record<string, unknown>).zai = {
      enabled: true,
      allowPrivateNetwork: false,
      credential: { type: 'env', name: 'AIPP_TEST_SCAN_KEY' },
    };
    process.env.AIPP_TEST_SCAN_KEY = 'zk';
    const runtime = createGatewayRuntime(config, {
      home: dir,
      transport: (async () => ({
        status: 200,
        headers: {},
        body: chatOk,
      })) as Transport,
      startProxy: false,
      warn: () => undefined,
    });
    try {
      expect((await runtime.gateway.handle(ask(WITH_KEY))).status).toBe(200);
    } finally {
      await runtime.stop();
      delete process.env.AIPP_TEST_SCAN_KEY;
    }
    const text = readFileSync(join(dir, SECRET_SCAN_FILE), 'utf8');
    expect(text).toContain('"rule":"github-token"');
    expect(text).not.toContain(KEY);

    const out: string[] = [];
    expect(
      await runCli(['policy', 'secrets'], {
        io: { out: (l) => out.push(l), err: (l) => out.push(l) },
      }),
    ).toBe(0);
    expect(out[0]).toBe(
      'Key-shaped strings in requests leaving for another provider, the last 30 days: 1 request',
    );
    expect(out[2]).toMatch(/^\s+1\s+1\s+zai\s+github-token\s+sent, logged$/);
  });

  it('aipp policy secrets copes with no log, a torn line and a wrong call', async () => {
    const run = async (...args: string[]) => {
      const out: string[] = [];
      const code = await runCli(['policy', 'secrets', ...args], {
        io: { out: (l) => out.push(l), err: (l) => out.push(l) },
      });
      return { code, text: out.join('\n') };
    };
    expect((await run()).text).toContain('No key-shaped strings were found');
    writeFileSync(
      join(dir, SECRET_SCAN_FILE),
      `${JSON.stringify(record({ ts: new Date().toISOString() }))}\n{"ts": "torn\n\n{"provider":"zai"}\n` +
        `${JSON.stringify(record({ requestId: 'old', ts: '2020-01-01T00:00:00.000Z' }))}\n`,
    );
    const ok = await run('--days', '3');
    expect(ok.code).toBe(0);
    expect(ok.text).toContain('the last 3 days: 1 request\n');
    for (const args of [['--days', '0'], ['--days'], ['extra']]) {
      const bad = await run(...args);
      expect(bad.code, args.join(' ')).toBe(2);
      expect(bad.text).toContain('usage: aipp policy secrets');
    }
  });
});
