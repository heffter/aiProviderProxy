/**
 * Council core (Task 74.1): ported ranking parse and aggregation, judge
 * rules, the cost cap, the revision round and the chairman fallback.
 */
import { describe, expect, it } from 'vitest';
import {
  CouncilCallError,
  CouncilError,
  kendallW,
  parseRanking,
  rankingPrompt,
  runCouncil,
  shuffled,
  type CouncilCall,
  type CouncilDeps,
  type CouncilSettings,
} from '../../src/council/index.js';

const family = (m: string) => (m.startsWith('claude') ? 'anthropic' : 'openai');

const SETTINGS: CouncilSettings = {
  proposers: ['claude-a', 'claude-a', 'claude-a'],
  judges: ['gpt-j'],
  chairman: 'claude-a',
  maxCostUsd: 1,
  maxRounds: 2,
  agreementThreshold: 0.6,
  maxTokens: 100,
};

/** The labels of a ranking prompt, in the order the judge sees them. */
function shownAnswers(prompt: string): string[] {
  return [...prompt.matchAll(/^Response [A-Z]:\n(.*)$/gm)].map((m) => m[1]);
}

/**
 * Fake host: proposers answer `answer-<n>`; a judge ranks by a preference
 * list of answer texts; the chairman says `synthesis`.
 */
function host(options: {
  prefer?: Record<string, string[]>;
  failChair?: boolean;
  costUsd?: number;
  estimate?: number;
  failProposers?: boolean;
}) {
  const calls: CouncilCall[] = [];
  let n = 0;
  const deps: CouncilDeps = {
    familyOf: family,
    estimateUsd: () => options.estimate ?? 0.01,
    random: () => 0.3,
    complete: async (call) => {
      calls.push(call);
      const cost = options.costUsd ?? 0.01;
      if (call.prompt.startsWith('You are evaluating')) {
        const shown = shownAnswers(call.prompt);
        const pref = options.prefer?.[call.model] ?? [...shown].sort();
        const order = [...shown].sort(
          (a, b) => pref.indexOf(a) - pref.indexOf(b),
        );
        const lines = order.map(
          (a, i) =>
            `${i + 1}. Response ${String.fromCharCode(65 + shown.indexOf(a))}`,
        );
        return {
          text: `critique by ${call.model}\n\nFINAL RANKING:\n${lines.join('\n')}`,
          costUsd: cost,
        };
      }
      if (call.prompt.startsWith('You are the Chairman')) {
        if (options.failChair) {
          throw new Error('chairman down');
        }
        return { text: 'synthesis', costUsd: cost };
      }
      if (call.prompt.startsWith('You answered')) {
        const own = /Your answer:\n(.*)\n/.exec(call.prompt)?.[1];
        return { text: `${own}-revised`, costUsd: cost };
      }
      if (options.failProposers) {
        throw new Error('down');
      }
      n++;
      return { text: `answer-${n}`, costUsd: cost };
    },
  };
  return { deps, calls };
}

describe('ranking parse (ported from llm-council)', () => {
  it('reads the numbered FINAL RANKING section', () => {
    expect(
      parseRanking(
        'Response A is weak, Response C strong.\n\nFINAL RANKING:\n1. Response C\n2. Response A\n3. Response B',
      ),
    ).toEqual(['Response C', 'Response A', 'Response B']);
  });

  it('falls back to labels after the header, then anywhere', () => {
    expect(parseRanking('FINAL RANKING: Response B then Response A')).toEqual([
      'Response B',
      'Response A',
    ]);
    expect(parseRanking('I prefer Response B over Response A')).toEqual([
      'Response B',
      'Response A',
    ]);
  });

  it('keeps the first place of a repeated label', () => {
    expect(
      parseRanking(
        'FINAL RANKING:\n1. Response B\n2. Response B\n3. Response A',
      ),
    ).toEqual(['Response B', 'Response A']);
  });

  it('builds the llm-council ranking prompt', () => {
    const p = rankingPrompt('Q?', ['one', 'two']);
    expect(p).toContain('Question: Q?');
    expect(p).toContain('Response A:\none');
    expect(p).toContain('Response B:\ntwo');
    expect(p).toContain('FINAL RANKING:');
  });
});

describe('agreement and shuffling', () => {
  it('computes Kendall W', () => {
    expect(
      kendallW([
        [1, 2, 3],
        [1, 2, 3],
      ]),
    ).toBe(1);
    expect(
      kendallW([
        [1, 2, 3],
        [3, 2, 1],
      ]),
    ).toBe(0);
    expect(kendallW([[1, 2, 3]])).toBeUndefined();
  });

  it('shuffles a copy, every item once', () => {
    const items = [1, 2, 3, 4];
    let r = 0;
    const out = shuffled(items, () => (r = (r + 0.37) % 1));
    expect(out.sort()).toEqual(items);
    expect(items).toEqual([1, 2, 3, 4]);
  });
});

describe('council run', () => {
  it('runs Self-MoA: proposals, one judge, chairman', async () => {
    const { deps, calls } = host({});
    const result = await runCouncil('Q?', SETTINGS, deps);
    expect(result.answer).toBe('synthesis');
    expect(result.source).toBe('chairman');
    expect(result.rounds).toBe(1);
    expect(result.agreement).toBe(1);
    expect(calls.map((c) => c.model)).toEqual([
      'claude-a',
      'claude-a',
      'claude-a',
      'gpt-j',
      'claude-a',
    ]);
    expect(result.costUsd).toBeCloseTo(0.05);
    // The default judge order is alphabetical: answer-1 best.
    expect(result.candidates.map((c) => [c.id, c.meanRank])).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
    // The chairman sees the answers best-ranked first, anonymized.
    const chair = calls[4].prompt;
    expect(chair.indexOf('answer-1')).toBeLessThan(chair.indexOf('answer-3'));
    expect(chair).not.toContain('claude-a');
  });

  it('shows each judge the answers anonymized and shuffled', async () => {
    const { deps, calls } = host({});
    await runCouncil('Q?', { ...SETTINGS, judges: ['gpt-j', 'gpt-k'] }, deps);
    const judged = calls.filter((c) =>
      c.prompt.startsWith('You are evaluating'),
    );
    expect(judged).toHaveLength(2);
    for (const j of judged) {
      expect(j.prompt).not.toContain('claude-a');
      expect(shownAnswers(j.prompt).sort()).toEqual([
        'answer-1',
        'answer-2',
        'answer-3',
      ]);
    }
    // random 0.3 moves answers out of proposal order.
    expect(shownAnswers(judged[0].prompt)).not.toEqual([
      'answer-1',
      'answer-2',
      'answer-3',
    ]);
  });

  it('refuses a judge from a proposer family', async () => {
    const { deps } = host({});
    await expect(
      runCouncil('Q?', { ...SETTINGS, judges: ['claude-j'] }, deps),
    ).rejects.toThrow(/another family/);
  });

  it('in a mixed council a judge never ranks its own answer', async () => {
    const { deps, calls } = host({});
    const familyOf = (m: string) => (m === 'gpt-j' ? 'openai-j' : family(m));
    await runCouncil(
      'Q?',
      { ...SETTINGS, proposers: ['claude-a', 'gpt-x'], judges: ['gpt-j'] },
      { ...deps, familyOf: (m) => (m === 'gpt-x' ? 'x' : familyOf(m)) },
    );
    expect(calls.filter((c) => c.model === 'gpt-j')).toHaveLength(1);
    // Same model as judge and proposer:
    const second = host({});
    const result = await runCouncil(
      'Q?',
      {
        ...SETTINGS,
        proposers: ['claude-a', 'gpt-j', 'claude-a'],
        judges: ['gpt-j'],
      },
      { ...second.deps, familyOf: (m) => m },
    );
    const judgePrompt = second.calls.find((c) =>
      c.prompt.startsWith('You are evaluating'),
    )!.prompt;
    expect(shownAnswers(judgePrompt)).not.toContain('answer-2');
    expect(result.candidates.find((c) => c.id === 1)?.rankings).toBe(0);
  });

  it('revises once when the judges disagree, then stops', async () => {
    const { deps, calls } = host({
      prefer: {
        'gpt-j': [
          'answer-1',
          'answer-2',
          'answer-3',
          'answer-1-revised',
          'answer-2-revised',
          'answer-3-revised',
        ],
        'gpt-k': [
          'answer-3',
          'answer-2',
          'answer-1',
          'answer-3-revised',
          'answer-2-revised',
          'answer-1-revised',
        ],
      },
    });
    const result = await runCouncil(
      'Q?',
      { ...SETTINGS, judges: ['gpt-j', 'gpt-k'] },
      deps,
    );
    expect(result.rounds).toBe(2);
    expect(result.agreement).toBe(0);
    const revisions = calls.filter((c) => c.prompt.startsWith('You answered'));
    expect(revisions).toHaveLength(3);
    // Each proposer sees both critiques.
    expect(revisions[0].prompt).toContain('critique by gpt-j');
    expect(revisions[0].prompt).toContain('critique by gpt-k');
    const chair = calls.at(-1)!;
    expect(chair.prompt).toContain('answer-1-revised');
    expect(result.answer).toBe('synthesis');
  });

  it('does not revise when the judges agree', async () => {
    const { deps, calls } = host({});
    const result = await runCouncil(
      'Q?',
      { ...SETTINGS, judges: ['gpt-j', 'gpt-k'] },
      deps,
    );
    expect(result.agreement).toBe(1);
    expect(result.rounds).toBe(1);
    expect(calls.some((c) => c.prompt.startsWith('You answered'))).toBe(false);
  });

  it('returns the top-ranked answer when the chairman fails', async () => {
    const { deps } = host({ failChair: true });
    const result = await runCouncil('Q?', SETTINGS, deps);
    expect(result.source).toBe('top-ranked');
    expect(result.answer).toBe('answer-1');
    expect(result.stages.at(-1)).toMatchObject({ stage: 'chair', ok: false });
  });

  it('counts a call that broke at its estimate, and a refused one at nothing (Task 143)', async () => {
    const cost = async (error: Error) => {
      const { deps } = host({ estimate: 0.02 });
      const { complete } = deps;
      const result = await runCouncil('Q?', SETTINGS, {
        ...deps,
        complete: (call) =>
          call.prompt.startsWith('You are the Chairman')
            ? Promise.reject(error)
            : complete(call),
      });
      return result.stages.at(-1)?.costUsd;
    };
    expect(await cost(new Error('timed out'))).toBe(0.02);
    expect(await cost(new CouncilCallError('HTTP 504', false))).toBe(0.02);
    expect(await cost(new CouncilCallError('HTTP 403', true))).toBe(0);
  });

  it('stops asking when the caller has left (Task 143)', async () => {
    const { deps, calls } = host({});
    const gone = new AbortController();
    gone.abort();
    await expect(
      runCouncil('Q?', SETTINGS, { ...deps, signal: gone.signal }),
    ).rejects.toThrow(/caller left/);
    expect(calls).toHaveLength(0);
  });

  it('refuses before spending when the proposals could pass the cap', async () => {
    const { deps, calls } = host({ estimate: 0.5 });
    await expect(runCouncil('Q?', SETTINGS, deps)).rejects.toThrow(
      CouncilError,
    );
    expect(calls).toHaveLength(0);
  });

  it('skips a stage that could pass the cap and answers with the best so far', async () => {
    // Proposals 3 x 0.2 = 0.6; the judge estimate would make it 0.8 > 0.7.
    const { deps, calls } = host({ estimate: 0.2, costUsd: 0.2 });
    const result = await runCouncil(
      'Q?',
      { ...SETTINGS, maxCostUsd: 0.7 },
      deps,
    );
    expect(result.stoppedBy).toBe('cap');
    expect(result.source).toBe('top-ranked');
    expect(result.answer).toBe('answer-1');
    expect(calls).toHaveLength(3);
    expect(result.costUsd).toBeLessThanOrEqual(0.7);
  });

  it('refuses before spending when only the chairman has no price', async () => {
    const second = host({});
    await expect(
      runCouncil(
        'Q?',
        { ...SETTINGS, chairman: 'claude-unpriced' },
        {
          ...second.deps,
          estimateUsd: (m) => (m === 'claude-unpriced' ? undefined : 0.01),
        },
      ),
    ).rejects.toThrow(/claude-unpriced has no price/);
    expect(second.calls).toHaveLength(0);
  });

  it('refuses an unpriced model', async () => {
    const { deps } = host({});
    await expect(
      runCouncil('Q?', SETTINGS, { ...deps, estimateUsd: () => undefined }),
    ).rejects.toThrow(/no price/);
  });

  it('fails clearly when every proposer fails', async () => {
    const { deps } = host({ failProposers: true });
    await expect(runCouncil('Q?', SETTINGS, deps)).rejects.toThrow(
      /every proposer failed/,
    );
  });

  it('answers directly when only one proposal survives', async () => {
    let n = 0;
    const { deps, calls } = host({});
    const result = await runCouncil('Q?', SETTINGS, {
      ...deps,
      complete: async (call) => {
        n++;
        if (n > 1) {
          throw new Error('down');
        }
        return deps.complete(call);
      },
    });
    expect(result.answer).toBe('answer-1');
    expect(result.source).toBe('top-ranked');
    expect(calls).toHaveLength(1);
  });
});
