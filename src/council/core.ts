/**
 * Council core (Task 74.1, owner Decision 5, 2026-12-12).
 *
 * Several answers to one hard question, ranked by judges, synthesized into
 * one. Ported from heffter/llm-council (itself from karpathy/llm-council):
 * the ranking prompt, the `FINAL RANKING:` parsing and mean-rank aggregation.
 * Changed from the original, following the plan (docs/plans/
 * 2026-12-overflow-codex-council-plan.md section 5):
 *
 * - Self-MoA by default: one strong model sampled N times, which beats mixing
 *   models of different quality. A proposer list with several models is
 *   still allowed.
 * - A judge ranks only answers from another model family, so never its
 *   own, and sees them anonymized and in its own shuffled order.
 * - A hard USD cap: before every stage the worst case is estimated and the
 *   stage is skipped when it could overspend.
 * - One revision round, only when two or more judges disagree (Kendall's W
 *   below a threshold): each proposer sees the critiques and revises.
 * - If the chairman fails, the top-ranked answer is returned.
 *
 * The core does no I/O: the caller supplies `complete` (one model call) and
 * `estimateUsd` (its worst-case cost), so every stage goes through the
 * gateway's own routing, data-region rules, pricing and usage recording.
 */

/** One model call. */
export interface CouncilCall {
  model: string;
  system?: string;
  prompt: string;
  maxTokens: number;
}

/** The result of one model call. */
export interface CouncilReply {
  text: string;
  /** USD, or undefined when the reply could not be priced. */
  costUsd?: number;
}

/** What the council needs from its host. */
export interface CouncilDeps {
  complete: (call: CouncilCall) => Promise<CouncilReply>;
  /**
   * Worst-case USD of a call with this many prompt characters and output
   * tokens, or undefined when the model has no price (the council then
   * refuses: it could not keep to its cap).
   */
  estimateUsd: (
    model: string,
    promptChars: number,
    maxTokens: number,
  ) => number | undefined;
  /** The model family, used to keep judges apart from proposers. */
  familyOf: (model: string) => string;
  /** Random number in [0, 1); injectable for deterministic tests. */
  random?: () => number;
  /** Aborted when the caller has left; no further call is made then. */
  signal?: AbortSignal;
}

/** Council settings for one run. */
export interface CouncilSettings {
  /** Proposer models, one entry per answer (Self-MoA: one model, N times). */
  proposers: string[];
  judges: string[];
  chairman: string;
  maxCostUsd: number;
  /** Answer rounds: 1 means no revision. */
  maxRounds: number;
  /** Kendall's W at or above which the judges agree. */
  agreementThreshold: number;
  maxTokens: number;
}

/** A candidate answer as reported. */
export interface CandidateResult {
  id: number;
  model: string;
  /** Mean position over the judges that ranked it (1 is best). */
  meanRank?: number;
  rankings: number;
}

/** One model call as recorded. */
export interface StageRecord {
  stage: 'propose' | 'judge' | 'revise' | 'chair';
  round: number;
  model: string;
  ok: boolean;
  costUsd?: number;
}

/** The outcome of a council run. */
export interface CouncilResult {
  answer: string;
  /** How the answer was produced. */
  source: 'chairman' | 'top-ranked';
  rounds: number;
  /** Kendall's W of the last judging round; 1 with a single judge. */
  agreement?: number;
  candidates: CandidateResult[];
  stages: StageRecord[];
  costUsd: number;
  /** Set when the cap stopped a stage from running. */
  stoppedBy?: 'cap';
}

/** The council cannot run at all: bad settings, no price, or over the cap. */
export class CouncilError extends Error {
  /**
   * @param spentUsd What the calls before it cost; 0 when none was made.
   */
  constructor(
    message: string,
    readonly spentUsd = 0,
  ) {
    super(message);
    this.name = 'CouncilError';
  }
}

/** One call of the council failed. */
export class CouncilCallError extends Error {
  /**
   * @param refused The provider or the gateway turned the call down, so it
   *   cost nothing. Any other failure may have been billed.
   */
  constructor(
    message: string,
    readonly refused: boolean,
  ) {
    super(message);
    this.name = 'CouncilCallError';
  }
}

const RANKING_HEADER = 'FINAL RANKING:';

/** `Response A`, `Response B`, ... for index 0, 1, ... */
export function label(index: number): string {
  return `Response ${String.fromCharCode(65 + index)}`;
}

/**
 * The labels of a judge's `FINAL RANKING:` section, best first, as
 * llm-council parses them: numbered `Response X` lines, else any `Response
 * X` after the header, else any in the text. Duplicates keep their first
 * place.
 */
export function parseRanking(text: string): string[] {
  const at = text.lastIndexOf(RANKING_HEADER);
  const section = at === -1 ? text : text.slice(at + RANKING_HEADER.length);
  const numbered = [...section.matchAll(/\d+\.\s*(Response [A-Z])\b/g)].map(
    (m) => m[1],
  );
  const found =
    numbered.length > 0
      ? numbered
      : [...section.matchAll(/Response [A-Z]\b/g)].map((m) => m[0]);
  return [...new Set(found)];
}

/** Fisher-Yates shuffle of a copy. */
export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Kendall's coefficient of concordance W for complete rankings of the same
 * items: 1 when every judge orders them identically, 0 when there is no
 * agreement. `rankings[j][i]` is judge j's rank (1-based) of item i.
 * Undefined with fewer than two judges or two items.
 */
export function kendallW(rankings: number[][]): number | undefined {
  const m = rankings.length;
  const n = rankings[0]?.length ?? 0;
  if (m < 2 || n < 2) {
    return undefined;
  }
  const sums = Array.from({ length: n }, (_, i) =>
    rankings.reduce((s, r) => s + r[i], 0),
  );
  const mean = (m * (n + 1)) / 2;
  const s = sums.reduce((acc, r) => acc + (r - mean) ** 2, 0);
  return (12 * s) / (m * m * (n ** 3 - n));
}

/** The ranking prompt, from llm-council stage 2. */
export function rankingPrompt(question: string, answers: string[]): string {
  const responses = answers.map((a, i) => `${label(i)}:\n${a}`).join('\n\n');
  return `You are evaluating different responses to the following question:

Question: ${question}

Here are the responses (anonymized):

${responses}

Your task:
1. First, evaluate each response individually. For each response, explain what it does well and what it does poorly.
2. Then, at the very end of your response, provide a final ranking.

IMPORTANT: Your final ranking MUST be formatted EXACTLY as follows:
- Start with the line "${RANKING_HEADER}" (all caps, with colon)
- Then list the responses from best to worst as a numbered list
- Each line should be: number, period, space, then ONLY the response label (e.g., "1. ${label(0)}")
- Do not add any other text or explanations in the ranking section

Example of the correct format for your ENTIRE response:

${label(0)} provides good detail on X but misses Y...
${label(1)} is accurate but lacks depth on Z...

${RANKING_HEADER}
1. ${label(1)}
2. ${label(0)}

Now provide your evaluation and ranking:`;
}

/** The revision prompt for one proposer, with the judges' critiques. */
export function revisionPrompt(
  question: string,
  ownAnswer: string,
  critiques: string[],
): string {
  return `You answered the question below. Independent reviewers compared several anonymized answers, yours among them, and disagreed about which is best. Their reviews follow.

Question: ${question}

Your answer:
${ownAnswer}

Reviews:
${critiques.map((c, i) => `--- Review ${i + 1} ---\n${c}`).join('\n\n')}

Write an improved answer to the question. Keep what the reviews found correct, fix what they found wrong or missing, and do not mention the reviews or this revision. Reply with the answer only.`;
}

/** The chairman prompt, from llm-council stage 3, with anonymized answers. */
export function chairmanPrompt(
  question: string,
  ranked: string[],
  reviews: string[],
): string {
  const answers = ranked.map((a, i) => `${label(i)}:\n${a}`).join('\n\n');
  const peer = reviews
    .map((r, i) => `--- Review ${i + 1} ---\n${r}`)
    .join('\n\n');
  return `You are the Chairman of an LLM Council. Several answers to a question were written, then reviewed and ranked by independent judges. The answers are listed best-ranked first.

Question: ${question}

STAGE 1 - Answers:
${answers}

STAGE 2 - Reviews and rankings:
${peer}

Your task as Chairman is to synthesize all of this into a single, comprehensive, accurate answer to the question. Consider:
- The individual answers and their insights
- The reviews and what they reveal about answer quality
- Any patterns of agreement or disagreement

Provide a clear, well-reasoned final answer. Do not mention the council, the answers or the reviews; reply with the answer only.`;
}

interface Candidate {
  id: number;
  model: string;
  text: string;
}

interface Judgement {
  judge: string;
  text: string;
  /** Candidate ids, best first. */
  order: number[];
}

function validate(s: CouncilSettings, deps: CouncilDeps): void {
  if (s.proposers.length === 0 || s.judges.length === 0) {
    throw new CouncilError(
      'the council needs at least one proposer and one judge',
    );
  }
  if (s.proposers.length > 26) {
    throw new CouncilError('at most 26 proposers (labels A to Z)');
  }
  for (const judge of s.judges) {
    const family = deps.familyOf(judge);
    if (s.proposers.every((m) => deps.familyOf(m) === family)) {
      throw new CouncilError(
        `judge ${judge} has no proposer of another family to rank; judges ` +
          'must come from a different family than the answers they rank',
      );
    }
  }
  if (!(s.maxCostUsd > 0)) {
    throw new CouncilError('maxCostUsd must be positive');
  }
}

/**
 * Run the council on one question. Throws {@link CouncilError} when it cannot
 * start (settings, unpriced model, or the first round alone could exceed the
 * cap) or when every proposer fails; otherwise always returns an answer.
 */
export async function runCouncil(
  question: string,
  settings: CouncilSettings,
  deps: CouncilDeps,
): Promise<CouncilResult> {
  validate(settings, deps);
  const random = deps.random ?? Math.random;
  const stages: StageRecord[] = [];
  let spent = 0;

  const estimate = (model: string, prompt: string): number => {
    const usd = deps.estimateUsd(model, prompt.length, settings.maxTokens);
    if (usd === undefined) {
      throw new CouncilError(
        `${model} has no price, so the council cannot keep to its cap`,
        spent,
      );
    }
    return usd;
  };
  /** Whether calls with these (model, prompt) pairs fit under the cap. */
  const fits = (calls: Array<[string, string]>): boolean =>
    spent + calls.reduce((s, [m, p]) => s + estimate(m, p), 0) <=
    settings.maxCostUsd;
  const call = async (
    stage: StageRecord['stage'],
    round: number,
    model: string,
    prompt: string,
  ): Promise<string | undefined> => {
    if (deps.signal?.aborted) {
      throw new CouncilError(
        'the caller left before the council was done',
        spent,
      );
    }
    try {
      const reply = await deps.complete({
        model,
        prompt,
        maxTokens: settings.maxTokens,
      });
      // An unpriced reply counts at its estimate, so the cap still holds.
      const cost = reply.costUsd ?? estimate(model, prompt);
      spent += cost;
      const ok = reply.text.trim() !== '';
      stages.push({ stage, round, model, ok, costUsd: cost });
      return ok ? reply.text : undefined;
    } catch (err) {
      // Task 143: a call that timed out or broke may have been billed. Only
      // one the provider refused cost nothing.
      const cost =
        err instanceof CouncilCallError && err.refused
          ? 0
          : estimate(model, prompt);
      spent += cost;
      stages.push({ stage, round, model, ok: false, costUsd: cost });
      return undefined;
    }
  };

  // Every model must be priced before anything is spent.
  for (const model of new Set([
    ...settings.proposers,
    ...settings.judges,
    settings.chairman,
  ])) {
    estimate(model, question);
  }

  // Round 1: proposals.
  const proposals: Array<[string, string]> = settings.proposers.map((m) => [
    m,
    question,
  ]);
  if (!fits(proposals)) {
    throw new CouncilError(
      `the proposals alone could cost more than the $${settings.maxCostUsd} cap`,
    );
  }
  const texts = await Promise.all(
    settings.proposers.map((m) => call('propose', 1, m, question)),
  );
  let candidates: Candidate[] = [];
  texts.forEach((text, id) => {
    if (text !== undefined) {
      candidates.push({ id, model: settings.proposers[id], text });
    }
  });
  if (candidates.length === 0) {
    throw new CouncilError('every proposer failed', spent);
  }

  let stoppedBy: 'cap' | undefined;
  let rounds = 1;
  let judgements: Judgement[] = [];
  let agreement: number | undefined;

  const judgeAll = async (round: number): Promise<Judgement[]> => {
    let plans = settings.judges.map((judge) => {
      // A judge ranks only answers of another family, so never its own.
      const family = deps.familyOf(judge);
      const others = candidates.filter(
        (c) => deps.familyOf(c.model) !== family,
      );
      const order = shuffled(others, random);
      return {
        judge,
        order,
        prompt: rankingPrompt(
          question,
          order.map((c) => c.text),
        ),
      };
    });
    // A judge that sees fewer than two answers has nothing to rank.
    plans = plans.filter((p) => p.order.length >= 2);
    if (!fits(plans.map((p) => [p.judge, p.prompt]))) {
      stoppedBy = 'cap';
      return [];
    }
    const results = await Promise.all(
      plans.map(async (p) => {
        const text = await call('judge', round, p.judge, p.prompt);
        if (text === undefined) {
          return undefined;
        }
        const byLabel = new Map(p.order.map((c, i) => [label(i), c.id]));
        const order = parseRanking(text)
          .map((l) => byLabel.get(l))
          .filter((id): id is number => id !== undefined);
        return { judge: p.judge, text, order };
      }),
    );
    return results.filter((j): j is Judgement => j !== undefined);
  };

  const agreementOf = (js: Judgement[]): number | undefined => {
    const ids = candidates.map((c) => c.id);
    const complete = js.filter((j) => ids.every((id) => j.order.includes(id)));
    if (complete.length === 1 && js.length === 1) {
      return 1;
    }
    return kendallW(
      complete.map((j) => ids.map((id) => j.order.indexOf(id) + 1)),
    );
  };

  if (candidates.length > 1) {
    judgements = await judgeAll(1);
    agreement = agreementOf(judgements);
    while (
      !stoppedBy &&
      rounds < settings.maxRounds &&
      judgements.length >= 2 &&
      agreement !== undefined &&
      agreement < settings.agreementThreshold
    ) {
      rounds++;
      const critiques = judgements.map((j) => j.text);
      const revisions = candidates.map(
        (c) =>
          [c.model, revisionPrompt(question, c.text, critiques)] as [
            string,
            string,
          ],
      );
      if (!fits(revisions)) {
        stoppedBy = 'cap';
        break;
      }
      const revised = await Promise.all(
        revisions.map(([m, p]) => call('revise', rounds, m, p)),
      );
      // A failed revision keeps the earlier answer.
      candidates = candidates.map((c, i) => ({
        ...c,
        text: revised[i] ?? c.text,
      }));
      const next = await judgeAll(rounds);
      if (next.length === 0) {
        break;
      }
      judgements = next;
      agreement = agreementOf(judgements);
    }
  }

  // Mean rank over the judges that ranked each candidate.
  const positions = new Map<number, number[]>();
  for (const j of judgements) {
    j.order.forEach((id, i) => {
      positions.set(id, [...(positions.get(id) ?? []), i + 1]);
    });
  }
  const results: CandidateResult[] = candidates.map((c) => {
    const p = positions.get(c.id) ?? [];
    return {
      id: c.id,
      model: c.model,
      ...(p.length > 0
        ? {
            meanRank:
              Math.round((p.reduce((a, b) => a + b, 0) / p.length) * 100) / 100,
          }
        : {}),
      rankings: p.length,
    };
  });
  // Unranked candidates go last, in proposal order.
  const rankedIds = [...results]
    .sort(
      (a, b) =>
        (a.meanRank ?? Number.POSITIVE_INFINITY) -
          (b.meanRank ?? Number.POSITIVE_INFINITY) || a.id - b.id,
    )
    .map((r) => r.id);
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const ranked = rankedIds.map((id) => byId.get(id)!.text);
  const top = ranked[0];

  const finish = (
    answer: string,
    source: CouncilResult['source'],
  ): CouncilResult => ({
    answer,
    source,
    rounds,
    ...(agreement !== undefined ? { agreement } : {}),
    candidates: rankedIds.map((id) => results.find((r) => r.id === id)!),
    stages,
    costUsd: Math.round(spent * 1e6) / 1e6,
    ...(stoppedBy ? { stoppedBy } : {}),
  });

  if (candidates.length === 1 || stoppedBy) {
    return finish(top, 'top-ranked');
  }
  const prompt = chairmanPrompt(
    question,
    ranked,
    judgements.map((j) => j.text),
  );
  if (!fits([[settings.chairman, prompt]])) {
    stoppedBy = 'cap';
    return finish(top, 'top-ranked');
  }
  const synthesis = await call('chair', rounds, settings.chairman, prompt);
  return synthesis === undefined
    ? finish(top, 'top-ranked')
    : finish(synthesis, 'chairman');
}
