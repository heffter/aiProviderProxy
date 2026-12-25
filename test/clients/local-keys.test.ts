/**
 * Local keys (Task 122): the key store, the gate the gateway asks, what
 * each key spent, the gateway's handling of a request with a key, and
 * `aipp key`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultConfig, type Config } from '../../src/config/index.js';
import { configSchema } from '../../src/config/schema.js';
import { routingForKey } from '../../src/config/presets.js';
import { isHotSetting } from '../../src/config/reload.js';
import { STATE_FILES, isRestrictedToUser } from '../../src/config/security.js';
import {
  KEY_RECHECK_MS,
  LOCAL_KEYS_FILE,
  LOCAL_KEY_HEADER,
  LOCAL_KEY_PREFIX,
  LocalKeyError,
  LocalKeyGate,
  createLocalKey,
  hashLocalKey,
  keyAllowsModel,
  localKeysPath,
  modelMatches,
  readLocalKeys,
  revokeLocalKey,
  stripLocalKey,
  type KeyReading,
  type LocalKeyRecord,
} from '../../src/clients/local-keys.js';
import {
  KEY_SPEND_KEEP_DAYS,
  LOCAL_KEY_SPEND_FILE,
  LocalKeySpend,
  LocalKeySpendSink,
  keySpendPath,
  keyUse,
  readKeySpend,
  utcDay,
} from '../../src/clients/key-spend.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { runCli } from '../../src/cli/cli.js';
import { mapToIngest } from '../../src/integrations/tokemetry/mapper.js';
import { summarize } from '../../src/ops/dashboard/data.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-keys-'));
  process.env.AIPP_TEST_KEYS_PROVIDER = 'provider-credential-for-tests';
});

afterEach(() => {
  delete process.env.AIPP_TEST_KEYS_PROVIDER;
  rmSync(home, { recursive: true, force: true });
});

const T0 = Date.parse('2026-12-23T10:00:00.000Z');

describe('the key store', () => {
  it('makes a key, keeps its hash and never the key', () => {
    const { key, record } = createLocalKey(home, 'codex', {}, T0);
    expect(key.startsWith(LOCAL_KEY_PREFIX)).toBe(true);
    expect(key).toMatch(/^aippk_[A-Za-z0-9_-]{43}$/);
    expect(record).toEqual({
      id: record.id,
      label: 'codex',
      hash: hashLocalKey(key),
      createdAt: '2026-12-23T10:00:00.000Z',
    });
    expect(record.id).toMatch(/^[0-9a-f]{8}$/);
    const text = readFileSync(localKeysPath(home), 'utf8');
    expect(text).not.toContain(key);
    expect(text).toContain(record.hash);
    expect(localKeysPath(home)).toBe(join(home, LOCAL_KEYS_FILE));
    expect(isRestrictedToUser(localKeysPath(home))).not.toBe(false);
    expect(existsSync(`${localKeysPath(home)}.${process.pid}.tmp`)).toBe(false);
    expect(readLocalKeys(home)).toEqual([record]);
    // Two keys are never the same.
    expect(createLocalKey(home, 'other', {}, T0).key).not.toBe(key);
    expect(readLocalKeys(home)).toHaveLength(2);
  });

  it('stores the limits a key is made with', () => {
    const { record } = createLocalKey(
      home,
      'scripts',
      { models: ['claude-haiku-*', 'glm-5.2'], dailyUsd: 2, monthlyUsd: 20 },
      T0,
    );
    expect(record.models).toEqual(['claude-haiku-*', 'glm-5.2']);
    expect(record.dailyUsd).toBe(2);
    expect(record.monthlyUsd).toBe(20);
    expect(readLocalKeys(home)[0]).toEqual(record);
    // A list that allows nothing is not stored as a list.
    expect(
      createLocalKey(home, 'empty', { models: [] }, T0).record.models,
    ).toBeUndefined();
  });

  it('refuses a label that is not one, or that is in use', () => {
    for (const label of ['', 'Codex', '-x', 'a b', 'a/b', 'x'.repeat(49)]) {
      expect(() => createLocalKey(home, label), label).toThrow(LocalKeyError);
    }
    expect(existsSync(localKeysPath(home))).toBe(false);
    createLocalKey(home, 'x'.repeat(48));
    createLocalKey(home, 'a.b_c-1');
    expect(() => createLocalKey(home, 'a.b_c-1')).toThrow(
      'a key with the label "a.b_c-1" exists',
    );
    expect(readLocalKeys(home)).toHaveLength(2);
  });

  it('revokes by label or id, keeps the record, and frees the label', () => {
    const a = createLocalKey(home, 'one', {}, T0).record;
    const b = createLocalKey(home, 'two', {}, T0).record;
    const revoked = revokeLocalKey(home, 'one', T0 + 60_000);
    expect(revoked.id).toBe(a.id);
    expect(revoked.revokedAt).toBe('2026-12-23T10:01:00.000Z');
    expect(revokeLocalKey(home, b.id, T0).label).toBe('two');
    expect(readLocalKeys(home).map((k) => Boolean(k.revokedAt))).toEqual([
      true,
      true,
    ]);
    // Revoked already, or never there.
    expect(() => revokeLocalKey(home, 'one')).toThrow(
      'no valid key with the label or id "one"',
    );
    expect(() => revokeLocalKey(home, 'nobody')).toThrow(LocalKeyError);
    // The label can be used again; the old record stays beside the new.
    const again = createLocalKey(home, 'one', {}, T0).record;
    expect(again.hash).not.toBe(a.hash);
    expect(readLocalKeys(home).filter((k) => k.label === 'one')).toHaveLength(
      2,
    );
  });

  it('says so when the file is damaged, and skips what is not a record', () => {
    expect(readLocalKeys(home)).toEqual([]);
    writeFileSync(localKeysPath(home), '{ torn');
    expect(() => readLocalKeys(home)).toThrow('is not readable as JSON');
    writeFileSync(localKeysPath(home), '{"version":1}');
    expect(() => readLocalKeys(home)).toThrow('holds no "keys" list');
    const good = {
      id: 'aaaaaaaa',
      label: 'good',
      hash: 'a'.repeat(64),
      createdAt: 'then',
      models: ['m', 5, ''],
      dailyUsd: -1,
      monthlyUsd: '3',
      revokedAt: 7,
      note: 'unknown fields are dropped',
    };
    writeFileSync(
      localKeysPath(home),
      JSON.stringify({
        keys: [
          good,
          null,
          'text',
          { ...good, hash: 'short' },
          { ...good, label: 5 },
          { ...good, id: undefined },
        ],
      }),
    );
    expect(readLocalKeys(home)).toEqual([
      {
        id: 'aaaaaaaa',
        label: 'good',
        hash: 'a'.repeat(64),
        createdAt: 'then',
        models: ['m'],
      },
    ]);
  });

  it('is among the private state files', () => {
    expect(STATE_FILES).toContain(LOCAL_KEYS_FILE);
    expect(STATE_FILES).toContain(LOCAL_KEY_SPEND_FILE);
  });
});

describe('stripLocalKey', () => {
  it('takes the key header off, whatever its case, and nothing else', () => {
    const headers = {
      'X-Aipp-Key': 'k1',
      'x-aipp-key': 'k2',
      authorization: 'Bearer t',
      'x-aipp-project': 'p',
    };
    expect(stripLocalKey(headers)).toEqual({
      authorization: 'Bearer t',
      'x-aipp-project': 'p',
    });
    // The caller's object is left alone.
    expect(Object.keys(headers)).toHaveLength(4);
  });
});

describe('model patterns', () => {
  it('matches the whole name, with * for any run', () => {
    expect(modelMatches('claude-haiku-5-5', 'claude-haiku-5-5')).toBe(true);
    expect(modelMatches('claude-haiku-5-5', 'claude-haiku-5-55')).toBe(false);
    expect(modelMatches('claude-haiku', 'x-claude-haiku')).toBe(false);
    expect(modelMatches('claude-*', 'claude-opus-5-5')).toBe(true);
    expect(modelMatches('claude-*', 'gpt-claude-x')).toBe(false);
    expect(modelMatches('*-mini', 'o4-mini')).toBe(true);
    expect(modelMatches('*', 'anything')).toBe(true);
    expect(modelMatches('gpt-*-sol', 'gpt-6.2-sol')).toBe(true);
    // Everything but * is literal.
    expect(modelMatches('glm-5.2', 'glm-5x2')).toBe(false);
    expect(modelMatches('a+b', 'aab')).toBe(false);
    expect(modelMatches('a+b', 'a+b')).toBe(true);
    expect(modelMatches('m(1)|x', 'x')).toBe(false);
  });

  it('a key without a list allows every model', () => {
    const base = { id: 'i', label: 'l', hash: 'h', createdAt: '' };
    expect(keyAllowsModel(base, 'anything')).toBe(true);
    const listed = { ...base, models: ['glm-*', 'claude-haiku-5-5'] };
    expect(keyAllowsModel(listed, 'glm-5.2')).toBe(true);
    expect(keyAllowsModel(listed, 'claude-haiku-5-5')).toBe(true);
    expect(keyAllowsModel(listed, 'claude-opus-5-5')).toBe(false);
  });
});

describe('LocalKeyGate', () => {
  it('tells a valid key from none, an unknown and a revoked one', () => {
    const { key } = createLocalKey(home, 'codex');
    const old = createLocalKey(home, 'old');
    revokeLocalKey(home, 'old');
    const gate = new LocalKeyGate(home);
    expect(gate.identify(undefined)).toEqual({ kind: 'none' });
    expect(gate.identify('')).toEqual({ kind: 'none' });
    expect(gate.identify('   ')).toEqual({ kind: 'none' });
    expect(gate.identify('aippk_not-one-of-ours')).toEqual({ kind: 'unknown' });
    expect(gate.identify(key.slice(0, -1))).toEqual({ kind: 'unknown' });
    expect(gate.identify(old.key)).toEqual({ kind: 'revoked', label: 'old' });
    const ok = gate.identify(` ${key} `);
    expect(ok.kind).toBe('ok');
    expect(ok.kind === 'ok' && ok.record.label).toBe('codex');
    expect(gate.validCount()).toBe(1);
    // No file at all: no keys.
    const empty = new LocalKeyGate(join(home, 'nowhere'));
    expect(empty.identify(key)).toEqual({ kind: 'unknown' });
    expect(empty.validCount()).toBe(0);
  });

  it('sees a key made or revoked while it runs, after its recheck time', () => {
    let clock = T0;
    const gate = new LocalKeyGate(home, undefined, { now: () => clock });
    expect(gate.identify('x')).toEqual({ kind: 'unknown' });
    const { key } = createLocalKey(home, 'late');
    // Inside the recheck time the file is not looked at again.
    clock += KEY_RECHECK_MS - 1;
    expect(gate.identify(key)).toEqual({ kind: 'unknown' });
    clock += 1;
    expect(gate.identify(key).kind).toBe('ok');
    revokeLocalKey(home, 'late');
    clock += KEY_RECHECK_MS;
    expect(gate.identify(key)).toEqual({ kind: 'revoked', label: 'late' });
    // The file goes away: no key is valid any more.
    rmSync(localKeysPath(home));
    clock += KEY_RECHECK_MS;
    expect(gate.identify(key)).toEqual({ kind: 'unknown' });
  });

  it('keeps the keys it read when the file becomes unreadable, and warns once', () => {
    let clock = T0;
    const warnings: string[] = [];
    const { key } = createLocalKey(home, 'steady');
    const gone = createLocalKey(home, 'gone');
    revokeLocalKey(home, 'gone');
    const gate = new LocalKeyGate(home, undefined, {
      now: () => clock,
      warn: (m) => warnings.push(m),
    });
    expect(gate.identify(key).kind).toBe('ok');
    writeFileSync(localKeysPath(home), '{ half a file');
    clock += KEY_RECHECK_MS;
    expect(gate.identify(key).kind).toBe('ok');
    // A damaged file does not let a revoked key back in either.
    expect(gate.identify(gone.key).kind).toBe('revoked');
    clock += KEY_RECHECK_MS;
    expect(gate.identify(key).kind).toBe('ok');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('local keys:');
    expect(warnings[0]).toContain('the keys read before are still in use');
  });

  it('admits or refuses a request by its key and the mode', () => {
    const record = { id: 'i', label: 'l', hash: 'h', createdAt: '' };
    const readings: Record<string, KeyReading> = {
      ok: { kind: 'ok', record },
      none: { kind: 'none' },
      unknown: { kind: 'unknown' },
      revoked: { kind: 'revoked', label: 'old' },
    };
    const status = (r: string, mode: 'optional' | 'required') =>
      LocalKeyGate.admission(readings[r], mode)?.status;
    expect(status('ok', 'optional')).toBeUndefined();
    expect(status('ok', 'required')).toBeUndefined();
    expect(status('none', 'optional')).toBeUndefined();
    expect(status('none', 'required')).toBe(401);
    // The gateway does not ask in off mode; asked anyway, nothing is needed.
    expect(LocalKeyGate.admission(readings.none, 'off')).toBeUndefined();
    for (const mode of ['optional', 'required'] as const) {
      expect(status('unknown', mode)).toBe(401);
      expect(status('revoked', mode)).toBe(401);
    }
    expect(LocalKeyGate.admission(readings.none, 'required')?.message).toBe(
      'this gateway requires a local key (server.localKeys.mode is "required"): send one in the x-aipp-key header (aipp key create)',
    );
    expect(LocalKeyGate.admission(readings.unknown, 'optional')?.message).toBe(
      'the key in the x-aipp-key header is not a key of this gateway (aipp key list)',
    );
    expect(LocalKeyGate.admission(readings.revoked, 'optional')).toEqual({
      status: 401,
      kind: 'authentication',
      message: 'the key "old" in the x-aipp-key header was revoked',
    });
  });

  it('holds a key to its models and its budgets', () => {
    const spent = { dailyUsd: 0, monthlyUsd: 0 };
    const asked: Array<[string, number]> = [];
    const gate = new LocalKeyGate(
      home,
      {
        spent: (label, now) => {
          asked.push([label, now]);
          return spent;
        },
      },
      { now: () => T0 },
    );
    const base: LocalKeyRecord = {
      id: 'i',
      label: 'ci',
      hash: 'h',
      createdAt: '',
    };
    // No limits: nothing to refuse, and the spend is not even looked up.
    expect(gate.refusal(base, ['any-model'])).toBeUndefined();
    expect(asked).toEqual([]);

    const listed = { ...base, models: ['glm-*'] };
    expect(gate.refusal(listed, ['glm-5.2'])).toBeUndefined();
    expect(gate.refusal(listed, ['glm-5.2', 'claude-opus-5-5'])).toEqual({
      status: 403,
      kind: 'permission',
      message:
        'the key "ci" may not use the model "claude-opus-5-5"; it allows: glm-*',
    });

    const limited = { ...base, dailyUsd: 2, monthlyUsd: 10 };
    expect(gate.refusal(limited, ['m'])).toBeUndefined();
    expect(asked).toEqual([['ci', T0]]);
    spent.dailyUsd = 1.999;
    expect(gate.refusal(limited, ['m'])).toBeUndefined();
    spent.dailyUsd = 2;
    expect(gate.refusal(limited, ['m'])).toEqual({
      status: 429,
      kind: 'budget',
      message: 'the key "ci" has reached its daily budget: $2.00 of $2.00',
    });
    spent.dailyUsd = 0.5;
    spent.monthlyUsd = 10.25;
    expect(gate.refusal(limited, ['m'])?.message).toBe(
      'the key "ci" has reached its monthly budget: $10.25 of $10.00',
    );
    // One limit only: the other period is free.
    expect(gate.refusal({ ...base, dailyUsd: 2 }, ['m'])).toBeUndefined();
    spent.monthlyUsd = 0;
    spent.dailyUsd = 99;
    expect(gate.refusal({ ...base, monthlyUsd: 10 }, ['m'])).toBeUndefined();
    // Without a spend record there is nothing to hold a budget against.
    expect(new LocalKeyGate(home).refusal(limited, ['m'])).toBeUndefined();
  });
});

describe('what a key spent', () => {
  const DAY = 86_400_000;

  it('adds up per label, day and month, and keeps kinds of use apart', () => {
    const spend = new LocalKeySpend(home, { flushMs: 3_600_000 });
    spend.record('a', { usd: 0.25, subscription: false }, T0);
    spend.record('a', { usd: 0.5, subscription: false }, T0);
    spend.record('a', { usd: undefined, subscription: false }, T0);
    spend.record('a', { usd: 0, subscription: true }, T0);
    spend.record('a', { usd: 1, subscription: false }, T0 - DAY);
    // Last month, and another label.
    spend.record('a', { usd: 7, subscription: false }, T0 - 30 * DAY);
    spend.record('b', { usd: 3, subscription: false }, T0);
    expect(spend.spent('a', T0)).toMatchObject({
      dailyUsd: 0.75,
      monthlyUsd: 1.75,
    });
    expect(spend.spent('b', T0)).toMatchObject({
      dailyUsd: 3,
      monthlyUsd: 3,
    });
    expect(spend.spent('nobody', T0)).toMatchObject({
      dailyUsd: 0,
      monthlyUsd: 0,
    });
    // The next day starts at zero; the month goes on.
    expect(spend.spent('a', T0 + DAY)).toMatchObject({
      dailyUsd: 0,
      monthlyUsd: 1.75,
    });
    spend.close();
    const days = readKeySpend(home);
    expect(keyUse(days, 'a', T0)).toEqual({
      today: { requests: 4, usd: 0.75, subscription: 1, unpriced: 1 },
      month: { requests: 5, usd: 1.75, subscription: 1, unpriced: 1 },
    });
    expect(utcDay(T0)).toBe('2026-12-23');
    expect(isRestrictedToUser(keySpendPath(home))).not.toBe(false);
  });

  it('is read back by the next gateway', () => {
    const first = new LocalKeySpend(home, { flushMs: 3_600_000 });
    first.record('a', { usd: 1.5, subscription: false }, T0);
    // Nothing is written until the flush.
    expect(existsSync(keySpendPath(home))).toBe(false);
    first.flush();
    expect(existsSync(keySpendPath(home))).toBe(true);
    const second = new LocalKeySpend(home);
    expect(second.spent('a', T0).dailyUsd).toBe(1.5);
    second.close();
    first.close();
  });

  it('writes by itself after its flush time', async () => {
    const spend = new LocalKeySpend(home, { flushMs: 30 });
    spend.record('a', { usd: 1, subscription: false }, T0);
    spend.record('a', { usd: 1, subscription: false }, T0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(readKeySpend(home).a[utcDay(T0)].usd).toBe(2);
    // And again for what comes later.
    spend.record('a', { usd: 1, subscription: false }, T0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(readKeySpend(home).a[utcDay(T0)].usd).toBe(3);
    spend.close();
  });

  it('close writes what is left and stops the timer', async () => {
    const spend = new LocalKeySpend(home, { flushMs: 50 });
    spend.record('a', { usd: 1, subscription: false }, T0);
    spend.close();
    expect(readKeySpend(home).a[utcDay(T0)].usd).toBe(1);
    rmSync(keySpendPath(home));
    await new Promise((resolve) => setTimeout(resolve, 150));
    // The timer did not fire after close, and an unchanged record is not
    // written again.
    expect(existsSync(keySpendPath(home))).toBe(false);
    spend.flush();
    expect(existsSync(keySpendPath(home))).toBe(false);
  });

  it('drops days older than it keeps', () => {
    const spend = new LocalKeySpend(home, { flushMs: 3_600_000 });
    spend.record('old', { usd: 1, subscription: false }, T0 - 200 * DAY);
    spend.record(
      'a',
      { usd: 1, subscription: false },
      T0 - (KEY_SPEND_KEEP_DAYS + 1) * DAY,
    );
    spend.record(
      'a',
      { usd: 2, subscription: false },
      T0 - KEY_SPEND_KEEP_DAYS * DAY,
    );
    spend.record('a', { usd: 4, subscription: false }, T0);
    spend.close();
    const days = readKeySpend(home);
    expect(Object.keys(days)).toEqual(['a']);
    expect(Object.keys(days.a).sort()).toEqual([
      utcDay(T0 - KEY_SPEND_KEEP_DAYS * DAY),
      utcDay(T0),
    ]);
  });

  it('reads a damaged or foreign file as empty', () => {
    expect(readKeySpend(home)).toEqual({});
    for (const text of ['{ torn', 'null', '{"days":[]}', '{"days":"x"}']) {
      writeFileSync(keySpendPath(home), text);
      expect(readKeySpend(home), text).toEqual({});
    }
    writeFileSync(
      keySpendPath(home),
      JSON.stringify({
        days: {
          a: { '2026-12-23': { usd: '5', requests: -1 }, x: null },
          b: 7,
        },
      }),
    );
    const zero = { requests: 0, usd: 0, subscription: 0, unpriced: 0 };
    expect(readKeySpend(home)).toEqual({ a: { '2026-12-23': zero, x: zero } });
  });

  it('warns when the file cannot be written, and tries again', () => {
    const warnings: string[] = [];
    // The state directory is a file here: nothing can be written under it.
    const blocked = join(home, 'blocked');
    writeFileSync(blocked, 'x');
    const spend = new LocalKeySpend(join(blocked, 'state'), {
      flushMs: 3_600_000,
      warn: (m) => warnings.push(m),
    });
    spend.record('a', { usd: 1, subscription: false }, T0);
    spend.flush();
    spend.flush();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('the spend file was not written');
    spend.close();
  });

  it('the sink books attempts that have a key', () => {
    const spend = new LocalKeySpend(home, { flushMs: 3_600_000 });
    const priced: string[] = [];
    const sink = new LocalKeySpendSink(
      spend,
      (event) => {
        priced.push(event.eventId);
        return event.eventId === 'unknown' ? undefined : 0.4;
      },
      () => T0,
    );
    const event = (over: Record<string, unknown>) =>
      ({
        eventId: 'e',
        routing: {},
        ...over,
      }) as unknown as CanonicalUsageEvent;
    sink.onAttemptFinal(event({ eventId: 'nokey' }));
    sink.onAttemptFinal(event({ eventId: 'one', clientKey: 'a' }));
    sink.onLogicalRequestFinal(event({ eventId: 'unknown', clientKey: 'a' }));
    sink.onAttemptFinal(
      event({
        eventId: 'sub',
        clientKey: 'a',
        routing: { credentialClass: 'subscription' },
      }),
    );
    // Without a key nothing is priced; a subscription attempt has no price.
    expect(priced).toEqual(['one', 'unknown']);
    expect(spend.spent('a', T0)).toMatchObject({
      dailyUsd: 0.4,
      monthlyUsd: 0.4,
    });
    void sink.flush();
    expect(keyUse(readKeySpend(home), 'a', T0).today).toEqual({
      requests: 3,
      usd: 0.4,
      subscription: 1,
      unpriced: 1,
    });
    expect(sink.name).toBe('local-key-spend');
    expect(sink.lossless).toBe(true);
    spend.close();
  });
});

const REPLY = JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4',
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  // $0.30 of input and $0.30 of output at the test prices.
  usage: { input_tokens: 100_000, output_tokens: 20_000 },
});

function gateway(setup: (config: Config) => void = () => undefined) {
  const config = defaultConfig();
  config.proxy.enabled = false;
  config.budget.unpriced.inputUsdPerMTok = 3;
  config.budget.unpriced.outputUsdPerMTok = 15;
  (config.providers as Record<string, unknown>).anthropic = {
    ...(config.providers as Record<string, object>).anthropic,
    credential: { type: 'env', name: 'AIPP_TEST_KEYS_PROVIDER' },
  };
  setup(config);
  const sent: TransportRequest[] = [];
  const warnings: string[] = [];
  const runtime = createGatewayRuntime(configSchema.parse(config), {
    home,
    transport: (async (request) => {
      sent.push(request);
      return { status: 200, headers: {}, body: REPLY };
    }) as Transport,
    startProxy: false,
    flushIntervalMs: 3_600_000,
    warn: (m) => warnings.push(m),
  });
  const messages = (
    headers: Record<string, string> = {},
    model = 'claude-sonnet-4',
  ) =>
    runtime.gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
  return { runtime, sent, warnings, messages };
}

describe('the routing preset of a local key (Task 136)', () => {
  const presets = {
    small: {
      mode: 'complexity',
      complexity: {
        enabled: true,
        simple: 'claude-haiku-4-5',
        moderate: 'claude-haiku-4-5',
        complex: 'claude-haiku-4-5',
        expert: 'claude-haiku-4-5',
      },
      retry: { maxRetries: 9 },
    },
    asis: { mode: 'passthrough' },
  };
  const withPresets = (config: Config) => {
    (config.routing as Record<string, unknown>).presets = presets;
  };
  const modelOf = (request: TransportRequest) =>
    (JSON.parse(request.body ?? '{}') as { model: string }).model;

  it('routes two keys differently in one gateway, and no key as before', async () => {
    const small = createLocalKey(home, 'script', { preset: 'small' }).key;
    const asis = createLocalKey(home, 'editor', { preset: 'asis' }).key;
    const { runtime, sent, messages } = gateway(withPresets);
    try {
      await messages({ [LOCAL_KEY_HEADER]: small }, 'claude-opus-5-5');
      await messages({ [LOCAL_KEY_HEADER]: asis }, 'claude-opus-5-5');
      await messages({}, 'claude-opus-5-5');
      await messages({ [LOCAL_KEY_HEADER]: small }, 'claude-opus-5-5');
      expect(sent.map(modelOf)).toEqual([
        'claude-haiku-4-5',
        'claude-opus-5-5',
        'claude-opus-5-5',
        'claude-haiku-4-5',
      ]);
    } finally {
      await runtime.stop();
    }
  });

  it("goes before the gateway's own preset", async () => {
    const asis = createLocalKey(home, 'editor', { preset: 'asis' }).key;
    const { runtime, sent, messages } = gateway((config) => {
      withPresets(config);
      config.routing.preset = 'small';
    });
    try {
      await messages({ [LOCAL_KEY_HEADER]: asis }, 'claude-opus-5-5');
      await messages({}, 'claude-opus-5-5');
      expect(sent.map(modelOf)).toEqual([
        'claude-opus-5-5',
        'claude-haiku-4-5',
      ]);
    } finally {
      await runtime.stop();
    }
  });

  it('refuses a key whose preset is gone, and follows a reload', async () => {
    const { key } = createLocalKey(home, 'script', { preset: 'small' });
    const { runtime, sent, messages } = gateway();
    try {
      const refused = await messages({ [LOCAL_KEY_HEADER]: key });
      expect(refused.status).toBe(403);
      expect(refused.body).toContain('preset \\"small\\"');
      expect(sent).toEqual([]);
      const next = defaultConfig();
      next.proxy.enabled = false;
      withPresets(next);
      runtime.reload(configSchema.parse(next));
      const res = await messages(
        { [LOCAL_KEY_HEADER]: key },
        'claude-opus-5-5',
      );
      expect(res.status).toBe(200);
      expect(sent.map(modelOf)).toEqual(['claude-haiku-4-5']);
    } finally {
      await runtime.stop();
    }
  });

  it('is laid over the settings as written, not the preset in force', async () => {
    // "partial" says nothing of the models: those come from the settings
    // as written, whatever preset the gateway itself runs with.
    const tiers = (model: string) => ({
      enabled: true,
      simple: model,
      moderate: model,
      complex: model,
      expert: model,
    });
    const { key } = createLocalKey(home, 'script', { preset: 'partial' });
    const setup = (written: string) => (config: Config) => {
      Object.assign(config.routing, {
        complexity: tiers(written),
        presets: {
          partial: { mode: 'complexity' },
          other: { complexity: tiers('claude-opus-5-5') },
        },
        preset: 'other',
      });
    };
    const { runtime, sent, messages } = gateway(setup('claude-haiku-4-5'));
    try {
      await messages({ [LOCAL_KEY_HEADER]: key }, 'claude-opus-5-5');
      const next = defaultConfig();
      next.proxy.enabled = false;
      setup('claude-sonnet-4-5')(next);
      runtime.reload(configSchema.parse(next));
      await messages({ [LOCAL_KEY_HEADER]: key }, 'claude-opus-5-5');
      expect(sent.map(modelOf)).toEqual([
        'claude-haiku-4-5',
        'claude-sonnet-4-5',
      ]);
    } finally {
      await runtime.stop();
    }
  });

  it('leaves the statuses that count as a failure to the gateway', () => {
    const config = defaultConfig();
    (config.routing as Record<string, unknown>).presets = {
      x: { crossProviderCascade: { enabled: true, triggerStatuses: [418] } },
    };
    const parsed = configSchema.parse(config).routing;
    const own = routingForKey(parsed, parsed, 'x');
    expect(own?.crossProviderCascade.enabled).toBe(true);
    expect(own?.crossProviderCascade.triggerStatuses).toEqual(
      parsed.crossProviderCascade.triggerStatuses,
    );
  });

  it('changes only how a request is routed', () => {
    const config = defaultConfig();
    withPresets(config);
    const parsed = configSchema.parse(config).routing;
    const own = routingForKey(parsed, parsed, 'small');
    if (!own) throw new Error('no routing');
    expect(own.mode).toBe('complexity');
    expect(own.preset).toBe('small');
    for (const key of Object.keys(parsed) as Array<keyof typeof parsed>) {
      if (!['mode', 'complexity', 'preset'].includes(key)) {
        expect(own[key], key).toEqual(parsed[key]);
      }
    }
    expect(routingForKey(parsed, parsed, 'none')).toBeUndefined();
    expect(routingForKey(parsed, parsed, 'constructor')).toBeUndefined();
  });

  it('is checked when the key is made, listed, and used by explain', async () => {
    vi.stubEnv('AIPP_HOME', home);
    const file = join(home, 'config.json');
    writeFileSync(file, JSON.stringify({ routing: { presets } }));
    const out: string[] = [];
    const err: string[] = [];
    const run = (...args: string[]) =>
      runCli(args, {
        io: { out: (l) => out.push(l), err: (l) => err.push(l) },
        configFile: file,
        key: { home },
      });
    expect(await run('key', 'create', 'x', '--preset', 'none')).toBe(1);
    expect(err.join()).toContain('there are: small, asis');
    expect(readLocalKeys(home)).toEqual([]);
    expect(await run('key', 'create', 'x', '--preset', 'small')).toBe(0);
    expect(readLocalKeys(home)[0].preset).toBe('small');
    out.length = 0;
    await run('key', 'list');
    expect(out[0]).toContain('PRESET');
    expect(out[1]).toContain('small');
    out.length = 0;
    expect(
      await run('policy', 'explain', 'claude-opus-5-5', '--key', 'x'),
    ).toBe(0);
    expect(out.join('\n')).toContain('claude-haiku-4-5');
    expect(out.join('\n')).toContain('small');
    expect(
      await run('policy', 'explain', 'claude-opus-5-5', '--key', 'nobody'),
    ).toBe(1);
    vi.unstubAllEnvs();
  });
});

describe('the spend file', () => {
  it('stays private however often it is written', () => {
    const spend = new LocalKeySpend(home);
    for (const usd of [1, 2, 3]) {
      spend.record('codex', { usd, subscription: false }, T0);
      spend.flush();
      expect(isRestrictedToUser(join(home, 'local-key-spend.json'))).not.toBe(
        false,
      );
    }
    spend.close();
  });
});

describe('the tool policy of a local key (Task 137)', () => {
  const bodies: Array<[string, Record<string, unknown>]> = [
    [
      '/v1/messages',
      {
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
      },
    ],
    [
      '/v1/chat/completions',
      {
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'Bash' } }],
      },
    ],
    [
      '/v1/responses',
      { input: 'hi', tools: [{ type: 'function', name: 'Bash' }] },
    ],
  ];

  it.each(bodies)(
    'holds on %s, whatever the client sends',
    async (url, body) => {
      const { key } = createLocalKey(home, 'script');
      const { runtime, sent } = gateway((config) => {
        config.tools.enabled = true;
        config.tools.activePacks = ['code'];
        config.tools.trustClientHeaders = true;
        config.tools.clients = { script: { packs: ['search'] } };
      });
      const send = async (headers: Record<string, string>) =>
        runtime.gateway.handle({
          method: 'POST',
          url,
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ model: 'claude-sonnet-4', ...body }),
        });
      try {
        const refused = await send({
          [LOCAL_KEY_HEADER]: key,
          'x-task-type': 'code',
          'x-aipp-agent': 'admin',
        });
        expect(refused.status).toBe(403);
        expect(sent).toEqual([]);
        // Without the key the surface's policy allows the tool.
        expect((await send({})).status).not.toBe(403);
      } finally {
        await runtime.stop();
      }
    },
  );
});

describe('a request with a local key', () => {
  it('is served, recorded under the label, and the key goes no further', async () => {
    const { key } = createLocalKey(home, 'codex');
    const { runtime, sent, messages } = gateway();
    try {
      const res = await messages({ [LOCAL_KEY_HEADER]: key });
      expect(res.status).toBe(200);
      expect(sent).toHaveLength(1);
      const upstream = JSON.stringify(sent[0]);
      expect(upstream).not.toContain(key);
      expect(upstream.toLowerCase()).not.toContain(LOCAL_KEY_HEADER);
      // A request without a key is served as before, under no label.
      expect((await messages()).status).toBe(200);
      await runtime.sinks.drain();
    } finally {
      await runtime.stop();
    }
    const history = readFileSync(join(home, 'history.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { clientKey?: string });
    expect(history.map((h) => h.clientKey)).toEqual(['codex', undefined]);
    expect(history[1]).not.toHaveProperty('clientKey');
    expect(keyUse(readKeySpend(home), 'codex', Date.now()).today).toEqual({
      requests: 1,
      usd: 0.6,
      subscription: 0,
      unpriced: 0,
    });
    const summary = await summarize(join(home, 'history.jsonl'));
    expect(Object.keys(summary.byClientKey)).toEqual(['codex']);
    expect(summary.byClientKey.codex.requests).toBe(1);
  });

  it("refuses an unknown key on every surface, in that surface's envelope", async () => {
    const { runtime, sent } = gateway();
    try {
      const call = (url: string, method = 'POST') =>
        runtime.gateway.handle({
          method,
          url,
          headers: {
            'content-type': 'application/json',
            [LOCAL_KEY_HEADER]: 'aippk_not-a-key-of-this-gateway',
          },
          body: method === 'POST' ? '{"model":"m"}' : '',
        });
      const message =
        'the key in the x-aipp-key header is not a key of this gateway (aipp key list)';
      const anthropic = await call('/v1/messages');
      expect(anthropic.status).toBe(401);
      expect(JSON.parse(anthropic.body)).toEqual({
        type: 'error',
        error: { type: 'authentication_error', message },
      });
      const chat = await call('/v1/chat/completions');
      expect(chat.status).toBe(401);
      expect(
        (JSON.parse(chat.body) as { error: { message: string; type: string } })
          .error,
      ).toMatchObject({ message, type: 'authentication_error' });
      const responses = await call('/v1/responses');
      expect(responses.status).toBe(401);
      expect(responses.body).toContain(message);
      expect((await call('/v1/models', 'GET')).status).toBe(401);
      expect((await call('/api/council')).status).toBe(401);
      // Health stays open, and nothing was sent anywhere.
      expect((await call('/health', 'GET')).status).toBe(200);
      expect(sent).toHaveLength(0);
    } finally {
      await runtime.stop();
    }
  });

  it('refuses a key once it is revoked, while the gateway runs', async () => {
    const { key } = createLocalKey(home, 'temp');
    const { runtime, messages } = gateway();
    try {
      expect((await messages({ [LOCAL_KEY_HEADER]: key })).status).toBe(200);
      revokeLocalKey(home, 'temp');
      await new Promise((resolve) => setTimeout(resolve, KEY_RECHECK_MS + 100));
      const res = await messages({ [LOCAL_KEY_HEADER]: key });
      expect(res.status).toBe(401);
      expect(res.body).toContain(
        'the key \\"temp\\" in the x-aipp-key header was revoked',
      );
    } finally {
      await runtime.stop();
    }
  });

  it('required mode: inference needs a key, health does not', async () => {
    const { key } = createLocalKey(home, 'codex');
    const { runtime, sent, messages } = gateway((c) => {
      c.server.localKeys.mode = 'required';
    });
    try {
      const none = await messages();
      expect(none.status).toBe(401);
      expect(none.body).toContain('this gateway requires a local key');
      expect(sent).toHaveLength(0);
      const get = (url: string, headers: Record<string, string> = {}) =>
        runtime.gateway.handle({ method: 'GET', url, headers, body: '' });
      expect((await get('/v1/models')).status).toBe(401);
      expect((await get('/health')).status).toBe(200);
      expect(
        (await get('/v1/models', { [LOCAL_KEY_HEADER]: key })).status,
      ).toBe(200);
      expect((await messages({ [LOCAL_KEY_HEADER]: key })).status).toBe(200);
      expect(sent).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
  });

  it('off mode: the header is ignored, and still not sent on', async () => {
    const { runtime, sent, messages } = gateway((c) => {
      c.server.localKeys.mode = 'off';
    });
    try {
      const res = await messages({ [LOCAL_KEY_HEADER]: 'aippk_whatever' });
      expect(res.status).toBe(200);
      expect(JSON.stringify(sent[0])).not.toContain('aippk_whatever');
      await runtime.sinks.drain();
    } finally {
      await runtime.stop();
    }
    expect(readFileSync(join(home, 'history.jsonl'), 'utf8')).not.toContain(
      'clientKey',
    );
  });

  it('holds a key to its model list, the override header included', async () => {
    const { key } = createLocalKey(home, 'small', {
      models: ['claude-sonnet-*'],
    });
    const { runtime, sent, messages } = gateway();
    try {
      const auth = { [LOCAL_KEY_HEADER]: key };
      expect((await messages(auth)).status).toBe(200);
      const refused = await messages(auth, 'claude-opus-5-5');
      expect(refused.status).toBe(403);
      expect(JSON.parse(refused.body)).toEqual({
        type: 'error',
        error: {
          type: 'permission_error',
          message:
            'the key "small" may not use the model "claude-opus-5-5"; it allows: claude-sonnet-*',
        },
      });
      const byHeader = await messages({
        ...auth,
        'x-aipp-model': 'claude-opus-5-5',
      });
      expect(byHeader.status).toBe(403);
      expect(sent).toHaveLength(1);
      // The same request without a key has no list to be held to.
      expect((await messages({}, 'claude-opus-5-5')).status).not.toBe(403);
    } finally {
      await runtime.stop();
    }
  });

  it('refuses a key that has spent its daily budget', async () => {
    const { key } = createLocalKey(home, 'ci', { dailyUsd: 1 });
    const other = createLocalKey(home, 'free');
    const { runtime, sent, messages } = gateway();
    try {
      const auth = { [LOCAL_KEY_HEADER]: key };
      // $0.60 each: the second passes the $1.00 limit.
      for (let i = 0; i < 2; i++) {
        expect((await messages(auth)).status).toBe(200);
        await runtime.sinks.drain();
      }
      const refused = await messages(auth);
      expect(refused.status).toBe(429);
      expect(JSON.parse(refused.body)).toEqual({
        type: 'error',
        error: {
          type: 'rate_limit_error',
          message: 'the key "ci" has reached its daily budget: $1.20 of $1.00',
        },
      });
      expect(sent).toHaveLength(2);
      // Another key, and a request without one, are not held to it.
      expect((await messages({ [LOCAL_KEY_HEADER]: other.key })).status).toBe(
        200,
      );
      expect((await messages()).status).toBe(200);
    } finally {
      await runtime.stop();
    }
  });

  it('records the label on the chat and responses surfaces too', async () => {
    const { key } = createLocalKey(home, 'sdk');
    const { runtime } = gateway();
    try {
      const call = (url: string, body: unknown) =>
        runtime.gateway.handle({
          method: 'POST',
          url,
          headers: {
            'content-type': 'application/json',
            [LOCAL_KEY_HEADER]: key,
          },
          body: JSON.stringify(body),
        });
      const chat = await call('/v1/chat/completions', {
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(chat.status).toBe(200);
      const responses = await call('/v1/responses', {
        model: 'claude-sonnet-4',
        input: 'hi',
      });
      // No route serves a Claude model on /v1/responses: the request is
      // refused after it was accepted, and that is recorded too.
      expect(responses.status).toBe(400);
      await runtime.sinks.drain();
    } finally {
      await runtime.stop();
    }
    const history = readFileSync(join(home, 'history.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) => JSON.parse(l) as { clientKey?: string; clientProtocol?: string },
      );
    expect(history.map((h) => h.clientKey)).toEqual(['sdk', 'sdk']);
    expect(keyUse(readKeySpend(home), 'sdk', Date.now()).today.requests).toBe(
      2,
    );
  });

  it('answers a refusal on the chat and responses surfaces in their envelopes', async () => {
    const { key } = createLocalKey(home, 'small', { models: ['none-*'] });
    const { runtime } = gateway();
    try {
      const call = (url: string, body: unknown) =>
        runtime.gateway.handle({
          method: 'POST',
          url,
          headers: {
            'content-type': 'application/json',
            [LOCAL_KEY_HEADER]: key,
          },
          body: JSON.stringify(body),
        });
      const chat = await call('/v1/chat/completions', {
        model: 'claude-sonnet-4',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(chat.status).toBe(403);
      expect(
        (JSON.parse(chat.body) as { error: { type: string; message: string } })
          .error,
      ).toMatchObject({
        type: 'permission_error',
        message:
          'the key "small" may not use the model "claude-sonnet-4"; it allows: none-*',
      });
      const responses = await call('/v1/responses', {
        model: 'claude-sonnet-4',
        input: 'hi',
      });
      expect(responses.status).toBe(403);
      expect(responses.body).toContain('may not use the model');
    } finally {
      await runtime.stop();
    }
  });
});

describe('the label on its way out', () => {
  it('goes to Tokemetry under extra.gateway, and only when there is one', () => {
    const base = {
      schemaVersion: 1,
      eventId: 'e1',
      logicalRequestId: 'l1',
      attemptId: 'a1',
      eventKind: 'attempt',
      finality: 'final',
      sequence: 0,
      timestampStarted: '2026-12-23T10:00:00.000Z',
      timestampCompleted: '2026-12-23T10:00:01.000Z',
      clientProtocol: 'anthropic_messages',
      upstreamProtocol: 'anthropic_messages',
      provider: 'anthropic',
      requestedModel: 'm',
      routedModel: 'm',
      nativeModel: 'm',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 0,
      success: true,
      outcome: 'success',
      latencyMs: 5,
      streaming: false,
      toolCallCount: 0,
      routing: { attemptIndex: 0 },
      provenance: 'provider_reported',
      extra: {},
    } as unknown as CanonicalUsageEvent;
    const extra = (e: CanonicalUsageEvent) =>
      (
        mapToIngest(e, { proxyVersion: 't' }).extra as {
          gateway: Record<string, unknown>;
        }
      ).gateway;
    expect(extra({ ...base, clientKey: 'codex' }).client_key).toBe('codex');
    expect(extra(base)).not.toHaveProperty('client_key');
  });
});

describe('configuration', () => {
  it('defaults to optional keys and no proxy key', () => {
    const config = defaultConfig();
    expect(config.server.localKeys).toEqual({ mode: 'optional' });
    expect(config.proxy.clientKey).toBeNull();
    expect(() =>
      configSchema.parse({ server: { localKeys: { mode: 'sometimes' } } }),
    ).toThrow();
    expect(() =>
      configSchema.parse({ server: { localKeys: { mode: 'off', x: 1 } } }),
    ).toThrow();
    // Who may call the gateway does not change under a running gateway.
    expect(isHotSetting('server.localKeys')).toBe(false);
  });
});

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['key', ...args], {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    key: { home, now: () => T0 },
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('aipp key', () => {
  it('create shows the key once and says how to present it', async () => {
    const res = await cli(
      'create',
      'codex',
      '--models',
      'gpt-*, glm-5.2',
      '--daily-usd',
      '2.5',
      '--monthly-usd',
      '20',
    );
    expect(res.err).toBe('');
    expect(res.code).toBe(0);
    const [record] = readLocalKeys(home);
    expect(record).toMatchObject({
      label: 'codex',
      models: ['gpt-*', 'glm-5.2'],
      dailyUsd: 2.5,
      monthlyUsd: 20,
      createdAt: '2026-12-23T10:00:00.000Z',
    });
    const lines = res.out.split('\n');
    expect(lines[0]).toBe(`created the key "codex" (id ${record.id})`);
    const key = lines[2].trim();
    expect(hashLocalKey(key)).toBe(record.hash);
    expect(res.out.split(key)).toHaveLength(2);
    expect(res.out).toContain('This is the only time the key is shown');
    expect(res.out).toContain('ANTHROPIC_CUSTOM_HEADERS="x-aipp-key: KEY"');
    expect(res.out).toContain('proxy.clientKey');
    // The key works at the gate.
    expect(new LocalKeyGate(home).identify(key).kind).toBe('ok');
  });

  it('create without limits makes a key without limits', async () => {
    expect((await cli('create', 'plain')).code).toBe(0);
    expect(readLocalKeys(home)[0]).not.toHaveProperty('models');
    expect(readLocalKeys(home)[0]).not.toHaveProperty('dailyUsd');
    expect(readLocalKeys(home)[0]).not.toHaveProperty('monthlyUsd');
  });

  it('list shows state, limits and use', async () => {
    expect((await cli('list')).out).toBe(
      'no local keys; aipp key create LABEL makes one',
    );
    const a = createLocalKey(
      home,
      'codex',
      { models: ['gpt-*'], dailyUsd: 2 },
      T0,
    );
    const b = createLocalKey(home, 'scripts', { monthlyUsd: 10 }, T0);
    revokeLocalKey(home, 'scripts', T0);
    const spend = new LocalKeySpend(home);
    spend.record('codex', { usd: 0.5, subscription: false }, T0);
    spend.record('codex', { usd: 0, subscription: true }, T0);
    spend.record('codex', { usd: undefined, subscription: false }, T0);
    spend.record('codex', { usd: 1, subscription: false }, T0 - 86_400_000);
    spend.record('scripts', { usd: 4, subscription: false }, T0);
    spend.close();
    const res = await cli('list');
    expect(res.code).toBe(0);
    const rows = res.out.split('\n').map((l) => l.split(/\s{2,}/));
    expect(rows[0]).toEqual([
      'LABEL',
      'ID',
      'STATE',
      'MODELS',
      'PRESET',
      'TODAY',
      'THIS MONTH',
      'REQUESTS (MONTH)',
    ]);
    expect(rows[1]).toEqual([
      'codex',
      a.record.id,
      'valid',
      'gpt-*',
      '-',
      '$0.50 / $2.00',
      '$1.50',
      '4 (1 on a subscription) (1 without a price)',
    ]);
    expect(rows[2]).toEqual([
      'scripts',
      b.record.id,
      'revoked',
      'all',
      '-',
      '$4.00',
      '$4.00 / $10.00',
      '1',
    ]);
    expect(res.out).not.toContain(a.key);

    const json = JSON.parse((await cli('list', '--json')).out) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(json.keys[0]).toEqual({
      label: 'codex',
      id: a.record.id,
      state: 'valid',
      createdAt: '2026-12-23T10:00:00.000Z',
      models: ['gpt-*'],
      dailyUsd: 2,
      monthlyUsd: null,
      preset: null,
      today: { requests: 3, usd: 0.5, subscription: 1, unpriced: 1 },
      month: { requests: 4, usd: 1.5, subscription: 1, unpriced: 1 },
    });
    expect(json.keys[1]).toMatchObject({
      state: 'revoked',
      revokedAt: '2026-12-23T10:00:00.000Z',
      models: null,
      dailyUsd: null,
      monthlyUsd: 10,
    });
    expect(JSON.stringify(json)).not.toContain(a.record.hash);
  });

  it('revoke ends a key', async () => {
    const { key, record } = createLocalKey(home, 'codex');
    const res = await cli('revoke', 'codex');
    expect(res.code).toBe(0);
    expect(res.out).toBe(
      `revoked the key "codex" (id ${record.id}); a running gateway refuses it within a second`,
    );
    expect(new LocalKeyGate(home).identify(key).kind).toBe('revoked');
    const again = await cli('revoke', 'codex');
    expect(again.code).toBe(1);
    expect(again.err).toBe('error: no valid key with the label or id "codex"');
  });

  it('reports what the caller got wrong', async () => {
    const usage = (await cli()).err;
    expect(usage).toContain('usage: aipp key create LABEL');
    for (const args of [
      ['destroy'],
      ['create'],
      ['create', 'a', 'b'],
      ['create', 'a', '--daily-usd', '0'],
      ['create', 'a', '--daily-usd', '-1'],
      ['create', 'a', '--monthly-usd', 'ten'],
      ['create', 'a', '--models', 'x,,y'],
      ['create', 'a', '--models'],
      ['create', 'a', '--yearly-usd', '5'],
      ['list', 'extra'],
      ['revoke'],
      ['revoke', 'a', 'b'],
    ]) {
      const res = await cli(...args);
      expect(res.code, args.join(' ')).toBe(2);
      expect(res.err).toBe(usage);
    }
    expect(existsSync(localKeysPath(home))).toBe(false);
    const bad = await cli('create', 'Not A Label');
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('error: "Not A Label" is not a label');
    await cli('create', 'twice');
    const twice = await cli('create', 'twice');
    expect(twice.code).toBe(1);
    expect(twice.err).toContain('a key with the label "twice" exists');
    writeFileSync(localKeysPath(home), '{ torn');
    const torn = await cli('list');
    expect(torn.code).toBe(1);
    expect(torn.err).toContain('is not readable as JSON');
  });
});
