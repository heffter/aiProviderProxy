/**
 * Council evaluation harness (Task 79, phase 1): question sources and
 * selection, the worst-case estimate and judge rule, the blind run, the
 * summary and the CLI dry run.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agreementBand,
  councilEvalLines,
  councilJudgePrompt,
  estimateCouncilEval,
  historyQuestions,
  runCouncilEval,
  selectHardQuestions,
  summarizeCouncilEval,
  transcriptQuestions,
  typedQuestion,
  type CouncilEvalDeps,
  type CouncilEvalSettings,
  type EvalQuestion,
  type QuestionResult,
  type RawQuestion,
} from '../../src/ops/council-eval/eval.js';
import { runCli } from '../../src/cli/cli.js';

/** Scores `complex`: analytical (2) + architecture (3). */
function hard(topic: string): string {
  return `Please analyze the architecture of the ${topic} module and tell me where the boundaries should be drawn.`;
}

/** Long enough, but `simple`. */
const EASY =
  'Please tell me what time it is in the office right now, I need to know soon today.';

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

async function* from(qs: RawQuestion[]): AsyncGenerator<RawQuestion> {
  for (const q of qs) yield q;
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aipp-council-eval-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('question sources', () => {
  it('reads the typed question, without injected reminders with attributes', () => {
    expect(
      typedQuestion({
        messages: [
          { role: 'user', content: 'first question' },
          { role: 'assistant', content: 'ok' },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '<system-reminder id="x1">noise</system-reminder>',
              },
              { type: 'text', text: 'second question' },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }],
          },
        ],
      }),
    ).toBe('second question');
    expect(typedQuestion({})).toBeUndefined();
  });

  it('takes only human-typed transcript lines', async () => {
    const dir = join(root, 'projects', 'p1');
    mkdirSync(dir, { recursive: true });
    const line = (o: Record<string, unknown>) =>
      JSON.stringify({
        type: 'user',
        sessionId: 's1',
        uuid: `u${Math.random()}`,
        message: { role: 'user', content: 'typed' },
        ...o,
      });
    writeFileSync(
      join(dir, 'a.jsonl'),
      [
        line({
          turnOrigin: 'human',
          uuid: 'keep',
          message: { role: 'user', content: 'mine' },
        }),
        line({ turnOrigin: 'human', isSidechain: true }),
        line({ turnOrigin: 'human', isMeta: true }),
        line({ turnOrigin: 'human', isCompactSummary: true }),
        line({ turnOrigin: 'sdk', entrypoint: 'sdk-cli' }),
        line({ turnOrigin: 'task_notification' }),
        line({ type: 'assistant', turnOrigin: 'human' }),
        line({
          turnOrigin: 'human',
          message: {
            role: 'user',
            content: '<system-reminder>x</system-reminder>',
          },
        }),
        '{torn',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    const qs = await collect(transcriptQuestions(join(root, 'projects')));
    expect(qs).toEqual([{ id: 'keep', sessionId: 's1', text: 'mine' }]);
    expect(await collect(transcriptQuestions(join(root, 'missing')))).toEqual(
      [],
    );
  });

  it('takes Claude Code turns from the content log, without generated prompts', async () => {
    const file = join(root, 'history.jsonl');
    const entry = (o: Record<string, unknown>, text: string) =>
      JSON.stringify({
        id: `h${text.length}`,
        sessionId: 's',
        success: true,
        provider: 'anthropic',
        content: {
          request: {
            tools: [{ name: 'Read' }],
            messages: [{ role: 'user', content: text }],
          },
        },
        ...o,
      });
    writeFileSync(
      file,
      [
        entry({}, 'a typed question'),
        entry({}, 'You are an AI assistant helping to update a subtask.'),
        entry(
          {
            content: {
              request: { messages: [{ role: 'user', content: 'no tools' }] },
            },
          },
          'x',
        ),
        entry({ success: false }, 'failed one'),
        entry({ provider: 'openai' }, 'other provider'),
        'not json "content"',
        JSON.stringify({ id: 'meta-only' }),
      ].join('\n'),
    );
    const qs = await collect(historyQuestions(file));
    expect(qs.map((q) => q.text)).toEqual(['a typed question']);
  });
});

describe('selectHardQuestions', () => {
  it('keeps distinct complex questions of a sensible length, capped per session', async () => {
    const raw: RawQuestion[] = [
      { id: 'a1', sessionId: 'A', text: hard('billing') },
      { id: 'a2', sessionId: 'A', text: hard('routing') },
      { id: 'a3', sessionId: 'A', text: hard('budget') },
      { id: 'b1', sessionId: 'B', text: hard('cache') },
      { id: 'b2', sessionId: 'B', text: hard('cache') }, // duplicate text
      { id: 'c1', sessionId: 'C', text: EASY }, // not complex
      { id: 'c2', sessionId: 'C', text: 'analyze architecture' }, // too short
      { id: 'c3', sessionId: 'C', text: `<command-name>${hard('x')}` }, // client tag
      { id: 'c4', sessionId: 'C', text: hard('y').repeat(200) }, // too long
    ];
    const picked = await selectHardQuestions(from(raw), {
      limit: 10,
      seed: 1,
      perSession: 2,
    });
    expect(picked.map((q) => q.id).sort()).toHaveLength(3);
    expect(picked.filter((q) => q.sessionId === 'A')).toHaveLength(2);
    expect(picked.find((q) => q.sessionId === 'B')?.id).toBe('b1');
    for (const q of picked) expect(q.score).toBeGreaterThanOrEqual(4);
    // Seeded: the same seed picks the same questions in the same order.
    const again = await selectHardQuestions(from(raw), {
      limit: 10,
      seed: 1,
      perSession: 2,
    });
    expect(again.map((q) => q.id)).toEqual(picked.map((q) => q.id));
    const limited = await selectHardQuestions(from(raw), { limit: 1, seed: 1 });
    expect(limited).toHaveLength(1);
  });
});

const QUESTIONS: EvalQuestion[] = [
  { id: 'q1', text: hard('one'), score: 5 },
  { id: 'q2', text: hard('two'), score: 5 },
];

const SETTINGS: CouncilEvalSettings = {
  baselines: ['claude-opus-5-5', 'claude-sonnet-5-5'],
  judge: 'gemini-judge',
  maxTokens: 1000,
  judgeMaxTokens: 500,
  councilCapUsd: 0.5,
  councilModels: ['claude-opus-5-5'],
  approvedUsd: 10,
};

function deps(options: { verdict?: string; councilStatus?: number } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const asked: Array<Record<string, unknown>> = [];
  let flip = 0;
  const d: CouncilEvalDeps = {
    random: () => (flip++ % 2 === 0 ? 0.1 : 0.9),
    estimate: (_m, input, output) => input * 1e-6 + output * 1e-5,
    price: (model) => (model === 'gemini-judge' ? 0.001 : 0.02),
    council: async (body) => {
      asked.push(body);
      return {
        status: options.councilStatus ?? 200,
        latencyMs: 400,
        body: JSON.stringify({
          answer: 'COUNCIL ANSWER',
          costUsd: 0.2,
          rounds: 1,
          agreement: 0.75,
        }),
      };
    },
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
        status: 200,
        latencyMs: 100,
        body: JSON.stringify({
          content: [{ type: 'text', text: `BASELINE ${String(body.model)}` }],
          usage: { input_tokens: 50, output_tokens: 50 },
        }),
      };
    },
  };
  return { d, sent, asked };
}

describe('estimateCouncilEval', () => {
  it('prices the council at its cap plus every baseline and judge call', () => {
    const est = estimateCouncilEval(QUESTIONS, SETTINGS, {
      estimate: () => 0.01,
    });
    // Per question: council 0.5 + 2 x (answer 0.01 + judge 0.01).
    expect(est.worstCaseUsd).toBeCloseTo(2 * 0.54);
    expect(est.calls).toBe(2 * 5);
    expect(
      estimateCouncilEval(QUESTIONS, SETTINGS, {
        estimate: () => undefined,
      }).unpriced.sort(),
    ).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'gemini-judge']);
  });

  it('refuses a judge of a family that answers', () => {
    expect(() =>
      estimateCouncilEval(
        QUESTIONS,
        { ...SETTINGS, judge: 'claude-haiku-5-5' },
        {
          estimate: () => 0,
        },
      ),
    ).toThrow(/another family/);
    expect(() =>
      estimateCouncilEval(
        QUESTIONS,
        { ...SETTINGS, judge: 'gpt-6.2-sol', councilModels: ['gpt-6.2-sol'] },
        { estimate: () => 0 },
      ),
    ).toThrow(/another family/);
  });
});

describe('runCouncilEval', () => {
  it('judges blind: the council wins or loses by position', async () => {
    const { d, sent, asked } = deps({ verdict: '1' });
    const { results, report } = await runCouncilEval(QUESTIONS, SETTINGS, d);
    expect(asked[0]).toMatchObject({
      question: QUESTIONS[0]!.text,
      maxCostUsd: 0.5,
    });
    // Alternating positions: shown first wins, shown second loses.
    expect(results.flatMap((r) => r.pairs.map((p) => p.verdict))).toEqual([
      'win',
      'loss',
      'win',
      'loss',
    ]);
    const judgePrompts = sent
      .filter((b) => b.model === 'gemini-judge')
      .map((b) => (b.messages as Array<{ content: string }>)[0]!.content);
    expect(judgePrompts[0]!.indexOf('COUNCIL ANSWER')).toBeLessThan(
      judgePrompts[0]!.indexOf('BASELINE'),
    );
    expect(judgePrompts[1]!.indexOf('COUNCIL ANSWER')).toBeGreaterThan(
      judgePrompts[1]!.indexOf('BASELINE'),
    );
    // Baselines get the bare question, no tools.
    const baseline = sent.find((b) => b.model === 'claude-opus-5-5')!;
    expect(baseline.tools).toBeUndefined();
    expect(baseline.messages).toEqual([
      { role: 'user', content: QUESTIONS[0]!.text },
    ]);
    const pair = results[0]!.pairs[0]!;
    expect(pair.costMultiplier).toBeCloseTo(0.2 / 0.02);
    expect(pair.latencyMultiplier).toBeCloseTo(4);
    expect(results[0]!.council).toMatchObject({
      ok: true,
      rounds: 1,
      agreement: 0.75,
    });
    // 2 x (council 0.2 + 2 x (baseline 0.02 + judge 0.001)).
    expect(report.spentUsd).toBeCloseTo(2 * 0.242);
    expect(report.stopped).toBe(false);
  });

  it('does not judge when the council failed', async () => {
    const { d, sent } = deps({ councilStatus: 503 });
    const { results, report } = await runCouncilEval(QUESTIONS, SETTINGS, d);
    // No council answer: neither the judge nor the baselines are paid.
    expect(sent).toEqual([]);
    expect(results[0]!.council).toMatchObject({ ok: false, status: 503 });
    expect(report.councilOk).toBe(0);
    expect(report.recommendation).toBe('inconclusive');
  });

  it('books an answered but unreadable judge reply at its estimate', async () => {
    const { d } = deps();
    const send = d.send;
    d.send = async (body) =>
      body.model === 'gemini-judge'
        ? { status: 200, latencyMs: 1, body: 'not json' }
        : send(body);
    const { results } = await runCouncilEval([QUESTIONS[0]!], SETTINGS, d);
    expect(results[0]!.pairs[0]!.judgeError).toBe('unreadable judge reply');
    expect(results[0]!.judgeCostUsd).toBeGreaterThan(0);
  });

  it('stops before a question could pass the approved amount', async () => {
    const { d, asked } = deps();
    const { report } = await runCouncilEval(
      QUESTIONS,
      { ...SETTINGS, approvedUsd: 0.6 },
      d,
    );
    expect(asked).toHaveLength(1);
    expect(report.stopped).toBe(true);
    await expect(
      runCouncilEval(QUESTIONS, { ...SETTINGS, approvedUsd: undefined }, d),
    ).rejects.toThrow(/approved amount/);
  });
});

describe('summarizeCouncilEval', () => {
  function result(
    verdicts: Array<'win' | 'loss' | 'tie'>,
    agreement?: number,
  ): QuestionResult[] {
    return verdicts.map((v, i) => ({
      question: `q${i}`,
      score: 5,
      council: { ok: true, ...(agreement !== undefined ? { agreement } : {}) },
      baselines: [],
      pairs: [
        {
          baseline: 'opus',
          verdict: v,
          costMultiplier: i + 1,
          latencyMultiplier: 2,
        },
      ],
      judgeCostUsd: 0,
    }));
  }

  it('calls the council better only when its whole interval is above 50%', () => {
    const better = summarizeCouncilEval(
      result(Array(30).fill('win')),
      { baselines: ['opus'] },
      1,
      false,
    );
    expect(better.baselines[0]).toMatchObject({ wins: 30, verdict: 'better' });
    expect(better.recommendation).toBe('proceed');
    expect(better.baselines[0]!.costMultiplier).toEqual({
      mean: 15.5,
      p95: 29,
    });
    expect(better.agreement).toEqual({ none: 30 });

    const worse = summarizeCouncilEval(
      result(Array(30).fill('loss'), 0.9),
      { baselines: ['opus'] },
      1,
      false,
    );
    expect(worse.baselines[0]!.verdict).toBe('worse');
    expect(worse.recommendation).toBe('do-not-proceed');
    expect(worse.agreement).toEqual({ '0.8-1': 30 });

    const even = summarizeCouncilEval(
      result(['win', 'loss', 'tie']),
      { baselines: ['opus'] },
      1,
      false,
    );
    expect(even.baselines[0]!.verdict).toBe('inconclusive');
    expect(even.recommendation).toBe('inconclusive');
    const lines = councilEvalLines(even);
    expect(lines.join('\n')).toContain('council vs opus: 1W/1L/1T');
    expect(lines.join('\n')).toContain('recommendation: inconclusive');
  });

  it('bands Kendall W', () => {
    expect([undefined, 0.1, 0.3, 0.5, 0.7, 0.95].map(agreementBand)).toEqual([
      'none',
      '0-0.2',
      '0.2-0.4',
      '0.4-0.6',
      '0.6-0.8',
      '0.8-1',
    ]);
  });

  it('asks the judge not to prefer length', () => {
    expect(councilJudgePrompt('q', 'a', 'b')).toContain(
      'Do not prefer an answer for being longer',
    );
  });
});

describe('aipp council-eval', () => {
  function withHome(fn: (home: string) => Promise<void>) {
    return async () => {
      const home = join(root, 'aipp');
      mkdirSync(home, { recursive: true });
      const saved = process.env.AIPP_HOME;
      process.env.AIPP_HOME = home;
      try {
        await fn(home);
      } finally {
        if (saved === undefined) delete process.env.AIPP_HOME;
        else process.env.AIPP_HOME = saved;
      }
    };
  }

  it(
    'dry run takes transcript questions, prices them and sends nothing',
    withHome(async (home) => {
      const dir = join(root, 'transcripts');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 's.jsonl'),
        [hard('alpha'), hard('beta')]
          .map((text, i) =>
            JSON.stringify({
              type: 'user',
              turnOrigin: 'human',
              uuid: `u${i}`,
              sessionId: 's1',
              message: { role: 'user', content: text },
            }),
          )
          .join('\n'),
      );
      writeFileSync(join(home, 'config.json'), '{}');
      const out: string[] = [];
      const fetched: string[] = [];
      const code = await runCli(
        [
          'council-eval',
          '--judge',
          'gemini-3.1-pro-preview',
          '--transcripts',
          dir,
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
      expect(out[0]).toContain('2 hard questions from 1 sessions');
      expect(out[0]).toContain('council capped at $1 a question');
      expect(out.join('\n')).toContain('The council is off');
      expect(out.join('\n')).toContain('Dry run: nothing was sent');
      expect(fetched).toEqual([]);
    }),
  );

  it(
    'refuses a real run while the council is off',
    withHome(async (home) => {
      writeFileSync(join(home, 'history.jsonl'), '');
      writeFileSync(join(home, 'config.json'), '{}');
      const err: string[] = [];
      const code = await runCli(
        [
          'council-eval',
          '--judge',
          'gemini-3.1-pro-preview',
          '--source',
          'history',
          '--approve-usd',
          '5',
        ],
        {
          io: { out: () => undefined, err: (l) => err.push(l) },
          configFile: join(home, 'config.json'),
        },
      );
      expect(code).toBe(1);
      expect(err.join('\n')).toContain('turn the council on');
    }),
  );

  it('rejects bad arguments', async () => {
    const err: string[] = [];
    const io = { out: () => undefined, err: (l: string) => err.push(l) };
    expect(await runCli(['council-eval'], { io })).toBe(2);
    expect(
      await runCli(['council-eval', '--judge', 'g', '--source', 'web'], { io }),
    ).toBe(2);
    expect(
      await runCli(['council-eval', '--judge', 'g', '--cap-usd', '0'], { io }),
    ).toBe(2);
    expect(err[0]).toContain('usage: aipp council-eval');
  });
});
