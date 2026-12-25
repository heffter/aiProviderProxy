/**
 * Task 146: the figures as the commands print them, from files in a home of
 * their own. What the parts compute is tested in test/ops/figures.test.ts; here
 * it is that the commands use them.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runCli } from '../../src/cli/cli.js';
import { cmdBalance } from '../../src/cli/commands/budget.js';
import { quotaReport } from '../../src/cli/operator.js';
import { defaultConfig } from '../../src/config/index.js';
import { dailyWindow, hourlyWindow } from '../../src/ops/budget/budget.js';
import { SqliteLedgerStore } from '../../src/ops/budget/ledger.js';
import { dashboardHtml } from '../../src/ops/dashboard/index.js';
import { inOut, rateCard, snapshotOf } from '../ops/pricing-fixture.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aipp-figcli-'));
  vi.stubEnv('AIPP_HOME', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const put = (name: string, content: unknown): string => {
  const file = join(dir, name);
  writeFileSync(
    file,
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((l) => JSON.stringify(l)).join('\n') + '\n'
        : JSON.stringify(content),
  );
  return file;
};
const run = async (...args: string[]): Promise<string> => {
  const lines: string[] = [];
  await runCli(args, {
    io: { out: (l) => lines.push(l), err: (l) => lines.push(l) },
    configFile: join(dir, 'config.json'),
  });
  return lines.join('\n');
};
const prices = (now = new Date()) =>
  snapshotOf(
    [
      ...inOut('anthropic', 'claude-opus-5-5', 4, 20),
      rateCard('anthropic', 'claude-opus-5-5', 'cache_write_short_token', 5),
      rateCard('anthropic', 'claude-opus-5-5', 'cache_write_long_token', 8),
      ...inOut('google', 'gemini-3.1-pro-preview', 0.000001, 0.000001),
      ...inOut('openai', 'gpt-5.5', 2, 10),
    ],
    now,
  );

describe('aipp replay-eval', () => {
  it('prices the worst case of a prompt that is written to the cache', async () => {
    put('config.json', {});
    put('pricing-snapshot.json', prices());
    const worst = async (ttl?: string) => {
      put('history.jsonl', [
        {
          id: 'a',
          sessionId: 's',
          success: true,
          provider: 'anthropic',
          inputTokens: 1_000_000,
          content: {
            request: {
              max_tokens: 9000,
              messages: [
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: 'x',
                      ...(ttl
                        ? { cache_control: { type: 'ephemeral', ttl } }
                        : {}),
                    },
                  ],
                },
              ],
            },
            response: { content: [{ type: 'text', text: 'y' }] },
          },
        },
      ]);
      const text = await run(
        'replay-eval',
        '--candidates',
        'claude-opus-5-5',
        '--judge',
        'gemini-3.1-pro-preview',
        '--max-tokens',
        '1',
      );
      return /worst case \$([\d.]+)/.exec(text)?.[1];
    };
    expect(await worst()).toBe('4.00');
    expect(await worst('5m')).toBe('5.00');
    expect(await worst('1h')).toBe('8.00');
  });
});

describe('aipp window-burn', () => {
  it('leaves a ChatGPT plan out, as named in the readings file', async () => {
    const t0 = Date.parse('2026-12-12T10:00:00Z');
    const read = (account: string, ts: number, utilization: number) => ({
      ts,
      account,
      window: '7d',
      utilization,
      resetsAt: t0 + 86_400_000,
    });
    put('window-burn.jsonl', [
      read('claude', t0, 0.1),
      read('codex', t0, 0.1),
      read('claude', t0 + 60_000, 0.12),
      read('codex', t0 + 60_000, 0.9),
    ]);
    put('subscription-windows.json', {
      snapshots: [
        { account: 'codex', provider: 'openai', observedAt: t0, windows: [] },
      ],
      fired: [],
    });
    put('history.jsonl', [
      {
        timestamp: new Date(t0 + 30_000).toISOString(),
        provider: 'anthropic',
        nativeModel: 'claude-opus-5-5',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        credentialClass: 'subscription',
      },
    ]);
    put('pricing-snapshot.json', prices(new Date('2026-01-01')));
    const text = await run('window-burn');
    expect(text).toMatch(/1 interval\(s\)\s+\$2\.00 list per 1%/);
    expect(text).toContain('NOTE: these prices expired');
  });
});

describe('aipp savings', () => {
  it('marks only the decisions logged for a first request (Task 146)', async () => {
    put('config.json', {});
    put('history.jsonl', []);
    put('pricing-snapshot.json', prices());
    const decision = (sessionId: string, perModel?: true) => ({
      ts: new Date().toISOString(),
      sessionId,
      requested: 'anthropic/claude-opus-5-5',
      choice: 'openai/gpt-5.5',
      stay: true,
      subscription: true,
      ...(perModel ? { perModel } : {}),
    });
    put('dynamic-shadow.jsonl', [decision('a', true), decision('b', true)]);
    expect(await run('savings')).not.toContain('logged before');
    put('dynamic-shadow.jsonl', [decision('a', true), decision('old')]);
    expect(await run('savings')).toContain('NOTE: 1 decision(s) were logged');
  });

  it('says when its prices expired, in JSON too', async () => {
    put('config.json', {});
    put('history.jsonl', []);
    put('pricing-snapshot.json', prices(new Date('2026-01-01')));
    expect(await run('savings')).toContain('NOTE: these prices expired');
    expect(await run('savings', '--json')).toContain('"pricesExpired":true');
    put('pricing-snapshot.json', prices());
    expect(await run('savings')).not.toContain('expired');
  });
});

describe('aipp policy replay', () => {
  it('counts requests, and says which rules it cannot test', async () => {
    const policy = put(
      'policy.yaml',
      'version: 1\ntasks:\n  general:\n    preferred: gpt-5.5\n',
    );
    const line = (attemptIndex: number) => ({
      schemaVersion: 2,
      attemptIndex,
      provider: 'openai',
      routedModel: 'gpt-5.5',
    });
    const log = put('log.jsonl', [line(0), line(1), line(0)]);
    const text = await run(
      'policy',
      'replay',
      '--policy',
      policy,
      '--log',
      log,
    );
    // The rule names the model in use, in another form.
    expect(text).toContain('replayed 2 request(s): 0 changed, 2 unchanged');
    expect(text).toContain('NOT TESTED');
    expect(text).toContain('2 request(s) were taken as');
  });
});

describe('aipp policy explain', () => {
  const explain = async (budget: object, model = 'gpt-5.5') => {
    put('config.json', { budget: { enabled: true, ...budget } });
    put('pricing-snapshot.json', prices());
    vi.stubEnv('OPENAI_API_KEY', 'k');
    return run('policy', 'explain', model);
  };

  it('blocks what the gateway blocks for want of a price', async () => {
    const refuse = { unpriced: { action: 'refuse' } };
    // Other models of the provider have prices, so there is a fallback.
    expect(await explain(refuse, 'gpt-unknown-9')).toContain(
      '"refuse" -> block',
    );
    expect(await explain(refuse)).toContain('-> admit');
    expect(await explain({}, 'gpt-unknown-9')).toContain('-> admit');
  });

  it('knows the monthly ceiling', async () => {
    const db = new Database(join(dir, 'budget.db'));
    const now = Date.now();
    await new SqliteLedgerStore(db).admit(
      {
        id: 'a',
        logicalRequestId: 'l',
        provider: 'openai',
        model: 'm',
        liabilityUsd: 61,
        now,
        dispatchNow: true,
      },
      {
        dailyUsd: 0,
        hourlyUsd: 0,
        perRequestUsd: 0,
        onBreach: 'warn',
        dailyKey: dailyWindow(now),
        hourlyKey: hourlyWindow(now),
      },
    );
    db.close();
    const text = await explain({
      dailyUsd: 0,
      hourlyUsd: 0,
      perRequestUsd: 0,
      monthlyUsd: 60,
    });
    expect(text).toContain('monthly $61.0000 of $60.00');
    expect(text).toContain('monthly window full');
  });
});

describe('aipp quota status', () => {
  it('does not call an absent limit no headroom', () => {
    const totals = {
      dailyCommitted: 3,
      dailyLiability: 0,
      hourlyCommitted: 0,
      hourlyLiability: 0,
      monthlyCommitted: 0,
      monthlyLiability: 0,
    };
    const text = quotaReport({
      budget: { ...defaultConfig().budget, enabled: true, dailyUsd: 0 },
      totals,
      open: [],
    }).lines.join('\n');
    expect(text).toMatch(/today\s+no limit {2}booked \$3\.0000/);
    expect(text).toMatch(/this hour\s+limit \$10\.00/);
  });
});

describe('aipp balance', () => {
  it('counts the UTC month, and says where its records begin', async () => {
    // Late on the 31st west of Greenwich, and already January in UTC.
    vi.useFakeTimers({
      toFake: ['Date'],
      now: Date.parse('2027-01-01T03:00:00Z'),
    });
    const db = new Database(join(dir, 'budget.db'));
    const ledger = new SqliteLedgerStore(db);
    const policy = {
      dailyUsd: 0,
      hourlyUsd: 0,
      perRequestUsd: 0,
      onBreach: 'warn' as const,
      dailyKey: 'd',
      hourlyKey: 'h',
    };
    for (const [id, at, usd] of [
      ['old', '2026-12-31T23:30:00Z', 5],
      ['new', '2027-01-01T00:30:00Z', 1],
    ] as const) {
      const now = Date.parse(at);
      await ledger.admit(
        {
          id,
          logicalRequestId: id,
          provider: 'together',
          model: 'm',
          liabilityUsd: 1,
          now,
          dispatchNow: true,
        },
        policy,
      );
      await ledger.reconcile(id, { actualUsd: usd, usageKnown: true }, now);
    }
    db.close();
    const file = put('config.json', {
      budget: { enabled: true },
      providers: {
        together: { prepaid: { amountUsd: 40, asOf: '2026-12-01' } },
      },
    });
    const lines: string[] = [];
    await cmdBalance(
      { out: (l) => lines.push(l), err: (l) => lines.push(l) },
      file,
      (async () => ({ status: 500, text: async () => '' })) as never,
    );
    const text = lines.join('\n');
    expect(text).toContain('aipp this month $1.00');
    expect(text).toContain('~$34.00 left');
    expect(text).toContain('the first call on record is of 2026-12-31');
    expect(text).toContain('while budgets were on');
  });
});

describe('the dashboard page', () => {
  it('marks a total that is only a lower bound, and no window that is over', () => {
    const page = dashboardHtml();
    expect(page).toContain("' without a price'");
    expect(page).toContain("'&ge; '");
    expect(page).toContain("f.state !== 'reset' &&");
    expect(page).toContain('may be used up by now');
  });
});
