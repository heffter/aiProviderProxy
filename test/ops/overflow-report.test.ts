/**
 * `aipp overflow` (Task 73.4): the report on live overflow's sessions,
 * requests and spend, and the command that prints it.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliIO } from '../../src/cli/cli.js';
import {
  buildOverflowReport,
  overflowLines,
  readOverflowAttempts,
} from '../../src/ops/overflow/report.js';
import type { RoutingLogRecord } from '../../src/ops/trackers/routing-log-sink.js';
import type { OverflowDecision } from '../../src/routing/overflow.js';

const NOW = new Date().toISOString();

function decision(over: Partial<OverflowDecision>): OverflowDecision {
  return {
    ts: NOW,
    sessionId: 's',
    requested: 'anthropic/claude-opus-5-5',
    outcome: 'stayed',
    ...over,
  };
}

function attempt(over: Partial<RoutingLogRecord>): RoutingLogRecord {
  return {
    schemaVersion: 2,
    timestamp: '2026-12-16T10:00:00.000Z',
    logicalRequestId: 'l',
    attemptId: 'a',
    attemptIndex: 0,
    provider: 'google',
    requestedModel: 'claude-opus-5-5',
    routedModel: 'gemini-3.8-flash',
    nativeModel: 'gemini-3.8-flash',
    outcome: 'success',
    success: true,
    latencyMs: 10,
    fallbackTrigger: 'overflow',
    ...over,
  };
}

describe('buildOverflowReport', () => {
  const report = buildOverflowReport({
    mode: 'live',
    canaryPercent: 10,
    capUsd: 60,
    spentUsd: 4.5,
    month: '2026-12',
    decisions: [
      decision({
        sessionId: 'a',
        outcome: 'moved',
        choice: 'google/gemini-3.8-flash',
        complexity: 'simple',
      }),
      decision({
        sessionId: 'b',
        outcome: 'moved',
        choice: 'google/gemini-3.8-flash',
        complexity: 'moderate',
      }),
      decision({
        sessionId: 'c',
        outcome: 'moved',
        choice: 'openai/gpt-6.2-sol',
        complexity: 'complex',
      }),
      decision({ sessionId: 'd', outcome: 'stayed' }),
      decision({ sessionId: 'e', outcome: 'control' }),
      decision({ sessionId: 'f', outcome: 'control' }),
      decision({ sessionId: 'g', outcome: 'guard' }),
    ],
    attempts: [
      attempt({}),
      attempt({}),
      attempt({ success: false, outcome: 'provider_error' }),
      attempt({
        provider: 'openai',
        routedModel: 'gpt-6.2-sol',
      }),
      // A moved session refused at the cap: not a served request.
      attempt({
        provider: 'anthropic',
        routedModel: 'claude-opus-5-5',
        outcome: 'budget_exceeded',
        success: false,
      }),
      // Last month: outside the report.
      attempt({ timestamp: '2026-11-30T23:59:59.000Z' }),
    ],
  });

  it('counts sessions by outcome, and moved ones by model and difficulty', () => {
    expect(report.sessions).toEqual({
      moved: 3,
      stayed: 1,
      control: 2,
      cap: 0,
      guard: 1,
    });
    expect(report.movedByModel).toEqual({
      'google/gemini-3.8-flash': 2,
      'openai/gpt-6.2-sol': 1,
    });
    expect(report.movedByComplexity).toEqual({
      simple: 1,
      moderate: 1,
      complex: 1,
    });
  });

  it("counts this month's overflow requests, with failures and cap refusals apart", () => {
    expect(report.requests).toEqual({
      total: 4,
      succeeded: 3,
      failed: 1,
      refusedAtCap: 1,
      byModel: {
        'google/gemini-3.8-flash': { total: 3, succeeded: 2 },
        'openai/gpt-6.2-sol': { total: 1, succeeded: 1 },
      },
    });
  });

  it('prints spend against the cap and the session split', () => {
    const lines = overflowLines(report).join('\n');
    expect(lines).toContain('mode live, canary 10%');
    expect(lines).toContain('Spend 2026-12: $4.50 of $60.00 overflow cap (8%)');
    expect(lines).toContain(
      'moved 3, stayed 1, at cap 0, guard 1 (of 5 in the canary); control 2',
    );
    expect(lines).toContain('moved to google/gemini-3.8-flash: 2');
    expect(lines).toContain(
      'moved by difficulty: complex 1, moderate 1, simple 1',
    );
    expect(lines).toContain(
      'Requests 2026-12: 4 served by overflow, 3 succeeded (75%), 1 failed; 1 refused for money (the overflow cap, a budget, or no price)',
    );
  });
});

describe('readOverflowAttempts', () => {
  it('keeps only overflow attempts and skips torn lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-overflow-log-'));
    try {
      const file = join(dir, 'routing-log.jsonl');
      writeFileSync(
        file,
        [
          JSON.stringify(attempt({ attemptId: 'x1' })),
          JSON.stringify(
            attempt({ attemptId: 'x2', fallbackTrigger: 'downgrade' }),
          ),
          JSON.stringify(
            attempt({ attemptId: 'x3', fallbackTrigger: undefined }),
          ),
          '{"fallbackTrigger":"overflow", torn',
          '',
        ].join('\n'),
      );
      const got = await readOverflowAttempts(file);
      expect(got.map((a) => a.attemptId)).toEqual(['x1']);
      expect(await readOverflowAttempts(join(dir, 'missing.jsonl'))).toEqual(
        [],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('aipp overflow', () => {
  let dir: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-overflowcli-'));
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  function capture(): { io: CliIO; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    return {
      io: { out: (l) => out.push(l), err: (l) => err.push(l) },
      out,
      err,
    };
  }

  it('reports the files without rewriting the decision log', async () => {
    const decisions = join(dir, 'dynamic-live.jsonl');
    const moved = decision({
      sessionId: 'a',
      outcome: 'moved',
      choice: 'google/gemini-3.8-flash',
      complexity: 'simple',
    });
    // A duplicate line a compaction would have removed.
    writeFileSync(
      decisions,
      `${JSON.stringify(moved)}\n${JSON.stringify(moved)}\n`,
    );
    const month = NOW.slice(0, 7);
    writeFileSync(
      join(dir, 'overflow-spend.json'),
      JSON.stringify({ months: { [month]: 12.25 } }),
    );
    const { io, out } = capture();
    expect(await runCli(['overflow', '--json'], { io })).toBe(0);
    const report = JSON.parse(out[0]) as {
      spentUsd: number;
      capUsd: number;
      sessions: { moved: number };
    };
    expect(report.spentUsd).toBe(12.25);
    expect(report.capUsd).toBe(60);
    expect(report.sessions.moved).toBe(1);
    expect(readFileSync(decisions, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('rejects unknown arguments', async () => {
    const { io, err } = capture();
    expect(await runCli(['overflow', '--days', '3'], { io })).toBe(2);
    expect(err[0]).toBe('usage: aipp overflow [--json]');
  });
});
