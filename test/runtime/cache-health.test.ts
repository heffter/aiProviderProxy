/**
 * Prompt-cache health through the running gateway (Task 118): requests
 * are fingerprinted, followed per session, reported on the dashboard API
 * and in `aipp quota status`, and a session that stops reusing its cache
 * raises one alert.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { defaultConfig } from '../../src/config/schema.js';
import { AlertManager } from '../../src/ops/alerts/index.js';
import { HistorySink } from '../../src/ops/trackers/history-sink.js';
import { readHistory } from '../../src/ops/dashboard/data.js';
import { mapToIngest } from '../../src/integrations/tokemetry/mapper.js';
import { runCli } from '../../src/cli/cli.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';
import type { DesktopNotification } from '../../src/ops/notify/desktop.js';
import type { Transport } from '../../src/providers/types.js';
import type { CacheHealthReport } from '../../src/ops/cache-health/cache-health.js';

const OAT = 'sk-ant-oat01-subscription-token';

let home: string;
let savedHome: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-cachehealth-'));
  savedHome = process.env.AIPP_HOME;
  process.env.AIPP_HOME = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.AIPP_HOME;
  else process.env.AIPP_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

/** An upstream answer whose usage says how the prompt cache was used. */
function answer(read: number, written: number): string {
  return JSON.stringify({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 12,
      output_tokens: 1,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: written,
      cache_creation: {
        ephemeral_5m_input_tokens: 0,
        ephemeral_1h_input_tokens: written,
      },
    },
  });
}

function runtimeWith(
  usage: () => { read: number; written: number },
  change: (config: ReturnType<typeof defaultConfig>) => void = () => undefined,
) {
  const shown: DesktopNotification[] = [];
  const warnings: string[] = [];
  const transport: Transport = async () => {
    const { read, written } = usage();
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: answer(read, written),
    };
  };
  const config = defaultConfig();
  config.routing.retry.maxAttempts = 1;
  change(config);
  const runtime = createGatewayRuntime(config, {
    home,
    transport,
    startProxy: false,
    warn: (m: string) => warnings.push(m),
    desktopNotify: (n: DesktopNotification) => shown.push(n),
  });
  const send = async (
    tools: string[],
    session: string | undefined = 'sess-0001-abcd',
  ) => {
    const res = await runtime.gateway.handle({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${OAT}`,
        ...(session ? { 'x-claude-code-session-id': session } : {}),
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        system: 'You are a careful assistant.',
        tools: tools.map((name) => ({
          name,
          input_schema: { type: 'object' },
        })),
        messages: [{ role: 'user', content: 'the private question' }],
      }),
    });
    expect(res.status).toBe(200);
    await runtime.sinks.drain();
  };
  const health = async () => {
    const res = await runtime.gateway.handle({
      method: 'GET',
      url: '/api/cache-health',
      headers: {},
      body: '',
    });
    expect(res.status).toBe(200);
    return JSON.parse(String(res.body)) as {
      enabled: boolean;
      minReadShare: number;
      reports: CacheHealthReport[];
    };
  };
  return { runtime, send, health, shown, warnings };
}

describe('cache health in the running gateway', () => {
  it('alerts once when a session rewrites its prompt on every turn', async () => {
    const { runtime, send, health, shown, warnings } = runtimeWith(() => ({
      read: 0,
      written: 30_000,
    }));
    try {
      // The tool list changes on every turn, which is what breaks the cache.
      for (let turn = 0; turn < 4; turn += 1) {
        await send(['Read', `Tool${turn}`]);
      }
      expect(shown).toEqual([]);
      await send(['Read', 'Tool4']);
      await send(['Read', 'Tool5']);
      expect(shown).toHaveLength(1);
      expect(shown[0].title).toBe('aipp: prompt cache not reused');
      expect(shown[0].body).toBe(
        'Prompt cache is not being reused in session sess-000 (claude-sonnet-4-5): ' +
          '0% of the prompt read from cache over the last 5 requests, ' +
          '150k tokens rewritten. Likely cause: the tool list changed between turns.',
      );
      expect(warnings.filter((w) => w.startsWith('cache: '))).toHaveLength(1);

      const body = await health();
      expect(body.enabled).toBe(true);
      expect(body.minReadShare).toBe(0.4);
      expect(body.reports).toHaveLength(1);
      expect(body.reports[0]).toMatchObject({
        sessionId: 'sess-0001-abcd',
        model: 'claude-sonnet-4-5',
        state: 'degraded',
        requests: 6,
        readShare: 0,
        misses: 6,
        causes: { 'new-context': 1, 'tools-changed': 5 },
      });
    } finally {
      await runtime.stop();
    }
  });

  it('stays quiet for a session that reads its prompt from the cache', async () => {
    let first = true;
    const { runtime, send, health, shown, warnings } = runtimeWith(() => {
      const usage = first
        ? { read: 0, written: 30_000 }
        : { read: 30_000, written: 200 };
      first = false;
      return usage;
    });
    try {
      for (let turn = 0; turn < 6; turn += 1) {
        await send(['Read']);
      }
      expect(shown).toEqual([]);
      expect(warnings.filter((w) => w.startsWith('cache: '))).toEqual([]);
      const [report] = (await health()).reports;
      expect(report.state).toBe('healthy');
      expect(report.misses).toBe(1);
    } finally {
      await runtime.stop();
    }
  });

  it('records the fingerprint in the history, as hashes and before any content', async () => {
    const { runtime, send } = runtimeWith(() => ({ read: 0, written: 30_000 }));
    try {
      await send(['Read']);
      await send(['Read']);
      await send(['Read', 'Write']);
    } finally {
      await runtime.stop();
    }
    // Read as a report reads it: the content, when it is logged, dropped.
    const entries = await readHistory(join(home, 'history.jsonl'), 10, {
      dropContent: true,
    });
    expect(JSON.stringify(entries)).not.toContain('careful assistant');
    const shapes = entries.reverse().map((entry) => entry.promptShape);
    expect(shapes).toHaveLength(3);
    expect(shapes[0]?.tools).toMatch(/^[0-9a-f]{12}$/);
    expect(shapes[0]).toEqual(shapes[1]);
    expect(shapes[2]?.tools).not.toBe(shapes[0]?.tools);
    expect(shapes[2]?.system).toBe(shapes[0]?.system);
  });

  it('takes no fingerprint without a session, or when turned off', async () => {
    const noSession = runtimeWith(() => ({ read: 0, written: 30_000 }));
    try {
      await noSession.send(['Read'], '');
      expect((await noSession.health()).reports).toEqual([]);
    } finally {
      await noSession.runtime.stop();
    }
    expect(readFileSync(join(home, 'history.jsonl'), 'utf8')).not.toContain(
      'promptShape',
    );

    rmSync(join(home, 'history.jsonl'));
    const off = runtimeWith(
      () => ({ read: 0, written: 30_000 }),
      (config) => {
        config.cacheHealth.enabled = false;
      },
    );
    try {
      for (let turn = 0; turn < 6; turn += 1) {
        await off.send(['Read', `Tool${turn}`]);
      }
      expect(off.shown).toEqual([]);
      expect(off.runtime.sinks.getStats('cache-health')).toBeUndefined();
      expect(await off.health()).toEqual({
        enabled: false,
        minReadShare: 0.4,
        reports: [],
      });
    } finally {
      await off.runtime.stop();
    }
    expect(readFileSync(join(home, 'history.jsonl'), 'utf8')).not.toContain(
      'promptShape',
    );
  });
});

describe('the fingerprint outside the gateway', () => {
  const event = (extra: Record<string, unknown>): CanonicalUsageEvent =>
    ({
      schemaVersion: 1,
      eventId: 'e1',
      logicalRequestId: 'lr-1',
      attemptId: 'a1',
      eventKind: 'logical_request',
      finality: 'final',
      sequence: 0,
      timestampStarted: '2026-12-23T08:00:00.000Z',
      timestampCompleted: '2026-12-23T08:00:01.000Z',
      clientProtocol: 'anthropic_messages',
      upstreamProtocol: 'anthropic_messages',
      provider: 'anthropic',
      requestedModel: 'm',
      routedModel: 'm',
      nativeModel: 'm',
      sessionId: 's1',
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
      provenance: 'observed',
      extra,
    }) as CanonicalUsageEvent;

  it('is not exported to Tokemetry', () => {
    const wire = mapToIngest(
      event({ promptShape: { tools: 'aaaabbbbcccc', system: 'ddddeeeeffff' } }),
    );
    expect(JSON.stringify(wire)).not.toContain('aaaabbbbcccc');
    expect(JSON.stringify(wire)).not.toContain('promptShape');
  });

  it('is read back when the content is dropped while reading', async () => {
    const sink = new HistorySink({
      dir: home,
      contentLogEnabled: true,
      getContent: () => ({ request: { big: 'x'.repeat(2000) } }),
      flushIntervalMs: 0,
    });
    sink.onLogicalRequestFinal(
      event({ promptShape: { tools: 'aaaabbbbcccc', junk: 7 } }),
    );
    sink.onLogicalRequestFinal(event({ promptShape: 'not an object' }));
    await sink.flush();
    const [second, first] = await readHistory(join(home, 'history.jsonl'), 10, {
      dropContent: true,
    });
    expect(first.promptShape).toEqual({ tools: 'aaaabbbbcccc' });
    expect('content' in first).toBe(false);
    expect('promptShape' in second).toBe(false);
  });
});

describe('readHistory since', () => {
  it('stops at the first entry older than the given time', async () => {
    const file = join(home, 'history.jsonl');
    const line = (id: string, minute: number) =>
      `${JSON.stringify({ id, timestamp: new Date(Date.UTC(2026, 11, 23, 8, minute)).toISOString() })}\n`;
    writeFileSync(file, line('a', 0) + line('b', 10) + line('c', 20));
    const since = Date.UTC(2026, 11, 23, 8, 10);
    const ids = async (options: { since?: number }) =>
      (await readHistory(file, 100, options)).map((e) => e.id);
    expect(await ids({})).toEqual(['c', 'b', 'a']);
    expect(await ids({ since })).toEqual(['c', 'b']);
    expect(await ids({ since: since + 1 })).toEqual(['c']);
    // An entry out of order behind an old one is not reached: the log is
    // read from its end and the scan stops.
    appendFileSync(file, line('old', 1) + line('d', 30));
    expect(await ids({ since })).toEqual(['d']);
  });
});

describe('AlertManager.fireCacheHealth', () => {
  const alert = {
    sessionId: 's1',
    model: 'm',
    readShare: 0.1,
    requests: 6,
    rewrittenTokens: 500_000,
    message: 'Prompt cache is not being reused in session s1 (m).',
  };
  const manager = (enabled: boolean, clock = { t: 1_800_000_000_000 }) => ({
    clock,
    alerts: new AlertManager(
      { enabled, cooldownMs: 300_000, maxHistory: 500 },
      { database: new Database(':memory:'), now: () => clock.t },
    ),
  });

  it('records one alert per session and model within the cooldown', () => {
    const { alerts, clock } = manager(true);
    const first = alerts.fireCacheHealth(alert);
    expect(first).toMatchObject({
      type: 'cache',
      severity: 'warning',
      message: alert.message,
      data: { sessionId: 's1', model: 'm', readShare: 0.1, requests: 6 },
    });
    expect(first?.data).not.toHaveProperty('message');
    expect(alerts.fireCacheHealth(alert)).toBeNull();
    expect(
      alerts.fireCacheHealth({ ...alert, sessionId: 's2' }),
    ).not.toBeNull();
    expect(alerts.fireCacheHealth({ ...alert, model: 'm2' })).not.toBeNull();
    clock.t += 300_000;
    expect(alerts.fireCacheHealth(alert)).not.toBeNull();
    expect(alerts.getCounts().cache).toBe(4);
  });

  it('does nothing when alerts are off', () => {
    expect(manager(false).alerts.fireCacheHealth(alert)).toBeNull();
  });
});

describe('aipp quota status', () => {
  const entry = (
    minutesAgo: number,
    read: number,
    written: number,
    session = 'sess-0001-abcd',
  ) =>
    `${JSON.stringify({
      schemaVersion: 2,
      id: `r${minutesAgo}`,
      timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      provider: 'anthropic',
      requestedModel: 'claude-fable-5-2',
      routedModel: 'claude-fable-5-2',
      nativeModel: 'claude-fable-5-2',
      outcome: 'success',
      success: true,
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: read,
      cacheWriteTokens: written,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: written,
      latencyMs: 5,
      sessionId: session,
    })}\n`;
  const status = async (configFile?: string) => {
    const out: string[] = [];
    const code = await runCli(['quota', 'status'], {
      io: { out: (l) => out.push(l), err: (l) => out.push(l) },
      ...(configFile ? { configFile } : {}),
    });
    return { code, text: out.join('\n') };
  };

  it('says which recent session is not reusing its cache', async () => {
    writeFileSync(
      join(home, 'history.jsonl'),
      // Too old to show: more than activeMinutes ago.
      entry(500, 0, 90_000, 'sess-old') +
        [9, 8, 7, 6, 5].map((m) => entry(m, 0, 100_000)).join('') +
        [9, 8, 7, 6, 5].map((m) => entry(m, 100_000, 0, 'sess-0002')).join(''),
    );
    const { code, text } = await status();
    expect(code).toBe(0);
    expect(text).toContain(
      'Prompt cache (sessions active in the last 120 min):\n' +
        '  sess-000  claude-fable-5-2  0% read from cache over 5 requests, 500k tokens rewritten  NOT REUSED',
    );
    expect(text).toContain(
      '  sess-000  claude-fable-5-2  100% read from cache over 5 requests  ok',
    );
    expect(text).not.toContain('sess-old');
  });

  it('prints nothing about the cache without cached sessions, or when off', async () => {
    expect((await status()).text).not.toContain('Prompt cache');
    writeFileSync(
      join(home, 'history.jsonl'),
      [9, 8, 7, 6, 5].map((m) => entry(m, 0, 100_000)).join(''),
    );
    expect((await status()).text).toContain('Prompt cache');
    const configFile = join(home, 'config.json');
    writeFileSync(
      configFile,
      JSON.stringify({ cacheHealth: { enabled: false } }),
    );
    expect((await status(configFile)).text).not.toContain('Prompt cache');
  });
});
