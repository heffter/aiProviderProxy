/**
 * Offline replay harness (Task 71): turn selection from the content log,
 * tool-call validity, the blind pairwise judge and the approved spend cap.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  actionOf,
  answerSize,
  CALIBRATION_CANDIDATE,
  qualityVerdict,
  wilson,
  answerOf,
  candidateRequest,
  estimateRun,
  judgePrompt,
  lastUserText,
  parseVerdict,
  replayReportLines,
  runReplay,
  selectTurns,
  summarize,
  toolCallProblems,
  type ReplayDeps,
  type ReplayTurn,
} from '../../src/ops/replay/replay.js';
import { runCli } from '../../src/cli/cli.js';

const TOOLS = [
  {
    name: 'Read',
    input_schema: { type: 'object', required: ['file_path'] },
  },
  { name: 'Bash', input_schema: { type: 'object', required: ['command'] } },
];

function request(text: string) {
  return {
    model: 'claude-opus-5-5',
    max_tokens: 1000,
    stream: true,
    metadata: { user_id: 'session-secret' },
    context_management: { edits: [] },
    tools: TOOLS,
    messages: [{ role: 'user', content: text }],
  };
}

function historyLine(o: {
  id: string;
  session?: string;
  success?: boolean;
  provider?: string;
  text?: string;
  response?: unknown;
}) {
  return JSON.stringify({
    schemaVersion: 1,
    id: o.id,
    ...(o.session ? { sessionId: o.session } : {}),
    provider: o.provider ?? 'anthropic',
    success: o.success ?? true,
    inputTokens: 100,
    cacheReadTokens: 900,
    cacheWriteTokens: 0,
    content: {
      request: request(o.text ?? `task ${o.id}`),
      response: o.response ?? {
        streamed: true,
        text: `reference ${o.id}`,
        tool_calls: [{ name: 'Read', arguments: '{"file_path":"a.ts"}' }],
      },
    },
  });
}

/** A Claude Code probe call (max_tokens 1): not a turn (Task 71.5). */
function probeLine(id: string, session: string): string {
  const line = JSON.parse(historyLine({ id, session })) as {
    content: { request: { max_tokens: number } };
  };
  line.content.request.max_tokens = 1;
  return JSON.stringify(line);
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aipp-replay-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('answers', () => {
  it('reads a message and a streamed summary alike', () => {
    expect(
      answerOf({
        content: [
          { type: 'text', text: 'Looking.' },
          { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
        ],
      }),
    ).toEqual({
      text: 'Looking.',
      toolCalls: [{ name: 'Bash', input: { command: 'ls' } }],
    });
    expect(
      answerOf({
        streamed: true,
        text: 'x',
        tool_calls: [{ name: 'Read', arguments: '{"file_path":"a"}' }],
      }),
    ).toEqual({
      text: 'x',
      toolCalls: [{ name: 'Read', input: { file_path: 'a' } }],
    });
    expect(answerOf('nope')).toBeUndefined();
    expect(answerOf({ other: 1 })).toBeUndefined();
  });
});

describe('turn selection', () => {
  it('keeps successful Anthropic turns with content, one per session, seeded', async () => {
    const file = join(root, 'history.jsonl');
    writeFileSync(
      file,
      [
        historyLine({ id: 'a1', session: 's1' }),
        historyLine({ id: 'a2', session: 's1' }),
        historyLine({ id: 'b1', session: 's2' }),
        historyLine({ id: 'c1', session: 's3', success: false }),
        historyLine({ id: 'd1', session: 's4', provider: 'openai' }),
        JSON.stringify({ id: 'e1', sessionId: 's5', success: true }),
        '{broken',
        historyLine({ id: 'f1' }),
        probeLine('g1', 's6'),
      ].join('\n'),
    );
    const turns = await selectTurns(file, { limit: 10, seed: 7 });
    const ids = turns.map((t) => t.id).sort();
    expect(ids).toHaveLength(3);
    expect(ids).toContain('b1');
    expect(ids).toContain('f1');
    expect(ids.filter((i) => i.startsWith('a'))).toHaveLength(1);
    expect(turns[0].inputTokens).toBe(1000);
    // Same seed, same turns.
    const again = await selectTurns(file, { limit: 10, seed: 7 });
    expect(again.map((t) => t.id)).toEqual(turns.map((t) => t.id));
    expect(await selectTurns(file, { limit: 1, seed: 7 })).toHaveLength(1);
  });
});

describe('scoring', () => {
  it('finds unknown tools and missing required arguments', () => {
    const req = request('x');
    expect(
      toolCallProblems(req, {
        text: '',
        toolCalls: [
          { name: 'Read', input: { file_path: 'a' } },
          { name: 'Bash', input: {} },
          { name: 'Write', input: { path: 'b' } },
          { name: 'Read', input: 'not an object' },
        ],
      }),
    ).toEqual([
      'Bash: missing command',
      'unknown tool Write',
      'Read: arguments are not an object',
    ]);
    expect(toolCallProblems(req, { text: 'ok', toolCalls: [] })).toEqual([]);
  });

  it('sends the original request with the candidate model, unstreamed', () => {
    const body = candidateRequest(request('x'), 'gpt-6.2-sol');
    expect(body.model).toBe('gpt-6.2-sol');
    expect(body).not.toHaveProperty('stream');
    expect(body).not.toHaveProperty('metadata');
    expect(body).not.toHaveProperty('context_management');
    expect(body.tools).toEqual(TOOLS);
    expect(body.max_tokens).toBe(1000);
  });

  it('caps max_tokens at the run allowance and drops a thinking budget past it', () => {
    const original = {
      ...request('x'),
      max_tokens: 32000,
      thinking: { type: 'enabled', budget_tokens: 8000 },
    };
    const capped = candidateRequest(original, 'm', 4096);
    expect(capped.max_tokens).toBe(4096);
    expect(capped).not.toHaveProperty('thinking');
    const roomy = candidateRequest(original, 'm', 16000);
    expect(roomy.max_tokens).toBe(16000);
    expect(roomy.thinking).toEqual({ type: 'enabled', budget_tokens: 8000 });
    expect(candidateRequest(request('x'), 'm', 4096).max_tokens).toBe(1000);
    expect(original.max_tokens).toBe(32000);
  });

  it('reads the last user message, tool results included', () => {
    expect(
      lastUserText({
        messages: [
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'mid' },
          {
            role: 'user',
            content: [
              { type: 'tool_result', content: 'file body' },
              { type: 'text', text: 'now fix it' },
            ],
          },
        ],
      }),
    ).toBe('TOOL RESULT: file body\nnow fix it');
  });

  it('parses the last verdict line', () => {
    expect(parseVerdict('reasons\nWINNER: 2')).toBe('2');
    expect(parseVerdict('WINNER: 1 at first... final WINNER: TIE')).toBe('tie');
    expect(parseVerdict('winner: 1')).toBe('1');
    expect(parseVerdict('no verdict')).toBeUndefined();
  });

  it('shows both answers in the judge prompt', () => {
    const p = judgePrompt(
      'fix the bug',
      { text: 'first answer', toolCalls: [] },
      {
        text: '',
        toolCalls: [{ name: 'Bash', input: { command: 'npm test' } }],
      },
    );
    expect(p).toContain('fix the bug');
    expect(p).toContain('Answer 1:\nfirst answer');
    expect(p).toContain('TOOL CALL Bash: {"command":"npm test"}');
    expect(p).toContain('WINNER: 1, WINNER: 2, or WINNER: TIE');
  });

  it('summarizes win rate, validity and cost', () => {
    const r = summarize('m', [
      {
        turn: 'a',
        ok: true,
        toolProblems: [],
        verdict: 'win',
        costUsd: 0.1,
        judgeCostUsd: 0.01,
        latencyMs: 100,
      },
      {
        turn: 'b',
        ok: true,
        toolProblems: ['x'],
        verdict: 'tie',
        costUsd: 0.1,
        latencyMs: 300,
      },
      { turn: 'c', ok: false, status: 500, toolProblems: [] },
    ]);
    expect(r).toMatchObject({
      turns: 3,
      wins: 1,
      ties: 1,
      losses: 0,
      winRate: 0.75,
      toolValidRate: 0.5,
      costUsd: 0.21,
      medianLatencyMs: 200,
    });
    expect(r.successRate).toBeCloseTo(2 / 3);
    expect(replayReportLines([r])[0]).toContain('win rate 75%');
  });
});

function turns(n: number): ReplayTurn[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `t${i}`,
    request: request(`task ${i}`),
    reference: { text: `reference ${i}`, toolCalls: [] },
    inputTokens: 1000,
  }));
}

function deps(options: { verdict?: string; status?: number } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  let flip = 0;
  const d: ReplayDeps = {
    // Alternates: candidate first, then second.
    random: () => (flip++ % 2 === 0 ? 0.1 : 0.9),
    estimate: (_m, input, output) => input * 1e-6 + output * 1e-5,
    price: () => 0.01,
    send: async (body) => {
      sent.push(body);
      if (body.model === 'gemini-judge') {
        return {
          status: 200,
          latencyMs: 5,
          body: JSON.stringify({
            content: [
              { type: 'text', text: `ok\nWINNER: ${options.verdict ?? '1'}` },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        };
      }
      return {
        status: options.status ?? 200,
        latencyMs: 50,
        body: JSON.stringify({
          content: [
            { type: 'text', text: 'candidate' },
            { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
          ],
          usage: { input_tokens: 1000, output_tokens: 100 },
        }),
      };
    },
  };
  return { d, sent };
}

describe('run', () => {
  const settings = {
    candidates: ['gpt-6.2-sol'],
    judge: 'gemini-judge',
    maxTokens: 1000,
    approvedUsd: 10,
  };

  it('judges blind: the same verdict wins or loses by position', async () => {
    const { d, sent } = deps({ verdict: '1' });
    const { reports, stopped } = await runReplay(
      turns(2),
      { ...settings, maxTokens: 500 },
      d,
    );
    expect(stopped).toBe(false);
    for (const b of sent.filter((b) => b.model === 'gpt-6.2-sol')) {
      expect(b.max_tokens).toBe(500);
    }
    // Turn 1: candidate shown first, wins; turn 2: shown second, loses.
    expect(reports[0].results.map((r) => r.verdict)).toEqual(['win', 'loss']);
    const judgeCalls = sent.filter((b) => b.model === 'gemini-judge');
    const first = (judgeCalls[0].messages as Array<{ content: string }>)[0]
      .content;
    expect(first.indexOf('candidate')).toBeLessThan(
      first.indexOf('reference 0'),
    );
    expect(first).not.toContain('gpt-6.2-sol');
    expect(reports[0].toolValidRate).toBe(1);
  });

  it('gives the judge its own output allowance', async () => {
    const { d, sent } = deps();
    await runReplay(turns(1), settings, d);
    await runReplay(turns(1), { ...settings, judgeMaxTokens: 777 }, d);
    const judge = sent.filter((b) => b.model === 'gemini-judge');
    expect(judge.map((b) => b.max_tokens)).toEqual([4096, 777]);
  });

  it('records why a turn has no verdict', async () => {
    const { d } = deps({ verdict: 'maybe' });
    const { reports } = await runReplay(turns(1), settings, d);
    expect(reports[0].results[0].verdict).toBeUndefined();
    expect(reports[0].results[0].judgeError).toBe('no verdict (stop: unknown)');
    const failing: ReplayDeps = {
      ...d,
      send: async (body) =>
        body.model === 'gemini-judge'
          ? { status: 429, latencyMs: 1, body: '{}' }
          : d.send(body),
    };
    const lines: string[] = [];
    const run = await runReplay(turns(1), settings, {
      ...failing,
      progress: (l) => lines.push(l),
    });
    expect(run.reports[0].results[0].judgeError).toBe('judge HTTP 429');
    expect(lines[0]).toContain('unjudged: judge HTTP 429');
  });

  it('records failures without judging them', async () => {
    const { d, sent } = deps({ status: 503 });
    const { reports } = await runReplay(turns(2), settings, d);
    expect(reports[0].successRate).toBe(0);
    expect(sent.some((b) => b.model === 'gemini-judge')).toBe(false);
  });

  it('stops before a call could pass the approved amount', async () => {
    const { d, sent } = deps();
    // Worst case per turn: 1000e-6 + 1000e-5 (answer) + judge ~2.7e-3 + 1024e-5.
    const { reports, stopped, spentUsd } = await runReplay(
      turns(10),
      { ...settings, approvedUsd: 0.05 },
      d,
    );
    expect(stopped).toBe(true);
    expect(reports[0].turns).toBeLessThan(10);
    expect(spentUsd).toBeLessThanOrEqual(0.05);
    expect(sent.length).toBe(reports[0].turns * 2);
  });

  it('refuses a real run without an approved amount', async () => {
    const { d } = deps();
    await expect(
      runReplay(turns(1), { ...settings, approvedUsd: undefined }, d),
    ).rejects.toThrow(/approve-usd/);
  });

  it('keeps the judge out of the candidates and the original family', () => {
    const { d } = deps();
    expect(() =>
      estimateRun(turns(1), { ...settings, judge: 'gpt-judge' }, d),
    ).toThrow(/another family/);
    expect(() =>
      estimateRun(turns(1), { ...settings, judge: 'claude-sonnet-5-5' }, d),
    ).toThrow(/another family/);
    const est = estimateRun(turns(3), settings, {
      estimate: (m, i, o) =>
        m === 'gpt-6.2-sol' ? undefined : i * 1e-6 + o * 1e-5,
    });
    expect(est.calls).toBe(6);
    expect(est.unpriced).toEqual(['gpt-6.2-sol']);
  });
});

describe('judge statistics (Task 90)', () => {
  it('computes the 95% Wilson interval', () => {
    // 23 wins, 9 losses, 3 ties of 35: the gemini-3.8-flash replay.
    const ci = wilson(23 + 3 / 2, 35);
    expect(ci.low).toBeCloseTo(0.5348, 3);
    expect(ci.high).toBeCloseTo(0.8257, 3);
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
    // Stays inside [0, 1] at the edges.
    expect(wilson(10, 10).high).toBe(1);
    expect(wilson(0, 10).low).toBe(0);
  });

  it('judges the interval against the 10-point margin', () => {
    expect(qualityVerdict({ low: 0.41, high: 0.7 })).toBe('not-worse');
    expect(qualityVerdict({ low: 0.4, high: 0.7 })).toBe('not-worse');
    expect(qualityVerdict({ low: 0.2, high: 0.39 })).toBe('worse');
    expect(qualityVerdict({ low: 0.3, high: 0.6 })).toBe('inconclusive');
    expect(qualityVerdict({ low: 0.3, high: 0.6 }, 0.25)).toBe('not-worse');
  });

  it('names an action by its tool set, ignoring arguments and order', () => {
    expect(actionOf({ text: 'done', toolCalls: [] })).toBe('text');
    expect(
      actionOf({
        text: '',
        toolCalls: [
          { name: 'Read', input: { file_path: 'a' } },
          { name: 'Bash', input: {} },
          { name: 'Read', input: { file_path: 'b' } },
        ],
      }),
    ).toBe('Bash+Read');
    expect(
      answerSize({
        text: 'abc',
        toolCalls: [{ name: 'Read', input: { a: 1 } }],
      }),
    ).toBe(3 + 4 + '{"a":1}'.length);
  });

  it('summarizes same action, position bias and the length split', () => {
    const r = summarize('m', [
      {
        turn: 'a',
        ok: true,
        toolProblems: [],
        verdict: 'win',
        sameAction: true,
        lengthRatio: 2,
        judgePickedFirst: true,
      },
      {
        turn: 'b',
        ok: true,
        toolProblems: [],
        verdict: 'win',
        sameAction: false,
        lengthRatio: 1.5,
        judgePickedFirst: true,
      },
      {
        turn: 'c',
        ok: true,
        toolProblems: [],
        verdict: 'loss',
        sameAction: true,
        lengthRatio: 0.5,
        judgePickedFirst: false,
      },
      {
        turn: 'd',
        ok: true,
        toolProblems: [],
        verdict: 'tie',
        sameAction: true,
        lengthRatio: 0.8,
      },
    ]);
    expect(r.sameActionRate).toBe(0.75);
    expect(r.firstPickRate).toBeCloseTo(2 / 3);
    expect(r.longerWinRate).toBe(1);
    expect(r.shorterWinRate).toBe(0.25);
    expect(r.winRateCi?.low).toBeCloseTo(wilson(2.5, 4).low);
    expect(r.quality).toBe('inconclusive');
    const line = replayReportLines([r])[0];
    expect(line).toContain('95% CI');
    expect(line).toContain('inconclusive');
    expect(line).toContain('same action 75%');
    expect(line).toContain('judge picked first 67%');
    expect(line).toContain('win rate when longer 100% / shorter 25%');
  });

  it('records the action, length and position of each judged turn', async () => {
    const { d } = deps({ verdict: '1' });
    const { reports } = await runReplay(
      turns(2),
      {
        candidates: ['gpt-6.2-sol'],
        judge: 'gemini-judge',
        maxTokens: 1000,
        approvedUsd: 10,
      },
      d,
    );
    const [a, b] = reports[0].results;
    // The candidate calls Bash; the reference only answers in text.
    expect(a.sameAction).toBe(false);
    expect(a.lengthRatio).toBeGreaterThan(1);
    expect(a.judgePickedFirst).toBe(true);
    expect(b.judgePickedFirst).toBe(true);
    expect(reports[0].firstPickRate).toBe(1);
  });

  it('calibrates: the original against itself, only the judge is sent and paid', async () => {
    const { d, sent } = deps({ verdict: 'TIE' });
    const settings = {
      candidates: [CALIBRATION_CANDIDATE],
      judge: 'gemini-judge',
      maxTokens: 1000,
      approvedUsd: 10,
    };
    const est = estimateRun(turns(3), settings, {
      estimate: (_m, i, o) => i * 1e-6 + o * 1e-5,
    });
    expect(est.calls).toBe(3);
    const { reports, spentUsd } = await runReplay(turns(3), settings, d);
    expect(sent.every((b) => b.model === 'gemini-judge')).toBe(true);
    expect(sent).toHaveLength(3);
    const prompt = (sent[0].messages as Array<{ content: string }>)[0].content;
    expect(prompt.split('reference 0').length - 1).toBe(2);
    expect(reports[0]).toMatchObject({
      model: CALIBRATION_CANDIDATE,
      ties: 3,
      winRate: 0.5,
      sameActionRate: 1,
    });
    // Only the three judge calls at the mocked 0.01 each.
    expect(spentUsd).toBeCloseTo(0.03);
    // An Anthropic judge is still refused: the originals are Anthropic.
    expect(() =>
      estimateRun(
        turns(1),
        { ...settings, judge: 'claude-haiku-5-5' },
        {
          estimate: () => 0,
        },
      ),
    ).toThrow(/another family/);
  });
});

describe('aipp replay-eval', () => {
  it('dry run prices the worst case and sends nothing', async () => {
    const home = join(root, 'aipp');
    mkdirSync(home, { recursive: true });
    const saved = process.env.AIPP_HOME;
    process.env.AIPP_HOME = home;
    try {
      writeFileSync(
        join(home, 'history.jsonl'),
        [
          historyLine({ id: 'a', session: 's1' }),
          historyLine({ id: 'b', session: 's2' }),
        ].join('\n'),
      );
      writeFileSync(join(home, 'config.json'), '{}');
      const out: string[] = [];
      const fetched: string[] = [];
      const code = await runCli(
        [
          'replay-eval',
          '--candidates',
          'gpt-6.2-sol',
          '--judge',
          'gemini-3.1-pro-preview',
          '--turns',
          '5',
        ],
        {
          io: { out: (l) => out.push(l), err: (l) => out.push(l) },
          configFile: join(home, 'config.json'),
          fetchImpl: (async (url: string) => {
            fetched.push(url);
            return new Response('{}');
          }) as typeof fetch,
        },
      );
      expect(code).toBe(0);
      expect(out[0]).toContain('2 turns from 2 sessions');
      expect(out.join('\n')).toContain('Dry run: nothing was sent');
      expect(fetched).toEqual([]);
      expect(readdirSync(home).some((f) => f.startsWith('replay-eval-'))).toBe(
        false,
      );
    } finally {
      if (saved === undefined) {
        delete process.env.AIPP_HOME;
      } else {
        process.env.AIPP_HOME = saved;
      }
    }
  });

  it('--calibrate prices only the judge calls', async () => {
    const home = join(root, 'aipp');
    mkdirSync(home, { recursive: true });
    const saved = process.env.AIPP_HOME;
    process.env.AIPP_HOME = home;
    try {
      writeFileSync(
        join(home, 'history.jsonl'),
        [
          historyLine({ id: 'a', session: 's1' }),
          historyLine({ id: 'b', session: 's2' }),
        ].join('\n'),
      );
      writeFileSync(join(home, 'config.json'), '{}');
      const out: string[] = [];
      const code = await runCli(
        ['replay-eval', '--calibrate', '--judge', 'gemini-3.1-pro-preview'],
        {
          io: { out: (l) => out.push(l), err: (l) => out.push(l) },
          configFile: join(home, 'config.json'),
        },
      );
      expect(code).toBe(0);
      expect(out[0]).toContain('2 turns from 2 sessions');
      expect(out[0]).toContain('2 calls');
    } finally {
      if (saved === undefined) {
        delete process.env.AIPP_HOME;
      } else {
        process.env.AIPP_HOME = saved;
      }
    }
  });

  it('rejects missing arguments', async () => {
    const err: string[] = [];
    expect(
      await runCli(['replay-eval', '--candidates', 'x'], {
        io: { out: () => undefined, err: (l) => err.push(l) },
      }),
    ).toBe(2);
    expect(err[0]).toContain('usage: aipp replay-eval');
  });
});
