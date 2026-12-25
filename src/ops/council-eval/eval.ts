/**
 * Council evaluation (Task 79, phase 1): is the council (Task 74) better
 * than one strong model on real hard questions, and at what cost?
 *
 * Hard questions are messages a person typed in Claude Code, from its
 * transcripts (`~/.claude/projects`, the default) or from the content log
 * (`history.jsonl`), without the context the client injects, classified
 * `complex` by the routing classifier (Task 68), at most a few per session. Each question goes, through the running gateway,
 * to every single-model baseline (`POST /v1/messages`, no tools) and to the
 * council (`POST /api/council`). A blind pairwise judge of another family
 * than every answering model compares the council's answer with each
 * baseline's.
 *
 * The council should be clearly better to earn its cost, so the verdict is
 * the other way round from the replay's: `better` only when the whole 95%
 * interval of the council's win rate is above 50%.
 *
 * Like the replay, this sends real session content to the providers and
 * costs money: a dry run that prices the worst case is the default, and a
 * real run needs an approved amount it stops before passing.
 */

import { failedCallUsd } from '../replay/failed-call.js';
import { createReadStream, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { familyOf } from '../../council/host.js';
import { shuffled } from '../../council/core.js';
import {
  classifyComplexity,
  messageText,
  normalizeMessages,
} from '../../routing/complexity.js';
import { answerOf, parseVerdict, seeded, wilson } from '../replay/replay.js';

/** A question as a source yields it, before the hard-question filter. */
export interface RawQuestion {
  id: string;
  sessionId?: string;
  /** The text the user typed, client-injected context removed. */
  text: string;
}

/** A hard question picked for the evaluation. */
export interface EvalQuestion extends RawQuestion {
  /** The classifier's score; 4 or more is `complex`. */
  score: number;
}

/** Shortest and longest question kept, in characters. */
export const MIN_QUESTION_CHARS = 80;
export const MAX_QUESTION_CHARS = 8000;

/** Questions kept from one session at most, so none dominates. */
export const DEFAULT_PER_SESSION = 3;

/**
 * Openings of prompts written for a model by a tool, not typed by a
 * developer. Task Master runs through Claude Code headless, so in the
 * content log its prompts ("You are an AI assistant helping to update a
 * subtask...") look like Claude Code turns; on 2026-12-17 they were most of
 * the `complex` candidates there. A heuristic, used only for the content
 * log: transcripts say who wrote a prompt.
 */
export const GENERATED_PROMPT_PATTERNS: readonly RegExp[] = [
  /^you are (?:an?|the) /i,
];

interface HistoryLine {
  id?: string;
  sessionId?: string;
  project?: string;
  success?: boolean;
  provider?: string;
  content?: { request?: { messages?: unknown; tools?: unknown } };
}

/**
 * The text the user typed last in a request: the last user message that has
 * text once client-injected context is removed. A tool-result turn has none,
 * so the instruction that started the tool loop is found instead.
 */
export function typedQuestion(request: unknown): string | undefined {
  const messages = (request as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(messages)) {
    return undefined;
  }
  const normalized = normalizeMessages(
    messages as Array<{ role?: string; content?: unknown }>,
  );
  for (let i = normalized.length - 1; i >= 0; i -= 1) {
    const m = normalized[i];
    if (m?.role === 'user' && m.text.trim()) {
      return m.text.trim();
    }
  }
  return undefined;
}

/**
 * Questions from the content log: the typed question of each successful
 * Claude Code turn (a request that offers tools), without prompts that open
 * like a generated one ({@link GENERATED_PROMPT_PATTERNS}).
 */
export async function* historyQuestions(
  historyFile: string,
  mayReplay: (project: string | undefined) => boolean = () => true,
): AsyncGenerator<RawQuestion> {
  const lines = createInterface({
    input: createReadStream(historyFile),
    crlfDelay: Infinity,
  });
  let n = 0;
  for await (const line of lines) {
    n += 1;
    if (!line.includes('"content"')) {
      continue;
    }
    let h: HistoryLine;
    try {
      h = JSON.parse(line) as HistoryLine;
    } catch {
      continue;
    }
    const request = h.content?.request;
    if (!mayReplay(h.project)) {
      continue;
    }
    if (
      h.success !== true ||
      h.provider !== 'anthropic' ||
      !Array.isArray(request?.tools) ||
      request.tools.length === 0
    ) {
      continue;
    }
    const text = typedQuestion(request);
    if (!text || GENERATED_PROMPT_PATTERNS.some((p) => p.test(text))) {
      continue;
    }
    yield {
      id: h.id ?? `line-${n}`,
      ...(h.sessionId ? { sessionId: h.sessionId } : {}),
      text,
    };
  }
}

interface TranscriptLine {
  type?: string;
  uuid?: string;
  sessionId?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  isVisibleInTranscriptOnly?: boolean;
  turnOrigin?: string;
  message?: { role?: string; content?: unknown };
}

function* jsonlFiles(dir: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      yield* jsonlFiles(p);
    } else if (e.isFile() && e.name.endsWith('.jsonl')) {
      yield p;
    }
  }
}

/**
 * Questions from Claude Code transcripts (`~/.claude/projects/**\/*.jsonl`):
 * user messages Claude Code marks as typed by a person
 * (`turnOrigin: "human"`), not subagent briefs (sidechains), not meta
 * lines, not context-compaction summaries (also marked human, but with
 * `isCompactSummary`), and not headless SDK prompts such as Task Master's,
 * which carry another turn origin. Observed on 2026-12-17 in Claude Code's transcript
 * format; lines without the field are skipped.
 */
export async function* transcriptQuestions(
  dir: string,
): AsyncGenerator<RawQuestion> {
  for (const file of jsonlFiles(dir)) {
    const lines = createInterface({
      input: createReadStream(file),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      if (!line.includes('"turnOrigin":"human"')) {
        continue;
      }
      let t: TranscriptLine;
      try {
        t = JSON.parse(line) as TranscriptLine;
      } catch {
        continue;
      }
      if (
        t.type !== 'user' ||
        t.turnOrigin !== 'human' ||
        t.isSidechain === true ||
        t.isMeta === true ||
        t.isCompactSummary === true ||
        t.isVisibleInTranscriptOnly === true
      ) {
        continue;
      }
      const text = messageText(t.message?.content).trim();
      if (!text) {
        continue;
      }
      yield {
        id: t.uuid ?? `${file}:${text.length}`,
        ...(t.sessionId ? { sessionId: t.sessionId } : {}),
        text,
      };
    }
  }
}

/**
 * Pick up to `limit` hard questions from a source: between
 * {@link MIN_QUESTION_CHARS} and {@link MAX_QUESTION_CHARS} long, not
 * starting with a client tag such as `<command-name>`, distinct, and scored
 * `complex` on their own text (not on the session's size, which makes every
 * long session complex). At most `perSession` from one session, at random.
 * Seeded, so a run can be repeated on the same questions.
 */
export async function selectHardQuestions(
  source: AsyncIterable<RawQuestion>,
  options: { limit: number; seed: number; perSession?: number },
): Promise<EvalQuestion[]> {
  const bySession = new Map<string, EvalQuestion[]>();
  const seen = new Set<string>();
  for await (const raw of source) {
    const text = raw.text.trim();
    if (
      text.length < MIN_QUESTION_CHARS ||
      text.length > MAX_QUESTION_CHARS ||
      text.startsWith('<') ||
      seen.has(text)
    ) {
      continue;
    }
    seen.add(text);
    const { complexity, score } = classifyComplexity([{ role: 'user', text }]);
    if (complexity !== 'complex') {
      continue;
    }
    const key = raw.sessionId ?? raw.id;
    bySession.set(key, [
      ...(bySession.get(key) ?? []),
      { ...raw, text, score },
    ]);
  }
  const random = seeded(options.seed);
  const perSession = options.perSession ?? DEFAULT_PER_SESSION;
  const pool = [...bySession.keys()]
    .sort()
    .flatMap((key) =>
      shuffled(bySession.get(key)!, random).slice(0, perSession),
    );
  return shuffled(pool, random).slice(0, options.limit);
}

const JUDGE_LIMIT = 8000;

function clip(text: string): string {
  return text.length > JUDGE_LIMIT
    ? `${text.slice(0, JUDGE_LIMIT)}\n[... cut ...]`
    : text;
}

/** The judge prompt for two standalone answers to one question. */
export function councilJudgePrompt(
  question: string,
  first: string,
  second: string,
): string {
  return `You are judging two answers to the same question from a software developer. Judge which answer is more correct, more useful and better reasoned for this developer. Do not prefer an answer for being longer.

The question:
${clip(question)}

Answer 1:
${clip(first)}

Answer 2:
${clip(second)}

Explain your reasoning briefly, then end with exactly one line:
WINNER: 1, WINNER: 2, or WINNER: TIE`;
}

/** The council's outcome on one question against one baseline. */
export interface PairResult {
  baseline: string;
  verdict?: 'win' | 'loss' | 'tie';
  judgeError?: string;
  /** Council cost over the baseline's, when both are priced. */
  costMultiplier?: number;
  /** Council latency over the baseline's. */
  latencyMultiplier?: number;
}

/** One question's results. */
export interface QuestionResult {
  question: string;
  score: number;
  council: {
    ok: boolean;
    status?: number;
    costUsd?: number;
    latencyMs?: number;
    rounds?: number;
    agreement?: number;
    stoppedBy?: string;
  };
  baselines: Array<{
    model: string;
    ok: boolean;
    status?: number;
    costUsd?: number;
    latencyMs?: number;
  }>;
  pairs: PairResult[];
  judgeCostUsd: number;
}

/** The council against one baseline over the run. */
export interface BaselineSummary {
  baseline: string;
  judged: number;
  wins: number;
  losses: number;
  ties: number;
  /** (wins + ties / 2) / judged, for the council. */
  winRate?: number;
  winRateCi?: { low: number; high: number };
  /** better: whole interval above 50%; worse: below; else inconclusive. */
  verdict?: 'better' | 'worse' | 'inconclusive';
  costMultiplier?: { mean: number; p95: number };
  latencyMultiplier?: { mean: number; p95: number };
}

/** The run's summary. */
export interface CouncilEvalReport {
  questions: number;
  councilOk: number;
  baselines: BaselineSummary[];
  /** Questions per agreement band of the last judging round. */
  agreement: Record<string, number>;
  spentUsd: number;
  stopped: boolean;
  /** Proceed with phase 2 only on a measured gain. */
  recommendation: 'proceed' | 'do-not-proceed' | 'inconclusive';
  /** Why a council that won is still not recommended. */
  recommendationReason?: string;
}

/** What the run needs from its host. */
export interface CouncilEvalDeps {
  /** POST an Anthropic Messages body through the gateway. */
  send: (body: Record<string, unknown>) => Promise<{
    status: number;
    body: string;
    latencyMs: number;
  }>;
  /** POST a council question to the gateway. */
  council: (body: Record<string, unknown>) => Promise<{
    status: number;
    body: string;
    latencyMs: number;
  }>;
  price: (
    model: string,
    usage: Record<string, number | undefined>,
  ) => number | undefined;
  estimate: (
    model: string,
    inputTokens: number,
    outputTokens: number,
  ) => number | undefined;
  random?: () => number;
  progress?: (line: string) => void;
}

/** Settings of one run. */
export interface CouncilEvalSettings {
  baselines: string[];
  judge: string;
  /** Output tokens per baseline answer. */
  maxTokens: number;
  judgeMaxTokens: number;
  /** The council's cap per question (`council.maxCostUsd` or lower). */
  councilCapUsd: number;
  /** The models the council uses, to keep the judge's family apart. */
  councilModels: string[];
  approvedUsd?: number;
}

/**
 * Tokens of a text for the worst case, at 3 characters a token: English
 * prose runs near 4, code and other languages lower, so 3 errs high.
 */
function tokensOf(text: string): number {
  return Math.ceil(text.length / 3);
}

const JUDGE_OVERHEAD_TOKENS = 300;

/** Tokens of a text clipped to JUDGE_LIMIT characters, at most. */
const CLIPPED_TOKENS = Math.ceil(JUDGE_LIMIT / 3);

function judgeInputTokens(question: string): number {
  // The question and two answers, each clipped to JUDGE_LIMIT characters.
  // The council's answer is not bounded by --max-tokens, so both answers
  // are counted at the clip.
  return (
    Math.min(tokensOf(question), CLIPPED_TOKENS) +
    2 * CLIPPED_TOKENS +
    JUDGE_OVERHEAD_TOKENS
  );
}

/** The worst case of a run, and the judge rule. */
export function estimateCouncilEval(
  questions: EvalQuestion[],
  settings: CouncilEvalSettings,
  deps: Pick<CouncilEvalDeps, 'estimate'>,
): { calls: number; worstCaseUsd: number; unpriced: string[] } {
  const judgeFamily = familyOf(settings.judge);
  for (const m of [...settings.baselines, ...settings.councilModels]) {
    if (familyOf(m) === judgeFamily) {
      throw new Error(
        `the judge ${settings.judge} must be of another family than ${m}, ` +
          'which answers',
      );
    }
  }
  const unpriced = new Set<string>();
  let worst = 0;
  let calls = 0;
  for (const q of questions) {
    worst += settings.councilCapUsd;
    calls += 1;
    for (const b of settings.baselines) {
      const answer = deps.estimate(b, tokensOf(q.text), settings.maxTokens);
      const judge = deps.estimate(
        settings.judge,
        judgeInputTokens(q.text),
        settings.judgeMaxTokens,
      );
      if (answer === undefined) unpriced.add(b);
      if (judge === undefined) unpriced.add(settings.judge);
      worst += (answer ?? 0) + (judge ?? 0);
      calls += 2;
    }
  }
  return {
    calls,
    // Rounded up, so the per-question check never undershoots.
    worstCaseUsd: Math.ceil(worst * 1e4) / 1e4,
    unpriced: [...unpriced],
  };
}

function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.ceil(p * s.length) - 1);
  return s[Math.max(0, i)]!;
}

function spread(values: number[]): { mean: number; p95: number } | undefined {
  if (values.length === 0) {
    return undefined;
  }
  return {
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    p95: percentile(values, 0.95),
  };
}

/** The agreement band of a Kendall's W. */
export function agreementBand(w: number | undefined): string {
  if (w === undefined) return 'none';
  if (w < 0.2) return '0-0.2';
  if (w < 0.4) return '0.2-0.4';
  if (w < 0.6) return '0.4-0.6';
  if (w < 0.8) return '0.6-0.8';
  return '0.8-1';
}

/** Judged answers needed against each baseline before "proceed". */
export const MIN_JUDGED = 20;

/** Share of the questions the council must have answered for "proceed". */
export const MIN_ANSWERED_SHARE = 0.8;

/** Summarize the run. */
export function summarizeCouncilEval(
  results: QuestionResult[],
  settings: Pick<CouncilEvalSettings, 'baselines'>,
  spentUsd: number,
  stopped: boolean,
): CouncilEvalReport {
  const baselines = settings.baselines.map((baseline): BaselineSummary => {
    const pairs = results.flatMap((r) =>
      r.pairs.filter((p) => p.baseline === baseline),
    );
    const judged = pairs.filter((p) => p.verdict !== undefined);
    const wins = judged.filter((p) => p.verdict === 'win').length;
    const losses = judged.filter((p) => p.verdict === 'loss').length;
    const ties = judged.filter((p) => p.verdict === 'tie').length;
    const ci = judged.length
      ? wilson(wins + ties / 2, judged.length)
      : undefined;
    const cost = spread(
      pairs
        .map((p) => p.costMultiplier)
        .filter((v): v is number => v !== undefined),
    );
    const latency = spread(
      pairs
        .map((p) => p.latencyMultiplier)
        .filter((v): v is number => v !== undefined),
    );
    return {
      baseline,
      judged: judged.length,
      wins,
      losses,
      ties,
      ...(judged.length ? { winRate: (wins + ties / 2) / judged.length } : {}),
      ...(ci
        ? {
            winRateCi: ci,
            verdict:
              ci.low > 0.5
                ? 'better'
                : ci.high < 0.5
                  ? 'worse'
                  : 'inconclusive',
          }
        : {}),
      ...(cost ? { costMultiplier: cost } : {}),
      ...(latency ? { latencyMultiplier: latency } : {}),
    };
  });
  const agreement: Record<string, number> = {};
  for (const r of results.filter((x) => x.council.ok)) {
    const band = agreementBand(r.council.agreement);
    agreement[band] = (agreement[band] ?? 0) + 1;
  }
  const verdicts = baselines.map((b) => b.verdict);
  const answered = results.filter((r) => r.council.ok).length;
  const fewest = Math.min(...baselines.map((b) => b.judged));
  // A few lucky answers, or a council that mostly fails, are no reason to
  // turn it on (Task 146).
  const tooLittle =
    fewest < MIN_JUDGED
      ? `only ${fewest} judged answers, at least ${MIN_JUDGED} are needed`
      : answered < MIN_ANSWERED_SHARE * results.length
        ? `the council answered only ${answered} of ${results.length} questions`
        : undefined;
  const better = verdicts.length > 0 && verdicts.every((v) => v === 'better');
  const recommendation = better
    ? tooLittle
      ? 'inconclusive'
      : 'proceed'
    : verdicts.some((v) => v === 'worse')
      ? 'do-not-proceed'
      : 'inconclusive';
  return {
    questions: results.length,
    councilOk: results.filter((r) => r.council.ok).length,
    baselines,
    agreement,
    spentUsd: Math.round(spentUsd * 1e6) / 1e6,
    stopped,
    recommendation,
    ...(better && tooLittle ? { recommendationReason: tooLittle } : {}),
  };
}

/** What a council run without an answer cost, as far as it says. */
function failedCouncilCost(
  reply: { status: number; body: string },
  capUsd: number,
): number {
  try {
    const { costUsd } = JSON.parse(reply.body) as { costUsd?: unknown };
    if (typeof costUsd === 'number' && Number.isFinite(costUsd)) {
      return costUsd;
    }
  } catch {
    // No JSON: judged by the status.
  }
  return failedCallUsd(reply.status, capUsd);
}

/**
 * Run the evaluation. Stops before a question could pass the approved
 * amount: the council at its cap, every baseline and every judge call at
 * their full output allowance.
 */
export async function runCouncilEval(
  questions: EvalQuestion[],
  settings: CouncilEvalSettings,
  deps: CouncilEvalDeps,
): Promise<{ results: QuestionResult[]; report: CouncilEvalReport }> {
  const approved = settings.approvedUsd;
  if (approved === undefined || !(approved > 0)) {
    throw new Error(
      'a real evaluation needs an approved amount (--approve-usd)',
    );
  }
  const random = deps.random ?? Math.random;
  let spent = 0;
  let stopped = false;
  const results: QuestionResult[] = [];
  for (const q of questions) {
    const worst = estimateCouncilEval([q], settings, deps).worstCaseUsd;
    if (spent + worst > approved) {
      stopped = true;
      break;
    }
    // The council first, so its cap is spent before the baselines.
    const c = await deps.council({
      question: q.text,
      maxCostUsd: settings.councilCapUsd,
    });
    const council: QuestionResult['council'] = {
      ok: c.status === 200,
      status: c.status,
      latencyMs: c.latencyMs,
    };
    let councilAnswer = '';
    if (c.status === 200) {
      try {
        const r = JSON.parse(c.body) as {
          answer?: string;
          costUsd?: number;
          rounds?: number;
          agreement?: number;
          stoppedBy?: string;
        };
        councilAnswer = r.answer ?? '';
        if (r.costUsd !== undefined) council.costUsd = r.costUsd;
        if (r.rounds !== undefined) council.rounds = r.rounds;
        if (r.agreement !== undefined) council.agreement = r.agreement;
        if (r.stoppedBy !== undefined) council.stoppedBy = r.stoppedBy;
      } catch {
        council.ok = false;
      }
    }
    // A run that does not say what it cost is booked at its cap (Task 146):
    // one that broke after its calls were paid used to count as free. Only a
    // request that was turned down ran no model.
    if (c.status !== 200) {
      council.costUsd = failedCouncilCost(c, settings.councilCapUsd);
    }
    spent += council.costUsd ?? settings.councilCapUsd;
    const result: QuestionResult = {
      question: q.id,
      score: q.score,
      council,
      baselines: [],
      pairs: [],
      judgeCostUsd: 0,
    };
    // Without a council answer nothing can be judged: do not pay baselines.
    for (const model of council.ok ? settings.baselines : []) {
      const res = await deps.send({
        model,
        max_tokens: settings.maxTokens,
        messages: [{ role: 'user', content: q.text }],
      });
      const entry: QuestionResult['baselines'][number] = {
        model,
        ok: res.status === 200,
        status: res.status,
        latencyMs: res.latencyMs,
      };
      let answer = '';
      if (res.status === 200) {
        try {
          const parsed = JSON.parse(res.body) as {
            usage?: Record<string, number | undefined>;
          };
          answer = answerOf(parsed)?.text ?? '';
          const cost = deps.price(model, parsed.usage ?? {});
          if (cost !== undefined) entry.costUsd = cost;
        } catch {
          entry.ok = false;
        }
      }
      spent +=
        entry.costUsd ??
        deps.estimate(model, tokensOf(q.text), settings.maxTokens) ??
        0;
      result.baselines.push(entry);
      if (!entry.ok || !council.ok) {
        continue;
      }
      const pair: PairResult = {
        baseline: model,
        ...(council.costUsd !== undefined &&
        entry.costUsd !== undefined &&
        entry.costUsd > 0
          ? { costMultiplier: council.costUsd / entry.costUsd }
          : {}),
        ...(council.latencyMs !== undefined &&
        entry.latencyMs !== undefined &&
        entry.latencyMs > 0
          ? { latencyMultiplier: council.latencyMs / entry.latencyMs }
          : {}),
      };
      // Blind: the council's answer is Answer 1 or 2 at random.
      const councilFirst = random() < 0.5;
      const judged = await deps.send({
        model: settings.judge,
        max_tokens: settings.judgeMaxTokens,
        messages: [
          {
            role: 'user',
            content: councilJudgePrompt(
              q.text,
              councilFirst ? councilAnswer : answer,
              councilFirst ? answer : councilAnswer,
            ),
          },
        ],
      });
      if (judged.status === 200) {
        try {
          const j = JSON.parse(judged.body) as {
            usage?: Record<string, number | undefined>;
            stop_reason?: string;
          };
          const cost = deps.price(settings.judge, j.usage ?? {});
          const booked =
            cost ??
            deps.estimate(
              settings.judge,
              judgeInputTokens(q.text),
              settings.judgeMaxTokens,
            ) ??
            0;
          spent += booked;
          result.judgeCostUsd += booked;
          const v = parseVerdict(answerOf(j)?.text ?? '');
          if (v) {
            pair.verdict =
              v === 'tie'
                ? 'tie'
                : (v === '1') === councilFirst
                  ? 'win'
                  : 'loss';
          } else {
            pair.judgeError = `no verdict (stop: ${j.stop_reason ?? 'unknown'})`;
          }
        } catch {
          // Answered but unreadable: the call was likely billed.
          const booked =
            deps.estimate(
              settings.judge,
              judgeInputTokens(q.text),
              settings.judgeMaxTokens,
            ) ?? 0;
          spent += booked;
          result.judgeCostUsd += booked;
          pair.judgeError = 'unreadable judge reply';
        }
      } else {
        const booked = failedCallUsd(
          judged.status,
          deps.estimate(
            settings.judge,
            judgeInputTokens(q.text),
            settings.judgeMaxTokens,
          ),
        );
        spent += booked;
        result.judgeCostUsd += booked;
        pair.judgeError = `judge HTTP ${judged.status}`;
      }
      result.pairs.push(pair);
    }
    results.push(result);
    deps.progress?.(
      `${q.id}: council ${council.ok ? 'ok' : `HTTP ${council.status ?? '?'}`}, ` +
        result.pairs
          .map((p) => `${p.baseline} ${p.verdict ?? p.judgeError ?? '-'}`)
          .join(', '),
    );
  }
  return {
    results,
    report: summarizeCouncilEval(results, settings, spent, stopped),
  };
}

/** Report lines for the terminal. */
export function councilEvalLines(report: CouncilEvalReport): string[] {
  const pct = (v: number | undefined) =>
    v === undefined ? '-' : `${Math.round(v * 100)}%`;
  const x = (v: { mean: number; p95: number } | undefined) =>
    v ? `${v.mean.toFixed(1)}x (p95 ${v.p95.toFixed(1)}x)` : '-';
  return [
    `${report.questions} questions, council answered ${report.councilOk}`,
    ...report.baselines.map(
      (b) =>
        `council vs ${b.baseline}: ${b.wins}W/${b.losses}L/${b.ties}T, ` +
        `win rate ${pct(b.winRate)}` +
        (b.winRateCi
          ? ` (95% CI ${pct(b.winRateCi.low)}-${pct(b.winRateCi.high)}: ${b.verdict ?? '-'})`
          : '') +
        `, cost ${x(b.costMultiplier)}, latency ${x(b.latencyMultiplier)}`,
    ),
    `agreement (Kendall's W): ${
      Object.entries(report.agreement)
        .map(([band, n]) => `${band}: ${n}`)
        .join(', ') || '-'
    }`,
    `recommendation: ${report.recommendation}` +
      (report.recommendationReason ? ` (${report.recommendationReason})` : ''),
  ];
}
