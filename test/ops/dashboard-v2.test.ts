/**
 * Dashboard v2 (Task 123): the data behind the new views, the routes that
 * serve it, and the page's own script run against a fake page.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import { defaultConfig, type Config } from '../../src/config/index.js';
import {
  createGateway,
  type GatewayDeps,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import {
  dashboardHtml,
  deadLetterView,
  listSessions,
  routeOfRun,
  sessionTimeline,
} from '../../src/ops/dashboard/index.js';
import type { HistoryEntry } from '../../src/ops/trackers/history-sink.js';
import type { RoutingLogRecord } from '../../src/ops/trackers/routing-log-sink.js';
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-dashv2-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.parse('2026-12-23T10:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    schemaVersion: 2,
    id: 'r1',
    timestamp: at(0),
    provider: 'anthropic',
    requestedModel: 'claude-sonnet-4-5',
    routedModel: 'claude-sonnet-4-5',
    nativeModel: 'claude-sonnet-4-5',
    outcome: 'success',
    success: true,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 2,
    latencyMs: 100,
    costEstimateUsd: 0.01,
    ...over,
  };
}

function history(entries: HistoryEntry[]): string {
  const path = join(dir, 'history.jsonl');
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return path;
}

function attempt(over: Partial<RoutingLogRecord> = {}): RoutingLogRecord {
  return {
    schemaVersion: 2,
    timestamp: at(0),
    logicalRequestId: 'r1',
    attemptId: 'a1',
    attemptIndex: 0,
    provider: 'anthropic',
    requestedModel: 'claude-sonnet-4-5',
    routedModel: 'claude-sonnet-4-5',
    nativeModel: 'claude-sonnet-4-5',
    outcome: 'success',
    success: true,
    latencyMs: 100,
    ...over,
  };
}

function routingLog(lines: Array<RoutingLogRecord | string>): string {
  const path = join(dir, 'routing-log.jsonl');
  writeFileSync(
    path,
    lines
      .map((l) => (typeof l === 'string' ? l : JSON.stringify(l)))
      .join('\n') + '\n',
  );
  return path;
}

describe('listSessions', () => {
  it('groups the newest requests by session, most recently active first', async () => {
    const path = history([
      entry({ id: '1', sessionId: 'A', timestamp: at(0), clientKey: 'cc' }),
      entry({
        id: '2',
        sessionId: 'B',
        timestamp: at(10),
        routedModel: 'glm-5.2',
        provider: 'zai',
      }),
      entry({ id: '3', timestamp: at(20) }),
      entry({
        id: '4',
        sessionId: 'A',
        timestamp: at(30),
        success: false,
        outcome: 'upstream_error',
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        costEstimateUsd: undefined,
      }),
      entry({
        id: '5',
        sessionId: 'A',
        timestamp: at(40),
        routedModel: 'claude-opus-5-5',
        clientKey: 'cc',
      }),
      entry({
        id: '6',
        sessionId: 'A',
        timestamp: at(50),
        routedModel: 'claude-opus-5-5',
      }),
    ]);
    const sessions = await listSessions(path);
    expect(sessions.map((s) => s.sessionId)).toEqual(['A', 'B']);
    expect(sessions[0]).toEqual({
      sessionId: 'A',
      firstAt: at(0),
      lastAt: at(50),
      requests: 4,
      failures: 1,
      costUsd: 0.03,
      inputTokens: 30,
      outputTokens: 15,
      cacheReadTokens: 6,
      // Most used first; a tie goes by name.
      models: ['claude-opus-5-5', 'claude-sonnet-4-5'],
      providers: ['anthropic'],
      clientKeys: ['cc'],
    });
    expect(sessions[1]).toMatchObject({
      requests: 1,
      failures: 0,
      models: ['glm-5.2'],
      providers: ['zai'],
      clientKeys: [],
    });
  });

  it('breaks a tie between models by name', async () => {
    const path = history([
      // The newest request is seen first: without the rule b would lead.
      entry({ id: '1', sessionId: 'A', routedModel: 'a-model' }),
      entry({ id: '2', sessionId: 'A', routedModel: 'b-model' }),
    ]);
    expect((await listSessions(path))[0].models).toEqual([
      'a-model',
      'b-model',
    ]);
  });

  it('looks at the newest requests only, and returns a limited list', async () => {
    const path = history([
      entry({ id: '1', sessionId: 'old', timestamp: at(0) }),
      entry({ id: '2', sessionId: 'mid', timestamp: at(1) }),
      entry({ id: '3', sessionId: 'new', timestamp: at(2) }),
    ]);
    expect(
      (await listSessions(path, { scan: 2 })).map((s) => s.sessionId),
    ).toEqual(['new', 'mid']);
    expect(
      (await listSessions(path, { limit: 1 })).map((s) => s.sessionId),
    ).toEqual(['new']);
    expect(await listSessions(join(dir, 'missing.jsonl'))).toEqual([]);
  });

  it('never returns content', async () => {
    const path = history([
      entry({
        id: '1',
        sessionId: 'A',
        content: { request: { text: 'private words' } },
      }),
    ]);
    expect(JSON.stringify(await listSessions(path))).not.toContain('private');
    expect(JSON.stringify(await sessionTimeline(path, 'A'))).not.toContain(
      'private',
    );
  });
});

describe('sessionTimeline', () => {
  it("returns one session's requests, oldest first", async () => {
    const path = history([
      entry({ id: '1', sessionId: 'A', timestamp: at(0) }),
      entry({ id: '2', sessionId: 'B', timestamp: at(1) }),
      entry({ id: '3', sessionId: 'A', timestamp: at(2) }),
      entry({ id: '4', sessionId: 'AA', timestamp: at(3) }),
      entry({ id: '5', sessionId: 'A', timestamp: at(4) }),
    ]);
    expect((await sessionTimeline(path, 'A')).map((r) => r.id)).toEqual([
      '1',
      '3',
      '5',
    ]);
    // The limit keeps the newest, still oldest first.
    expect(
      (await sessionTimeline(path, 'A', { limit: 2 })).map((r) => r.id),
    ).toEqual(['3', '5']);
    expect(await sessionTimeline(path, 'nobody')).toEqual([]);
    expect(
      (await sessionTimeline(path, 'A', { scan: 2 })).map((r) => r.id),
    ).toEqual(['5']);
  });
});

describe('routeOfRun', () => {
  it('returns the attempts of one request in order', async () => {
    const path = routingLog([
      attempt({ logicalRequestId: 'other', attemptId: 'o1' }),
      attempt({
        attemptId: 'a1',
        attemptIndex: 0,
        success: false,
        outcome: 'rate_limited',
        httpStatus: 429,
      }),
      attempt({ logicalRequestId: 'between', attemptId: 'x' }),
      attempt({
        attemptId: 'a2',
        attemptIndex: 1,
        provider: 'zai',
        routedModel: 'glm-5.2',
        fallbackFrom: 'claude-sonnet-4-5',
        fallbackTrigger: 'rate_limit',
      }),
      '{ a torn line mentioning "r1"',
      // Another request that only mentions the id in another field.
      attempt({ logicalRequestId: 'later', attemptId: 'l1', reason: 'r1' }),
    ]);
    const route = await routeOfRun(path, 'r1');
    expect(route.map((a) => a.attemptId)).toEqual(['a1', 'a2']);
    expect(route[1]).toMatchObject({
      provider: 'zai',
      fallbackFrom: 'claude-sonnet-4-5',
      fallbackTrigger: 'rate_limit',
    });
    expect(await routeOfRun(path, 'nobody')).toEqual([]);
    expect(await routeOfRun(join(dir, 'missing.jsonl'), 'r1')).toEqual([]);
    // An id that is a part of another id is not that request.
    expect(await routeOfRun(path, 'r')).toEqual([]);
  });

  it('sorts attempts that were written out of order', async () => {
    const path = routingLog([
      attempt({ attemptId: 'second', attemptIndex: 1 }),
      attempt({ attemptId: 'first', attemptIndex: 0 }),
    ]);
    expect((await routeOfRun(path, 'r1')).map((a) => a.attemptId)).toEqual([
      'first',
      'second',
    ]);
  });

  it('stops reading once the request is found and its slack is used up', async () => {
    const others = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) =>
        attempt({ logicalRequestId: `${tag}-${i}`, attemptId: `${tag}-${i}` }),
      );
    const path = routingLog([
      // Too far back from the attempts below to be reached.
      attempt({ attemptId: 'far', attemptIndex: 0 }),
      ...others(5, 'gap'),
      attempt({ attemptId: 'near', attemptIndex: 1 }),
      ...others(2, 'mid'),
      attempt({ attemptId: 'last', attemptIndex: 2 }),
      ...others(50, 'tail'),
    ]);
    // Lines after the request do not use up slack: it is found first.
    expect(
      (await routeOfRun(path, 'r1', { slackLines: 3 })).map((a) => a.attemptId),
    ).toEqual(['near', 'last']);
    expect(
      (await routeOfRun(path, 'r1', { slackLines: 6 })).map((a) => a.attemptId),
    ).toEqual(['far', 'near', 'last']);
    // Exactly as many other lines as the slack allows are not enough.
    expect(
      (await routeOfRun(path, 'r1', { slackLines: 5 })).map((a) => a.attemptId),
    ).toEqual(['near', 'last']);
  });
});

function usage(id: string, over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    eventId: id,
    logicalRequestId: `req-${id}`,
    attemptId: `att-${id}`,
    eventKind: 'attempt',
    finality: 'final',
    sequence: 0,
    provider: 'anthropic',
    routedModel: 'claude-sonnet-4-5',
    inputTokens: 10,
    outputTokens: 5,
    ...over,
  } as unknown as CanonicalUsageEvent;
}

describe('deadLetterView', () => {
  it('lists dead letters without their payload, grouped by error', () => {
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    const a = outbox.enqueue(usage('a'), 1000);
    const b = outbox.enqueue(
      usage('b', { provider: 'zai', routedModel: 'glm-5.2' }),
      2000,
    );
    const c = outbox.enqueue(
      usage('c', { provider: '', routedModel: 7, logicalRequestId: undefined }),
      3000,
    );
    outbox.enqueue(usage('alive'), 4000);
    outbox.markDead([a, c], 'ingest 400: bad event', 5000);
    outbox.markDead([b], 'retry age exceeded', 6000);
    const view = deadLetterView(outbox);
    expect(view.total).toBe(3);
    expect(view.byError).toEqual([
      { error: 'ingest 400: bad event', count: 2 },
      { error: 'retry age exceeded', count: 1 },
    ]);
    expect(view.rows).toEqual([
      {
        id: a,
        eventId: 'a',
        attempts: 0,
        lastError: 'ingest 400: bad event',
        createdAt: 1000,
        deadAt: 5000,
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        logicalRequestId: 'req-a',
      },
      {
        id: b,
        eventId: 'b',
        attempts: 0,
        lastError: 'retry age exceeded',
        createdAt: 2000,
        deadAt: 6000,
        provider: 'zai',
        model: 'glm-5.2',
        logicalRequestId: 'req-b',
      },
      // Fields that are not text are left out, not passed on.
      {
        id: c,
        eventId: 'c',
        attempts: 0,
        lastError: 'ingest 400: bad event',
        createdAt: 3000,
        deadAt: 5000,
      },
    ]);
    expect(deadLetterView(outbox, 1).rows).toHaveLength(1);
    expect(deadLetterView(outbox, 1).total).toBe(3);
    outbox.close();
  });

  it('copes with a payload that is not JSON', () => {
    const rows = [
      {
        id: 1,
        event_id: 'e',
        payload: '{ torn',
        attempts: 3,
        last_error: null,
        created_at: 1,
        dead_at: null,
      },
      {
        id: 2,
        event_id: 'n',
        payload: 'null',
        attempts: 0,
        last_error: 'x',
        created_at: 2,
        dead_at: 3,
      },
    ];
    const view = deadLetterView({
      deadLetters: () => rows as never,
      deadSummary: () => [{ error: '', count: 1 }],
    });
    expect(view.rows).toEqual([
      {
        id: 1,
        eventId: 'e',
        attempts: 3,
        lastError: null,
        createdAt: 1,
        deadAt: null,
      },
      {
        id: 2,
        eventId: 'n',
        attempts: 0,
        lastError: 'x',
        createdAt: 2,
        deadAt: 3,
      },
    ]);
  });
});

function get(
  url: string,
  headers: Record<string, string> = {},
): GatewayRequest {
  return { method: 'GET', url, headers, body: '' };
}

function harness(
  tweak: (c: Config) => void = () => undefined,
  extra: Partial<GatewayDeps> = {},
) {
  const config = defaultConfig();
  tweak(config);
  const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
    outbox,
    dataDir: dir,
    now: () => T0,
    ...extra,
  });
  const json = async (url: string) => {
    const res = await gateway.handle(get(url));
    return { status: res.status, body: JSON.parse(res.body) as never };
  };
  return { gateway, outbox, json };
}

describe('the dashboard API, second generation', () => {
  it('lists runs with a limit and from a time on', async () => {
    history(
      Array.from({ length: 6 }, (_, i) =>
        entry({ id: `r${i}`, timestamp: at(i) }),
      ),
    );
    const { json } = harness();
    const ids = async (url: string) =>
      ((await json(url)).body as HistoryEntry[]).map((r) => r.id);
    expect(await ids('/api/runs')).toEqual([
      'r5',
      'r4',
      'r3',
      'r2',
      'r1',
      'r0',
    ]);
    expect(await ids('/api/runs?limit=2')).toEqual(['r5', 'r4']);
    expect(await ids(`/api/runs?since=${T0 + 4000}`)).toEqual(['r5', 'r4']);
    expect(await ids(`/api/runs?since=${T0 + 4000}&limit=1`)).toEqual(['r5']);
    // What is not a count or a time is ignored.
    for (const q of [
      'limit=0',
      'limit=-3',
      'limit=1.5',
      'limit=x',
      'since=x',
      'since=-1',
    ]) {
      expect(await ids(`/api/runs?${q}`), q).toHaveLength(6);
    }
  });

  it('caps the list at 500 and defaults to 100', async () => {
    history(
      Array.from({ length: 520 }, (_, i) =>
        entry({ id: `r${i}`, timestamp: at(i) }),
      ),
    );
    const { json } = harness();
    expect((await json('/api/runs')).body).toHaveLength(100);
    expect((await json('/api/runs?limit=500')).body).toHaveLength(500);
    expect((await json('/api/runs?limit=9999')).body).toHaveLength(500);
  });

  it('serves sessions and a session timeline, never with content', async () => {
    history([
      entry({
        id: '1',
        sessionId: 'a b/c',
        timestamp: at(0),
        content: { request: 'private' },
      }),
      entry({ id: '2', sessionId: 'a b/c', timestamp: at(5) }),
      entry({ id: '3', sessionId: 'other', timestamp: at(9) }),
    ]);
    const { json, gateway } = harness();
    const sessions = await json('/api/sessions');
    expect(sessions.status).toBe(200);
    expect(
      (sessions.body as Array<{ sessionId: string }>).map((s) => s.sessionId),
    ).toEqual(['other', 'a b/c']);
    const timeline = await json(`/api/sessions/${encodeURIComponent('a b/c')}`);
    expect(timeline.body).toMatchObject({ sessionId: 'a b/c' });
    expect(
      (timeline.body as { runs: HistoryEntry[] }).runs.map((r) => r.id),
    ).toEqual(['1', '2']);
    expect(JSON.stringify(timeline.body)).not.toContain('private');
    expect(JSON.stringify(sessions.body)).not.toContain('private');
    expect((await json('/api/sessions/nobody')).body).toEqual({
      sessionId: 'nobody',
      runs: [],
    });
    expect((await gateway.handle(get('/api/sessions/%E0%A4%A'))).status).toBe(
      400,
    );
  });

  it('serves the route a request took', async () => {
    history([entry({ id: 'r1' })]);
    routingLog([
      attempt({ attemptId: 'a1', success: false, outcome: 'rate_limited' }),
      attempt({ attemptId: 'a2', attemptIndex: 1, provider: 'zai' }),
    ]);
    const { json, gateway } = harness();
    const route = await json('/api/runs/r1/route');
    expect(route.status).toBe(200);
    expect(route.body).toMatchObject({ id: 'r1' });
    expect(
      (route.body as { attempts: RoutingLogRecord[] }).attempts.map(
        (a) => a.attemptId,
      ),
    ).toEqual(['a1', 'a2']);
    expect((await json('/api/runs/nobody/route')).body).toEqual({
      id: 'nobody',
      attempts: [],
    });
    // The run itself is still served by its own route.
    expect(((await json('/api/runs/r1')).body as HistoryEntry).id).toBe('r1');
    expect((await gateway.handle(get('/api/runs/%E0%A4%A/route'))).status).toBe(
      400,
    );
  });

  it('serves dead letters and puts them back on a POST', async () => {
    const { json, outbox, gateway } = harness();
    expect((await json('/api/exporter/dead')).body).toEqual({
      total: 0,
      byError: [],
      rows: [],
    });
    outbox.markDead([outbox.enqueue(usage('a'), 1000)], 'ingest 400', 2000);
    outbox.markDead([outbox.enqueue(usage('b'), 1000)], 'ingest 400', 2000);
    const dead = await json('/api/exporter/dead');
    expect(dead.body).toMatchObject({
      total: 2,
      byError: [{ error: 'ingest 400', count: 2 }],
    });
    // Reading changes nothing, and a GET is not the action.
    expect((await gateway.handle(get('/api/exporter/redrive'))).status).toBe(
      404,
    );
    expect(outbox.counts().dead).toBe(2);
    const res = await gateway.handle({
      method: 'POST',
      url: '/api/exporter/redrive',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ revived: 2 });
    expect(outbox.counts()).toMatchObject({ dead: 0, pending: 2 });
    // The retry age starts again at the gateway's clock.
    expect(outbox.claimBatch(10, T0).map((r) => r.retry_from)).toEqual([
      T0,
      T0,
    ]);
  });

  it('without an outbox there is nothing dead and nothing to redrive', async () => {
    const gateway = createGateway({
      config: defaultConfig(),
      registry: buildProviderRegistry({ env: {} as NodeJS.ProcessEnv }),
      dataDir: dir,
    });
    const dead = await gateway.handle(get('/api/exporter/dead'));
    expect(JSON.parse(dead.body)).toEqual({ total: 0, byError: [], rows: [] });
    const res = await gateway.handle({
      method: 'POST',
      url: '/api/exporter/redrive',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({
      error: 'the Tokemetry export is off',
    });
  });

  it('serves the overflow cap and what was used of it', async () => {
    const off = await harness().json('/api/overflow');
    expect(off.body).toEqual({
      mode: 'off',
      capUsd: defaultConfig().routing.dynamic.overflowMonthlyUsd,
      bookedUsd: 0,
      reservedUsd: 0,
    });
    const on = await harness(
      (c) => {
        c.routing.dynamic.mode = 'shadow';
        c.routing.dynamic.overflowMonthlyUsd = 60;
      },
      {
        overflowSpend: { booked: () => 12.5, reserved: () => 0.75 } as never,
      },
    ).json('/api/overflow');
    expect(on.body).toEqual({
      mode: 'shadow',
      capUsd: 60,
      bookedUsd: 12.5,
      reservedUsd: 0.75,
    });
  });

  it('keeps every new route behind the management-auth rule', async () => {
    history([entry({ id: 'r1', sessionId: 's' })]);
    const token = `token-${Math.random().toString(36).slice(2)}`;
    const { gateway, outbox } = harness((c) => {
      c.server.host = '0.0.0.0';
      c.server.accessToken = token;
    });
    outbox.markDead([outbox.enqueue(usage('a'), 1000)], 'x', 2000);
    for (const url of [
      '/api/sessions',
      '/api/sessions/s',
      '/api/runs/r1/route',
      '/api/exporter/dead',
      '/api/overflow',
      '/api/runs?limit=5',
    ]) {
      expect((await gateway.handle(get(url))).status, url).toBe(403);
      expect(
        (await gateway.handle(get(url, { 'x-aipp-token': token }))).status,
        url,
      ).toBe(200);
    }
    const post = (headers: Record<string, string>) =>
      gateway.handle({
        method: 'POST',
        url: '/api/exporter/redrive',
        headers: { 'content-type': 'application/json', ...headers },
        body: '{}',
      });
    expect((await post({})).status).toBe(401);
    expect((await post({ 'x-aipp-token': 'wrong' })).status).toBe(401);
    expect(outbox.counts().dead).toBe(1);
    expect((await post({ 'x-aipp-token': token })).status).toBe(200);
    expect(outbox.counts().dead).toBe(0);
  });

  it('the page is served with its policy and holds the new sections', async () => {
    const res = await harness().gateway.handle(get('/'));
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain(
      "default-src 'none'",
    );
    expect(res.headers['content-security-policy']).toContain(
      "connect-src 'self'",
    );
    for (const id of [
      'budget',
      'keys',
      'sessions',
      'dead',
      'deadnote',
      'detail',
      'live',
    ]) {
      expect(res.body, id).toContain(`id="${id}"`);
    }
    // Self-contained: nothing is loaded from anywhere.
    expect(res.body).not.toMatch(/(src|href)\s*=\s*["']?https?:/i);
    expect(res.body).not.toMatch(/<link\b|<script[^>]+src=|@import|url\(/i);
  });
});

/** A fake page: elements by id, a click handler, and the API's answers. */
function page(answers: Record<string, unknown>, live = false) {
  const script = /<script>([\s\S]*)<\/script>/.exec(dashboardHtml())?.[1];
  if (script === undefined) {
    throw new Error('no script in the page');
  }
  const elements: Record<
    string,
    { innerHTML: string; checked?: boolean; scrollIntoView?: () => void }
  > = {};
  const element = (id: string) => (elements[id] ??= { innerHTML: '' });
  element('live').checked = live;
  const base: Record<string, unknown> = {
    '/api/summary': {
      totalRequests: 0,
      successRate: 1,
      totalCostUsd: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
    },
    '/api/subscription-windows': { enabled: false, snapshots: [] },
    '/api/cache-health': { enabled: false, reports: [] },
    '/api/exporter': { pending: 0, exported: 0, dead: 0, healthy: true },
    '/api/runs': [],
    ...answers,
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const errors: unknown[] = [];
  const timers: Array<{ fn: () => unknown; ms: number }> = [];
  let click: ((event: unknown) => void) | undefined;
  const fetchFake = (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const answer = base[url];
    if (answer === undefined) {
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ error: 'nothing here' }),
      });
    }
    const value =
      typeof answer === 'function' ? (answer as () => unknown)() : answer;
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(value),
    });
  };
  const run = new Function(
    'document',
    'fetch',
    'setInterval',
    'console',
    script,
  ) as (...args: unknown[]) => void;
  run(
    {
      getElementById: element,
      querySelector: (selector: string) => element(selector),
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === 'click') click = fn;
      },
    },
    fetchFake,
    (fn: () => unknown, ms: number) => {
      timers.push({ fn, ms });
      return 0;
    },
    { error: (e: unknown) => errors.push(e) },
  );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** Click an element that has (or sits inside one that has) the attribute. */
  const clickOn = async (attribute: string, value: string) => {
    click?.({
      target: {
        closest: (selector: string) =>
          selector === `[${attribute}]`
            ? {
                getAttribute: (name: string) =>
                  name === attribute ? value : null,
              }
            : null,
      },
    });
    await settle();
  };
  return {
    elements,
    calls,
    errors,
    timers,
    settle,
    clickOn,
    base,
    click: () => click,
    detail: () => element('detail'),
  };
}

const EVIL = '<img src=x onerror=alert(1)>"\'&';
const ESCAPED = '&#60;img src=x onerror=alert(1)&#62;&#34;&#39;&#38;';

describe('the page: budget, keys, sessions and dead letters', () => {
  it('shows budget and overflow spend against their limits', async () => {
    const p = page({
      '/api/budget': {
        enabled: true,
        dailySpend: 12.345,
        dailyLimit: 50,
        hourlySpend: 10,
        hourlyLimit: 10,
        monthlySpend: 80,
        monthlyLimit: 200,
        breached: true,
        breachType: 'hourly',
        unpricedEvents: 3,
        uncertainEvents: 2,
        subscriptionEvents: 40,
        subscriptionEquivalentUsd: 17.5,
      },
      '/api/overflow': {
        mode: 'shadow',
        capUsd: 60,
        bookedUsd: 59,
        reservedUsd: 1.5,
      },
    });
    await p.settle();
    expect(p.errors).toEqual([]);
    const cards = p.elements.budget.innerHTML
      .split('<div class="card">')
      .slice(1);
    expect(cards).toEqual([
      '<div class="n ok">$12.35</div><div class="l">spent today of $50.00</div></div>',
      // At the limit counts as over.
      '<div class="n bad">$10.00</div><div class="l">spent this hour of $10.00</div></div>',
      '<div class="n ok">$80.00</div><div class="l">spent this month of $200.00</div></div>',
      '<div class="n bad">hourly</div><div class="l">budget breached</div></div>',
      '<div class="n">3</div><div class="l">requests without a price</div></div>',
      '<div class="n">2</div><div class="l">requests with unknown usage</div></div>',
      '<div class="n">$17.50</div><div class="l">on a subscription, worth at API prices</div></div>',
      // Booked plus reserved, against the cap.
      '<div class="n bad">$60.50</div><div class="l">overflow this month (shadow) of $60.00</div></div>',
    ]);
  });

  it('says so when the budget or the overflow is off, and leaves out what is zero', async () => {
    const off = page({
      '/api/budget': { enabled: false },
      '/api/overflow': {
        mode: 'off',
        capUsd: 60,
        bookedUsd: 0,
        reservedUsd: 0,
      },
    });
    await off.settle();
    expect(off.elements.budget.innerHTML).toBe(
      '<div class="card"><div class="n">off</div><div class="l">budget</div></div>' +
        '<div class="card"><div class="n">off</div><div class="l">overflow</div></div>',
    );
    const quiet = page({
      '/api/budget': {
        enabled: true,
        dailySpend: 0,
        dailyLimit: 50,
        hourlySpend: 0,
        hourlyLimit: 0,
        monthlySpend: 5,
        monthlyLimit: 0,
        breached: false,
        unpricedEvents: 0,
        uncertainEvents: 0,
        subscriptionEvents: 0,
      },
    });
    await quiet.settle();
    expect(quiet.elements.budget.innerHTML).toBe(
      '<div class="card"><div class="n ok">$0.00</div><div class="l">spent today of $50.00</div></div>' +
        // No limit: no "of", and never over.
        '<div class="card"><div class="n ok">$0.00</div><div class="l">spent this hour</div></div>',
    );
    // No answer at all: a dash, and the rest of the page still renders.
    const none = page({});
    await none.settle();
    expect(none.errors).toEqual([]);
    expect(none.elements.budget.innerHTML).toBe(
      '<div class="card"><div class="n">&ndash;</div><div class="l">budget</div></div>',
    );
    expect(none.elements.summary.innerHTML).toContain('requests');
  });

  it('lists local keys from the summary', async () => {
    const p = page({
      '/api/summary': {
        totalRequests: 3,
        successRate: 1,
        totalCostUsd: 1,
        totalInputTokens: 1,
        totalOutputTokens: 1,
        byClientKey: {
          zed: { requests: 1, costUsd: 0.5 },
          [EVIL]: { requests: 2, costUsd: 1.234 },
        },
      },
    });
    await p.settle();
    expect(p.elements.keys.innerHTML).toBe(
      `<tr><td>${ESCAPED}</td><td>2</td><td>$1.23</td></tr>` +
        '<tr><td>zed</td><td>1</td><td>$0.50</td></tr>',
    );
    const none = page({});
    await none.settle();
    expect(none.elements.keys.innerHTML).toContain(
      'no request presented a local key',
    );
  });

  it('lists sessions, escaped, each row carrying its id', async () => {
    const p = page({
      '/api/sessions': [
        {
          sessionId: EVIL,
          lastAt: at(50),
          requests: 4,
          failures: 1,
          models: ['claude-opus-5-5', EVIL],
          inputTokens: 30,
          outputTokens: 15,
          costUsd: 0.031,
          clientKeys: ['cc', EVIL],
        },
        {
          sessionId: 'abcdefgh-1234',
          lastAt: at(1),
          requests: 1,
          failures: 0,
          inputTokens: 1,
          outputTokens: 2,
          costUsd: 0,
        },
      ],
    });
    await p.settle();
    expect(p.errors).toEqual([]);
    const rows = p.elements.sessions.innerHTML.split('</tr>').filter(Boolean);
    expect(rows[0]).toBe(
      `<tr class="pick" data-session="${ESCAPED}"><td>${at(50)}</td><td>&#60;img src</td>` +
        '<td>4 <span class="bad">(1 failed)</span></td>' +
        `<td>claude-opus-5-5, ${ESCAPED}</td><td>30/15</td><td>$0.03</td><td>cc, ${ESCAPED}</td>`,
    );
    expect(rows[1]).toBe(
      `<tr class="pick" data-session="abcdefgh-1234"><td>${at(1)}</td><td>abcdefgh</td>` +
        '<td>1</td><td></td><td>1/2</td><td>$0.00</td><td></td>',
    );
    expect(p.elements.sessions.innerHTML).not.toContain('<img');
    const empty = page({ '/api/sessions': [] });
    await empty.settle();
    expect(empty.elements.sessions.innerHTML).toContain('no session yet');
  });

  it('shows dead letters with a redrive button, and nothing when there are none', async () => {
    const none = page({
      '/api/exporter/dead': { total: 0, byError: [], rows: [] },
    });
    await none.settle();
    expect(none.elements.dead.innerHTML).toBe('');

    const p = page({
      '/api/exporter/dead': {
        total: 7,
        byError: [
          { error: EVIL, count: 5 },
          { error: '', count: 2 },
        ],
        rows: [
          {
            id: 1,
            attempts: 3,
            deadAt: T0,
            provider: EVIL,
            model: EVIL,
            logicalRequestId: EVIL,
          },
          { id: 2, attempts: 0, deadAt: null },
        ],
      },
    });
    await p.settle();
    expect(p.errors).toEqual([]);
    const html = p.elements.dead.innerHTML;
    expect(html).not.toContain('<img');
    expect(html).toContain(
      '<span class="bad">7 event(s) could not be delivered to Tokemetry.</span> <button data-action="redrive">Put them back in the queue</button>',
    );
    expect(html).toContain(`<tr><td>5</td><td>${ESCAPED}</td></tr>`);
    expect(html).toContain('<tr><td>2</td><td>(no error recorded)</td></tr>');
    expect(html).toContain(
      `<tr class="pick" data-run="${ESCAPED}"><td>${at(0)}</td><td>3</td><td>${ESCAPED}</td><td>${ESCAPED}</td><td>&#60;img src</td></tr>`,
    );
    // A row without a request id cannot be opened.
    expect(html).toContain(
      '<tr><td></td><td>0</td><td></td><td></td><td></td></tr>',
    );
    expect(html).toContain('the oldest 2 of 7 are listed');
  });

  it('redrive is one POST with a JSON body, and reports what came back', async () => {
    let dead = 2;
    const p = page({
      '/api/exporter/dead': () => ({
        total: dead,
        byError: dead ? [{ error: 'x', count: dead }] : [],
        rows: [],
      }),
      '/api/exporter/redrive': () => {
        const revived = dead;
        dead = 0;
        return { revived };
      },
    });
    await p.settle();
    expect(p.elements.dead.innerHTML).toContain('2 event(s)');
    expect(p.calls.filter((c) => c.url === '/api/exporter/redrive')).toEqual(
      [],
    );
    await p.clickOn('data-action', 'redrive');
    const posts = p.calls.filter((c) => c.url === '/api/exporter/redrive');
    expect(posts).toHaveLength(1);
    expect(posts[0].init).toEqual({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(p.elements.deadnote.innerHTML).toBe(
      '2 event(s) put back in the queue',
    );
    // The list was read again and is empty now.
    expect(p.elements.dead.innerHTML).toBe('');
    expect(p.errors).toEqual([]);
  });

  it('says so when the redrive was refused or failed', async () => {
    const refused = page({
      '/api/exporter/dead': { total: 1, byError: [], rows: [] },
    });
    await refused.settle();
    // No answer is configured for the POST: the fake answers 404.
    await refused.clickOn('data-action', 'redrive');
    expect(refused.elements.deadnote.innerHTML).toBe('not done: nothing here');

    const broken = page({
      '/api/exporter/dead': { total: 1, byError: [], rows: [] },
      '/api/exporter/redrive': () => {
        throw new Error(EVIL);
      },
    });
    await broken.settle();
    await broken.clickOn('data-action', 'redrive');
    expect(broken.elements.deadnote.innerHTML).toBe(`not done: ${ESCAPED}`);
  });
});

describe('the page: requests, their route and a session timeline', () => {
  const runs = [
    entry({
      id: 'r2',
      timestamp: at(60),
      routedModel: EVIL,
      outcome: EVIL,
      success: false,
      inputTokens: null,
      outputTokens: null,
    }),
    entry({ id: EVIL, timestamp: at(0) }),
  ];

  it('each request row carries its id and is escaped', async () => {
    const p = page({ '/api/runs': runs });
    await p.settle();
    const rows = p.elements['#runs tbody'].innerHTML
      .split('</tr>')
      .filter(Boolean);
    expect(rows[0]).toBe(
      `<tr class="pick" data-run="r2"><td>${at(60)}</td><td>anthropic</td><td>${ESCAPED}</td>` +
        `<td class="bad">${ESCAPED}</td><td>?/?</td><td>0.0100</td>`,
    );
    expect(rows[1]).toContain(`data-run="${ESCAPED}"`);
    expect(p.elements['#runs tbody'].innerHTML).not.toContain('<img');
  });

  it('tells a plan request and an unknown cost from a free one', async () => {
    const free = { costEstimateUsd: undefined };
    const p = page({
      '/api/runs': [
        entry({ id: 'a', ...free, credentialClass: 'subscription' }),
        entry({ id: 'b', ...free, credentialClass: 'configured' }),
        entry({ id: 'c', costEstimateUsd: 0 }),
      ],
    });
    await p.settle();
    const cells = p.elements['#runs tbody'].innerHTML
      .split('</tr>')
      .filter(Boolean)
      .map((row) => row.slice(row.lastIndexOf('<td>') + 4, -5));
    expect(cells).toEqual(['plan', '?', '0.0000']);
  });

  it('opens a request: what it was, the route it took, and its content when there is any', async () => {
    const p = page({
      '/api/runs': runs,
      '/api/runs/r2': {
        ...entry({
          id: 'r2',
          timestamp: at(60),
          requestedModel: 'claude-opus-5-5',
          provider: 'zai',
          routedModel: 'glm-5.2',
          sessionId: 'sess-1',
          clientKey: 'cc',
          latencyMs: 61_500,
          cacheReadTokens: 7,
        }),
        credentialClass: 'configured',
        content: { request: { text: EVIL } },
      },
      '/api/runs/r2/route': {
        id: 'r2',
        attempts: [
          attempt({
            attemptIndex: 0,
            success: false,
            outcome: 'rate_limited',
            httpStatus: 429,
            latencyMs: 250,
            policy: 'cascade',
            reason: EVIL,
          }),
          attempt({
            attemptIndex: 1,
            provider: 'zai',
            routedModel: 'glm-5.2',
            latencyMs: 1500,
            fallbackFrom: 'claude-opus-5-5',
            fallbackTrigger: 'rate_limit',
            eligibilityExclusions: ['region:openai', EVIL],
          }),
          attempt({ attemptIndex: 2, fallbackFrom: 'glm-5.2' }),
        ],
      },
    });
    await p.settle();
    await p.clickOn('data-run', 'r2');
    expect(p.errors).toEqual([]);
    const html = p.elements.detail.innerHTML;
    expect(html).not.toContain('<img');
    expect(html).toContain(
      '<h2>Request r2 <button data-action="close">close</button></h2>',
    );
    for (const row of [
      `<tr><td class="l">time</td><td>${at(60)}</td></tr>`,
      '<tr><td class="l">asked for</td><td>claude-opus-5-5</td></tr>',
      '<tr><td class="l">served by</td><td>zai / glm-5.2</td></tr>',
      '<tr><td class="l">tokens in / out</td><td>10 / 5</td></tr>',
      '<tr><td class="l">read from cache</td><td>7</td></tr>',
      '<tr><td class="l">took</td><td>1 min 2 s</td></tr>',
      '<tr><td class="l">cost estimate</td><td>0.0100</td></tr>',
      '<tr><td class="l">credential</td><td>configured</td></tr>',
      '<tr><td class="l">session</td><td>sess-1</td></tr>',
      '<tr><td class="l">local key</td><td>cc</td></tr>',
    ]) {
      expect(html, row).toContain(row);
    }
    expect(html).toContain(
      '<button data-session="sess-1">show its session</button>',
    );
    expect(html).toContain(
      `<tr><td>0</td><td>anthropic</td><td>claude-sonnet-4-5</td><td class="bad">rate_limited</td><td>429</td><td>250 ms</td><td>cascade; ${ESCAPED}</td><td></td></tr>`,
    );
    expect(html).toContain(
      `<tr><td>1</td><td>zai</td><td>glm-5.2</td><td class="ok">success</td><td></td><td>1.5 s</td><td>after claude-opus-5-5 (rate_limit)</td><td>region:openai, ${ESCAPED}</td></tr>`,
    );
    expect(html).toContain('<td>after glm-5.2</td>');
    // The content, as text.
    expect(html).toContain('<h2>Content</h2><pre>');
    expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
    // The id goes into the URL encoded.
    await p.clickOn('data-run', 'a b/c?d');
    expect(p.calls.map((c) => c.url)).toContain('/api/runs/a%20b%2Fc%3Fd');
    expect(p.calls.map((c) => c.url)).toContain(
      '/api/runs/a%20b%2Fc%3Fd/route',
    );
  });

  it('says what is missing: no content, no route, no run', async () => {
    const p = page({
      '/api/runs/r1': entry({
        id: 'r1',
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
      }),
      '/api/runs/r1/route': { id: 'r1', attempts: [] },
    });
    await p.settle();
    await p.clickOn('data-run', 'r1');
    let html = p.elements.detail.innerHTML;
    expect(html).toContain(
      '<tr><td class="l">tokens in / out</td><td>? / ?</td></tr>',
    );
    expect(html).not.toContain('read from cache');
    expect(html).not.toContain('show its session');
    expect(html).not.toContain('local key');
    expect(html).toContain('the routing log has no record of this request');
    expect(html).toContain(
      'Request and response content is not shown: none was recorded for this request',
    );
    expect(html).not.toContain('<h2>Content</h2>');

    await p.clickOn('data-run', 'gone');
    html = p.elements.detail.innerHTML;
    expect(html).toContain('this request is no longer in the history log');
    expect(html).toContain('the routing log has no record of this request');
    expect(html).not.toContain('content is not shown');
    expect(p.errors).toEqual([]);

    await p.clickOn('data-action', 'close');
    expect(p.elements.detail.innerHTML).toBe('');
  });

  it('opens a session as a timeline with the time between requests', async () => {
    const p = page({
      [`/api/sessions/${encodeURIComponent('s/1')}`]: {
        sessionId: 's/1',
        runs: [
          entry({ id: 't1', timestamp: at(0), latencyMs: 900 }),
          entry({
            id: 't2',
            timestamp: at(0.4),
            routedModel: EVIL,
            cacheReadTokens: 90,
          }),
          entry({
            id: 't3',
            timestamp: at(400),
            success: false,
            outcome: 'upstream_error',
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
          }),
        ],
      },
    });
    await p.settle();
    await p.clickOn('data-session', 's/1');
    expect(p.errors).toEqual([]);
    const html = p.elements.detail.innerHTML;
    expect(html).toContain(
      '<h2>Session s/1 <button data-action="close">close</button></h2>',
    );
    const rows = html
      .split('<tbody>')[1]
      .split('</tr>')
      .filter((r) => r.startsWith('<tr'));
    expect(rows[0]).toBe(
      `<tr class="pick" data-run="t1"><td>${at(0)}</td><td></td><td>claude-sonnet-4-5</td>` +
        '<td class="ok">success</td><td>10/5</td><td>2</td><td>900 ms</td><td>0.0100</td>',
    );
    expect(rows[1]).toContain(`<td>400 ms</td><td>${ESCAPED}</td>`);
    expect(rows[1]).toContain('<td>90</td>');
    expect(rows[2]).toContain('<td>6 min 40 s</td>');
    expect(rows[2]).toContain(
      '<td class="bad">upstream_error</td><td>?/?</td><td>?</td>',
    );
    expect(html).not.toContain('<img');

    await p.clickOn('data-session', 'unknown');
    expect(p.elements.detail.innerHTML).toContain(
      'no request of this session is among the newest requests',
    );
  });

  it('brings an opened request or session into view', async () => {
    const p = page({});
    await p.settle();
    let scrolled = 0;
    p.detail().scrollIntoView = () => (scrolled += 1);
    await p.clickOn('data-run', 'r1');
    expect(scrolled).toBe(1);
    await p.clickOn('data-session', 's1');
    expect(scrolled).toBe(2);
    await p.clickOn('data-action', 'close');
    expect(scrolled).toBe(2);
  });

  it('a click on nothing in particular does nothing', async () => {
    const p = page({});
    await p.settle();
    const before = p.calls.length;
    p.click()?.({ target: { closest: () => null } });
    p.click()?.({ target: {} });
    p.click()?.({});
    await p.settle();
    expect(p.calls.length).toBe(before);
    expect(p.errors).toEqual([]);
  });
});

describe('the page: live tail', () => {
  it('is on a two-second timer beside the five-second refresh', async () => {
    const p = page({});
    await p.settle();
    expect(p.timers.map((t) => t.ms)).toEqual([5000, 2000]);
  });

  it('does nothing unless switched on', async () => {
    const p = page({ '/api/runs': [entry({ id: 'r1' })] });
    await p.settle();
    const before = p.calls.length;
    await p.timers[1].fn();
    expect(p.calls.length).toBe(before);
  });

  it('asks only for what is newer and puts it on top, once', async () => {
    const p = page(
      { '/api/runs': [entry({ id: 'r1', timestamp: at(10) })] },
      true,
    );
    await p.settle();
    const since = T0 + 10_000;
    p.base[`/api/runs?limit=200&since=${since}`] = [
      entry({ id: 'r3', timestamp: at(30) }),
      entry({ id: 'r2', timestamp: at(20) }),
      // The newest row comes back too: its time is not before "since".
      entry({ id: 'r1', timestamp: at(10) }),
    ];
    await p.timers[1].fn();
    const ids = () =>
      [
        ...p.elements['#runs tbody'].innerHTML.matchAll(/data-run="([^"]*)"/g),
      ].map((m) => m[1]);
    expect(ids()).toEqual(['r3', 'r2', 'r1']);
    // Nothing new: the next tick asks from the new newest and changes nothing.
    p.base[`/api/runs?limit=200&since=${T0 + 30_000}`] = [
      entry({ id: 'r3', timestamp: at(30) }),
    ];
    await p.timers[1].fn();
    expect(ids()).toEqual(['r3', 'r2', 'r1']);
    expect(p.calls.at(-1)?.url).toBe(
      `/api/runs?limit=200&since=${T0 + 30_000}`,
    );
    // A refresh while the tail runs does not cut the list back.
    p.base['/api/runs'] = [entry({ id: 'r3', timestamp: at(30) })];
    await p.timers[0].fn();
    await p.settle();
    expect(ids()).toEqual(['r3', 'r2', 'r1']);
    expect(p.errors).toEqual([]);
  });

  it('starts from an empty table without a time, and keeps at most 300 rows', async () => {
    const p = page({ '/api/runs': [] }, true);
    await p.settle();
    p.base['/api/runs?limit=200'] = Array.from({ length: 200 }, (_, i) =>
      entry({ id: `a${i}`, timestamp: at(1000 - i) }),
    );
    await p.timers[1].fn();
    const count = () =>
      p.elements['#runs tbody'].innerHTML.split('data-run=').length - 1;
    expect(count()).toBe(200);
    p.base[`/api/runs?limit=200&since=${T0 + 1_000_000}`] = Array.from(
      { length: 150 },
      (_, i) => entry({ id: `b${i}`, timestamp: at(2000 - i) }),
    );
    await p.timers[1].fn();
    expect(count()).toBe(300);
    expect(
      p.elements['#runs tbody'].innerHTML.startsWith(
        '<tr class="pick" data-run="b0"',
      ),
    ).toBe(true);
  });

  it('with the tail off, a refresh replaces the list', async () => {
    const p = page({ '/api/runs': [entry({ id: 'r1' })] });
    await p.settle();
    p.base['/api/runs'] = [entry({ id: 'r9' })];
    await p.timers[0].fn();
    await p.settle();
    expect(p.elements['#runs tbody'].innerHTML).toContain('data-run="r9"');
    expect(p.elements['#runs tbody'].innerHTML).not.toContain('data-run="r1"');
  });
});
