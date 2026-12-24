/**
 * Operator CLI (Task 41): `aipp doctor`, `aipp quota status` and
 * `aipp policy explain`, as pure reports and through the CLI against a test
 * data dir. Every report must state the guarantee scope and show unresolved
 * liability prominently.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig, type Config } from '../../src/config/index.js';
import {
  GUARANTEE_SCOPE,
  doctorReport,
  explainBudgetState,
  explainReport,
  quotaReport,
  type DoctorContext,
} from '../../src/cli/operator.js';
import { runCli, type CliIO } from '../../src/cli/cli.js';
import { SqliteLedgerStore } from '../../src/ops/budget/ledger.js';
import { dailyWindow, hourlyWindow } from '../../src/ops/budget/index.js';
import { openDb } from '../../src/ops/sqlite.js';
import type { Reservation } from '../../src/ops/budget/ledger.js';
import type { RouteExplanation } from '../../src/gateway/server.js';

function ctx(over: Partial<DoctorContext> = {}): DoctorContext {
  return {
    version: '9.9.9',
    nodeVersion: 'v22.0.0',
    platform: 'linux/x64',
    env: { OPENAI_API_KEY: 'sk-secret-value' },
    providers: [
      { id: 'openai', disabled: false },
      { id: 'zai', disabled: true },
      { id: 'ollama', disabled: false },
    ],
    keyEnv: { openai: 'OPENAI_API_KEY', zai: 'ZAI_API_KEY' },
    pricing: {
      knownModels: 3,
      fetchedAt: '2026-12-10T00:00:00Z',
      stale: false,
    },
    policyLoaded: false,
    ...over,
  };
}

describe('doctorReport', () => {
  it('reports a healthy default install with no warnings', () => {
    const r = doctorReport(defaultConfig(), ctx());
    const text = r.lines.join('\n');
    expect(r.warnings).toBe(0);
    expect(text).toContain('aipp 9.9.9  node v22.0.0  linux/x64');
    expect(text).toContain('sqlite synchronous=full');
    expect(text).toContain(GUARANTEE_SCOPE);
    expect(text).toMatch(/openai\s+enabled\s+key: OPENAI_API_KEY/);
    expect(text).toMatch(/zai\s+disabled\s+no key \(ZAI_API_KEY unset\)/);
    expect(text).toContain('ollama      enabled   no key needed');
    expect(text).toContain('No problems found.');
  });

  it('warns about a state file other users can read (Task 95)', () => {
    const clean = doctorReport(
      defaultConfig(),
      ctx({ stateFiles: { open: [], unknown: 0 } }),
    );
    expect(clean.warnings).toBe(0);
    expect(clean.lines.join('\n')).toContain('readable by you only');

    const r = doctorReport(
      defaultConfig(),
      ctx({
        stateFiles: { open: ['/home/me/.aipp/history.jsonl'], unknown: 2 },
      }),
    );
    expect(r.warnings).toBe(2);
    const text = r.lines.join('\n');
    expect(text).toContain(
      'WARN /home/me/.aipp/history.jsonl is readable by other users',
    );
    expect(text).toContain('2 state file(s) could not be checked');
  });

  it('shows the model catalogue and warns when it is old or damaged (Task 109)', () => {
    const catalogue = {
      models: 880,
      generatedAt: '2026-12-23T00:00:00Z',
      ageDays: 3,
      maxAgeDays: 60,
      sources: ['shipped'],
      problems: [],
      unknownNames: [],
    };
    const fresh = doctorReport(defaultConfig(), ctx({ catalogue }));
    expect(fresh.warnings).toBe(0);
    expect(fresh.lines.join('\n')).toContain(
      'model catalogue: 880 model(s), facts of 2026-12-23 (3 day(s) old)',
    );
    expect(fresh.lines.join('\n')).not.toContain('not in the catalogue');

    const old = doctorReport(
      defaultConfig(),
      ctx({
        catalogue: {
          ...catalogue,
          ageDays: 61,
          problems: [
            'the refreshed model catalogue is not JSON and was ignored',
          ],
          unknownNames: ['openai/gpt-5-mini', 'xai/grok-3'],
        },
      }),
    );
    expect(old.warnings).toBe(2);
    const text = old.lines.join('\n');
    expect(text).toContain(
      'WARN the refreshed model catalogue is not JSON and was ignored',
    );
    expect(text).toContain(
      'WARN the model catalogue is 61 days old (limit 60): run "aipp models refresh"',
    );
    // Named, with the effect, but not a warning: the source may not list it.
    expect(text).toContain(
      'not in the catalogue, so never chosen for a request that needs a capability: openai/gpt-5-mini, xai/grok-3',
    );
    // Exactly at the limit is not yet old.
    expect(
      doctorReport(
        defaultConfig(),
        ctx({ catalogue: { ...catalogue, ageDays: 60 } }),
      ).warnings,
    ).toBe(0);
  });

  it('says why the policy file is not applied (Task 112)', () => {
    const config = defaultConfig();
    config.routing.policy.enforce = true;
    const report = doctorReport(
      config,
      ctx({
        policyLoaded: false,
        policyProblems: [
          'policy.yaml has version 2; this aipp reads version 1',
        ],
      }),
    );
    expect(report.lines.join('\n')).toContain(
      'WARN routing policy not applied: policy.yaml has version 2; this aipp reads version 1',
    );
    const noted = doctorReport(
      config,
      ctx({
        policyLoaded: true,
        policyNotes: ['agents.a.fallback has no effect and is ignored'],
      }),
    );
    expect(noted.warnings).toBe(1);
    expect(noted.lines.join('\n')).toContain(
      'WARN routing policy: agents.a.fallback has no effect and is ignored',
    );
    // Not enforced: the file is not looked at.
    const off = doctorReport(
      defaultConfig(),
      ctx({ policyProblems: ['anything'] }),
    );
    expect(off.lines.join('\n')).not.toContain('anything');
  });

  it('shows tool authorization as experimental and what cannot work (Task 112)', () => {
    expect(doctorReport(defaultConfig(), ctx()).lines.join('\n')).not.toContain(
      'Tool authorization',
    );
    const config = defaultConfig();
    config.tools.enabled = true;
    const empty = doctorReport(config, ctx());
    const text = empty.lines.join('\n');
    expect(text).toContain('Tool authorization (experimental)');
    expect(text).toContain('active packs: none');
    expect(text).toContain(
      'WARN tools.enabled is on but no tool is allowed on anthropic_messages, openai_responses, openai_chat',
    );
    config.tools.activePacks = ['code'];
    config.tools.trustClientHeaders = true;
    const trusting = doctorReport(config, ctx());
    expect(trusting.lines.join('\n')).toContain('active packs: code');
    expect(trusting.lines.join('\n')).toContain(
      'WARN tools.trustClientHeaders is on: a client chooses its own tool policy',
    );
    config.tools.trustClientHeaders = false;
    // Task 137: a policy per key holds only when every client needs a key.
    config.tools.clients = { script: { packs: ['search'] } };
    expect(doctorReport(config, ctx()).lines.join('\n')).toContain(
      'WARN tools.clients has entries but server.localKeys.mode is not "required"',
    );
    config.server.localKeys.mode = 'required';
    expect(doctorReport(config, ctx()).lines.join('\n')).not.toContain(
      'tools.clients has entries',
    );
    config.server.localKeys.mode = 'optional';
    config.tools.clients = {};
    expect(doctorReport(config, ctx()).warnings).toBe(
      doctorReport(defaultConfig(), ctx()).warnings,
    );
  });

  it('lists further accounts and warns about one that cannot be used (Task 129)', () => {
    const config = defaultConfig();
    const ref = (name: string) => ({ type: 'env' as const, name });
    (config.providers as Record<string, unknown>).xai = {
      accounts: {
        work: { credential: ref('SET') },
        spare: { credential: ref('NOT_SET') },
      },
    };
    config.routing.contentUse = [
      {
        provider: 'xai',
        account: 'spare',
        use: 'no-training',
        date: '2026-12-24',
        reviewer: 'r',
        evidence: 'e',
      },
    ] as never;
    const text = doctorReport(
      config,
      ctx({
        env: { SET: 'value-not-shown' } as NodeJS.ProcessEnv,
        providers: [{ id: 'xai', disabled: false }],
      }),
    ).lines.join('\n');
    expect(text).toContain('account work: key: credentialRef');
    expect(text).toContain('account xai/work is never used');
    expect(text).toContain('account spare: key: credentialRef UNRESOLVED');
    expect(text).toContain('accounts.spare.credential resolves to nothing');
    expect(text).not.toContain('xai/spare is never used');
    expect(text).not.toContain('value-not-shown');
  });

  it('names a difficulty no model is rated for (Task 111)', () => {
    const report = doctorReport(
      defaultConfig(),
      ctx({
        catalogue: {
          models: 880,
          generatedAt: '2026-12-23T00:00:00Z',
          ageDays: 3,
          maxAgeDays: 60,
          sources: ['shipped'],
          problems: [],
          unknownNames: [],
          floorGaps: ['no model is rated "strong": a moderate turn ...'],
        },
      }),
    );
    // Stated, not a warning: rating a model is the owner's decision.
    expect(report.warnings).toBe(0);
    expect(report.lines).toContain(
      '  no model is rated "strong": a moderate turn ...',
    );
  });

  it('never prints a secret value', () => {
    const text = doctorReport(defaultConfig(), ctx()).lines.join('\n');
    expect(text).not.toContain('sk-secret-value');
  });

  it('warns about exposure, durability, egress and policy risks', () => {
    const config: Config = defaultConfig();
    config.server.host = '0.0.0.0';
    config.storage.sqlite.synchronous = 'normal';
    (config.providers as Record<string, unknown>).openai = {
      enabled: true,
      allowPrivateNetwork: true,
      credential: { type: 'env', name: 'MISSING_VAR' },
    };
    config.routing.policy.enforce = true;
    config.budget.enabled = true; // prices are used, so a missing snapshot warns
    config.alerts.webhookAllowPrivateNetwork = true;
    (config.providers as Record<string, unknown>).zai = {
      enabled: false,
      credential: { type: 'file', path: join(tmpdir(), 'aipp-missing-key') },
    };
    const r = doctorReport(
      config,
      ctx({ pricing: { knownModels: 0, stale: true } }),
    );
    const text = r.lines.join('\n');
    expect(text).toContain('WARN 0.0.0.0 is not loopback');
    expect(text).toContain('WARN synchronous=normal');
    expect(text).toContain('WARN providers.openai.allowPrivateNetwork is on');
    expect(text).toContain(
      'WARN providers.openai.credential resolves to nothing',
    );
    expect(text).toContain('WARN no price snapshot');
    expect(text).toContain('WARN routing.policy.enforce is on');
    // Task 54.9: the webhook opt-in and a missing credential file are reported.
    expect(text).toContain('WARN alerts.webhookAllowPrivateNetwork is on');
    expect(text).toContain('WARN providers.zai.credential resolves to nothing');
    expect(r.warnings).toBe(8);
  });

  it('flags an expired snapshot and accepts an access token', () => {
    const config = defaultConfig();
    config.server.host = '0.0.0.0';
    config.server.accessToken = { type: 'env', name: 'T' };
    const r = doctorReport(
      config,
      ctx({
        pricing: { knownModels: 2, fetchedAt: '2026-01-01', stale: true },
      }),
    );
    expect(r.lines.join('\n')).toContain('access token: configured');
    expect(r.lines.join('\n')).toContain('WARN the price snapshot has expired');
    expect(r.warnings).toBe(1);
  });
});

function reservation(over: Partial<Reservation>): Reservation {
  return {
    id: 'r',
    logicalRequestId: 'l',
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    state: 'dispatched',
    liabilityUsd: 0.1,
    actualUsd: null,
    dailyWindow: 'd',
    hourlyWindow: 'h',
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

describe('quotaReport', () => {
  it('leads with unresolved liability and computes headroom', () => {
    const budget = { ...defaultConfig().budget, enabled: true };
    const r = quotaReport({
      budget,
      totals: {
        dailyCommitted: 10,
        dailyLiability: 0.5,
        hourlyCommitted: 9.9,
        hourlyLiability: 0.5,
        monthlyCommitted: 0,
        monthlyLiability: 0,
      },
      open: [
        reservation({ id: 'att-u', state: 'uncertain', liabilityUsd: 0.25 }),
        reservation({ id: 'att-d', state: 'dispatched', liabilityUsd: 0.25 }),
      ],
    });
    expect(r.warnings).toBe(1);
    expect(r.lines[0]).toBe(
      'UNRESOLVED: 1 uncertain call(s) hold $0.2500 of liability.',
    );
    const text = r.lines.join('\n');
    expect(text).toContain('aipp budget release <id> --reason');
    expect(text).toMatch(/att-u\s+\$0\.250000/);
    // 50 - 10 - 0.5; the hour is over its ceiling, so no headroom.
    expect(text).toContain('headroom $39.5000');
    expect(text).toMatch(/this hour.*headroom \$0\.0000/);
    expect(text).toMatch(
      /in flight: 1 reservation\(s\)\n\s+att-d\s+dispatched/,
    );
    expect(text).toContain(GUARANTEE_SCOPE);
  });

  it('says so when the budget is disabled', () => {
    const r = quotaReport({
      budget: defaultConfig().budget,
      totals: {
        dailyCommitted: 0,
        dailyLiability: 0,
        hourlyCommitted: 0,
        hourlyLiability: 0,
        monthlyCommitted: 0,
        monthlyLiability: 0,
      },
      open: [],
    });
    expect(r.warnings).toBe(0);
    expect(r.lines.join('\n')).toContain('Budget is disabled');
  });
});

describe('explainReport', () => {
  const explanation: RouteExplanation = {
    requestedModel: 'claude-sonnet-4-5',
    policy: 'cascade',
    reason: 'cascade:primary',
    pinned: false,
    boundState: ['signed_thinking'],
    continuationPolicy: 'reject',
    hops: [
      {
        role: 'primary',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        native: true,
        credentialClass: 'configured',
        eligibility: { status: 'allowed', reason: 'built-in' },
        continuation: { action: 'allow' },
        transforms: [],
        coolingDown: false,
      },
      {
        role: 'fallback',
        provider: 'zai',
        model: 'glm-5.2',
        native: false,
        credentialClass: 'configured',
        eligibility: { status: 'disallowed', reason: 'record says no' },
        continuation: { action: 'reject', reason: 'thinking cannot move' },
        transforms: ['protocol(anthropic->openai_chat)'],
        coolingDown: true,
      },
    ],
  };

  it('shows candidates, exclusions, transforms and admission math', () => {
    const budget = {
      ...defaultConfig().budget,
      enabled: true,
      perRequestUsd: 0.5,
    };
    const r = explainReport(explanation, {
      budget,
      totals: {
        dailyCommitted: 1,
        dailyLiability: 0,
        hourlyCommitted: 10,
        hourlyLiability: 0,
        monthlyCommitted: 0,
        monthlyLiability: 0,
      },
      liability: [0.75, undefined],
    });
    const text = r.lines.join('\n');
    expect(text).toContain(
      'provider-bound state: signed_thinking (policy: reject)',
    );
    expect(text).toContain('1. primary anthropic/claude-sonnet-4-5');
    expect(text).toContain(
      'admission: liability $0.750000; daily $1.0000 of $50.00, hourly $10.0000 of $10.00 -> breach (over per-request $0.50, hourly window full) -> block',
    );
    expect(text).toContain('EXCLUDED eligibility: record says no');
    expect(text).toContain('EXCLUDED continuation: thinking cannot move');
    expect(text).toContain('EXCLUDED cooling down');
    expect(text).toContain('transforms: protocol(anthropic->openai_chat)');
    expect(text).toContain('admission: unpriced model');
    expect(r.warnings).toBe(0);
  });

  it('warns when no candidate can be dispatched', () => {
    const r = explainReport(
      { ...explanation, hops: [explanation.hops[1]] },
      { budget: defaultConfig().budget, liability: [undefined] },
    );
    expect(r.warnings).toBe(1);
    expect(r.lines.join('\n')).toContain('the request would be refused');
    expect(r.lines.join('\n')).toContain('not applied (budget disabled)');
  });
});

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

describe('operator commands against a test data dir', () => {
  let dir: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-operator-'));
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('doctor passes on a fresh install, where nothing uses prices (Task 54.9)', async () => {
    // Prices are fetched only for budgets and cost anomaly detection, both off
    // by default, so a missing snapshot is information, not a problem.
    const { io, out } = capture();
    expect(await runCli(['doctor'], { io })).toBe(0);
    expect(out.join('\n')).not.toContain('WARN no price snapshot');
    expect(out.join('\n')).toContain('prices: none');
    expect(out.join('\n')).toContain(GUARANTEE_SCOPE);
  });

  it('doctor warns about a missing snapshot when budgets are on', async () => {
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ budget: { enabled: true } }),
    );
    const { io, out } = capture();
    expect(await runCli(['doctor'], { io })).toBe(1);
    expect(out.join('\n')).toContain('WARN no price snapshot');
  });

  it('doctor reports an unresolved credentialRef instead of failing', async () => {
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        providers: {
          openai: { credential: { type: 'env', name: 'AIPP_TEST_UNSET_VAR' } },
        },
      }),
    );
    const { io, out } = capture();
    expect(await runCli(['doctor'], { io })).toBe(1);
    expect(out.join('\n')).toContain(
      'WARN providers.openai.credential resolves to nothing',
    );
  });

  it('quota status lists an uncertain call from the ledger first', async () => {
    const db = openDb(join(dir, 'budget.db'));
    const ledger = new SqliteLedgerStore(db);
    const now = Date.now();
    await ledger.admit(
      {
        id: 'att-q',
        logicalRequestId: 'l',
        provider: 'openai',
        model: 'gpt-4o',
        liabilityUsd: 0.4,
        now,
        dispatchNow: true,
      },
      {
        dailyUsd: 100,
        hourlyUsd: 100,
        perRequestUsd: 10,
        onBreach: 'block',
        dailyKey: dailyWindow(now),
        hourlyKey: hourlyWindow(now),
      },
    );
    await ledger.reconcile(
      'att-q',
      { actualUsd: undefined, usageKnown: false },
      now,
    );
    db.close();
    const { io, out } = capture();
    expect(await runCli(['quota', 'status'], { io })).toBe(1);
    expect(out[0]).toContain('UNRESOLVED: 1 uncertain call(s) hold $0.4000');
    expect(out.join('\n')).toMatch(/att-q\s+\$0\.400000\s+openai\/gpt-4o/);
  });

  it('explains a route with bound state, and its refusal', async () => {
    const body = join(dir, 'body.json');
    writeFileSync(
      body,
      JSON.stringify({
        max_tokens: 64,
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 't', signature: 's' }],
          },
          { role: 'user', content: 'next' },
        ],
      }),
    );
    const { io, out } = capture();
    const code = await runCli(
      ['policy', 'explain', 'glm-5.2', '--body', body],
      {
        io,
      },
    );
    const text = out.join('\n');
    expect(text).toContain('1. primary zai/glm-5.2');
    expect(text).toContain(
      'EXCLUDED continuation: signed thinking issued by anthropic cannot be replayed on zai (translated route)',
    );
    expect(text).toContain('the request would be refused');
    expect(code).toBe(1);
  });

  it('shows a native hop rewrite such as Bedrock store:false', async () => {
    const { io, out } = capture();
    expect(
      await runCli(['policy', 'explain', 'ergo', '--surface', 'responses'], {
        io,
      }),
    ).toBe(0);
    expect(out.join('\n')).toContain('transforms: model(alias), store');
  });

  it('rejects bad usage and unknown models', async () => {
    let c = capture();
    expect(await runCli(['policy', 'explain'], { io: c.io })).toBe(2);
    expect(c.err.join('\n')).toContain('usage: aipp policy explain');
    c = capture();
    expect(await runCli(['quota', 'bogus'], { io: c.io })).toBe(2);
    c = capture();
    expect(
      await runCli(['policy', 'explain', 'no-such-model-xyz'], { io: c.io }),
    ).toBe(1);
    expect(c.err.join('\n')).toContain('unknown model');
  });
});

describe('explainBudgetState (Task 58)', () => {
  const b = {
    enabled: true,
    dailyUsd: 10,
    hourlyUsd: 2,
    onBreach: 'downgrade',
    downgradeTo: 'claude-haiku-4-5',
  };
  const t = (hourly: number, daily: number) => ({
    dailyCommitted: daily,
    dailyLiability: 0,
    hourlyCommitted: hourly,
    hourlyLiability: 0,
    monthlyCommitted: 0,
    monthlyLiability: 0,
  });

  it('reports the percent and a reached ceiling under downgrade', () => {
    expect(explainBudgetState(b, t(1, 5))).toEqual({ percent: 50 });
    expect(explainBudgetState(b, t(2, 5))).toEqual({
      percent: 50,
      breach: { model: 'claude-haiku-4-5', breachType: 'hourly' },
    });
    expect(explainBudgetState(b, t(1, 10)).breach?.breachType).toBe('daily');
  });

  it('reports nothing when the budget is off or the action is not downgrade', () => {
    expect(explainBudgetState({ ...b, enabled: false }, t(5, 50))).toEqual({
      percent: 0,
    });
    expect(
      explainBudgetState({ ...b, onBreach: 'block' }, t(5, 5)).breach,
    ).toBeUndefined();
    expect(explainBudgetState(b, undefined)).toEqual({ percent: 0 });
  });
});
