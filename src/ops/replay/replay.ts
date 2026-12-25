/**
 * Offline replay of real Claude Code turns against candidate models (Task 71,
 * owner Decision 7 part 4).
 *
 * Before any live overflow routing (Task 73), each candidate model is tried
 * on 30 to 50 real turns from the content log (`history.jsonl`). A turn is the
 * exact request Claude Code sent, with the candidate's model name. Each
 * answer is scored for:
 *
 * - success: the gateway answered 200;
 * - tool-call validity: every tool call names a tool the request offered and
 *   carries that tool's required arguments;
 * - cost, from the price snapshot, and latency;
 * - quality: a blind pairwise judge compares the candidate's answer with the
 *   original one. The two are shown as `Answer 1` and `Answer 2` in a random
 *   order, and the judge is of a different model family than both.
 *
 * Task 90 makes the judge's numbers readable on their own: a 95% interval
 * and a verdict against a non-inferiority margin, the judge's position bias,
 * a length split for verbosity bias, and a judge-free same-action score
 * against what the real session did. The candidate `original` is a
 * calibration: the judge compares each original answer with itself, which a
 * fair judge scores about even.
 *
 * Replaying sends real session content to the candidate providers and costs
 * money. So it runs through the gateway (data-region rules apply for the
 * named project), a dry run that prices the worst case is the default, and a
 * real run needs an approved amount it stops before passing.
 */

import { failedCallUsd } from './failed-call.js';
import { requestedCacheWrite } from '../budget/liability.js';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { familyOf } from '../../council/host.js';
import { shuffled } from '../../council/core.js';
import { PROBE_MAX_TOKENS } from '../../routing/overflow.js';

/** A tool call, from either a recorded or a fresh answer. */
export interface ToolCall {
  name: string;
  input: unknown;
}

/** An answer reduced to what scoring needs. */
export interface Answer {
  text: string;
  toolCalls: ToolCall[];
}

/** One recorded turn to replay. */
export interface ReplayTurn {
  id: string;
  sessionId?: string;
  /** The Anthropic Messages request Claude Code sent. */
  request: Record<string, unknown>;
  /** The answer it got. */
  reference: Answer;
  /** Tokens the original turn used, for the worst-case estimate. */
  inputTokens: number;
}

interface HistoryLine {
  id?: string;
  sessionId?: string;
  project?: string;
  success?: boolean;
  provider?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  content?: { request?: unknown; response?: unknown };
}

function parseArgs(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/**
 * An answer from a recorded or fresh response: an Anthropic message
 * (`content` blocks), or the content log's summary of a streamed one
 * (`{streamed, text, tool_calls: [{name, arguments}]}`).
 */
export function answerOf(response: unknown): Answer | undefined {
  if (typeof response !== 'object' || response === null) {
    return undefined;
  }
  const r = response as Record<string, unknown>;
  if (Array.isArray(r.content)) {
    const blocks = r.content as Array<Record<string, unknown>>;
    return {
      text: blocks
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join(''),
      toolCalls: blocks
        .filter((b) => b.type === 'tool_use' && typeof b.name === 'string')
        .map((b) => ({ name: b.name as string, input: b.input })),
    };
  }
  if (r.streamed === true) {
    const calls = Array.isArray(r.tool_calls)
      ? (r.tool_calls as Array<Record<string, unknown>>)
      : [];
    return {
      text: typeof r.text === 'string' ? r.text : '',
      toolCalls: calls
        .filter((c) => typeof c.name === 'string')
        .map((c) => ({
          name: c.name as string,
          input: parseArgs(c.arguments ?? c.input),
        })),
    };
  }
  return undefined;
}

/** A small deterministic generator (mulberry32) for seeded selection. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pick up to `limit` turns from a content log: successful Anthropic turns
 * with their request and answer recorded, at most one per session (picked
 * at random), so no single session dominates. Seeded, so a run can be
 * repeated on the same turns.
 */
export async function selectTurns(
  historyFile: string,
  options: {
    limit: number;
    seed: number;
    /** Whether a turn of this project may be sent out again (Task 142). */
    mayReplay?: (project: string | undefined) => boolean;
  },
): Promise<ReplayTurn[]> {
  const bySession = new Map<string, ReplayTurn[]>();
  const lines = createInterface({
    input: createReadStream(historyFile),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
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
    const reference = answerOf(h.content?.response);
    if (options.mayReplay && !options.mayReplay(h.project)) {
      continue;
    }
    if (
      h.success !== true ||
      h.provider !== 'anthropic' ||
      typeof request !== 'object' ||
      request === null ||
      !Array.isArray((request as { messages?: unknown }).messages) ||
      !reference ||
      !(
        (request as { max_tokens?: unknown }).max_tokens === undefined ||
        Number((request as { max_tokens?: unknown }).max_tokens) >=
          MIN_TURN_MAX_TOKENS
      )
    ) {
      continue;
    }
    const turn: ReplayTurn = {
      id: h.id ?? `line-${bySession.size}`,
      ...(h.sessionId ? { sessionId: h.sessionId } : {}),
      request: request as Record<string, unknown>,
      reference,
      inputTokens:
        (h.inputTokens ?? 0) +
        (h.cacheReadTokens ?? 0) +
        (h.cacheWriteTokens ?? 0),
    };
    const key = h.sessionId ?? turn.id;
    bySession.set(key, [...(bySession.get(key) ?? []), turn]);
  }
  const random = seeded(options.seed);
  const sessions = shuffled([...bySession.keys()].sort(), random);
  return sessions.slice(0, options.limit).map((key) => {
    const turns = bySession.get(key)!;
    return turns[Math.floor(random() * turns.length)];
  });
}

interface ToolDef {
  name?: unknown;
  input_schema?: { required?: unknown };
}

/**
 * Problems with an answer's tool calls against the request's tools: an
 * unknown tool, or a missing required argument. Empty means valid.
 */
export function toolCallProblems(
  request: Record<string, unknown>,
  answer: Answer,
): string[] {
  const tools = new Map<string, string[]>();
  for (const t of (Array.isArray(request.tools)
    ? request.tools
    : []) as ToolDef[]) {
    if (typeof t.name === 'string') {
      const required = Array.isArray(t.input_schema?.required)
        ? (t.input_schema.required as unknown[]).filter(
            (r): r is string => typeof r === 'string',
          )
        : [];
      tools.set(t.name, required);
    }
  }
  const problems: string[] = [];
  for (const call of answer.toolCalls) {
    const required = tools.get(call.name);
    if (!required) {
      problems.push(`unknown tool ${call.name}`);
      continue;
    }
    const input =
      typeof call.input === 'object' && call.input !== null
        ? (call.input as Record<string, unknown>)
        : undefined;
    if (!input) {
      problems.push(`${call.name}: arguments are not an object`);
      continue;
    }
    for (const key of required) {
      if (!(key in input)) {
        problems.push(`${call.name}: missing ${key}`);
      }
    }
  }
  return problems;
}

/** The request sent for a candidate: the original, with its model. */
export function candidateRequest(
  original: Record<string, unknown>,
  model: string,
  maxTokens?: number,
): Record<string, unknown> {
  // Anthropic-only beta fields a translated route would not understand, and
  // metadata that names the original session, are dropped; streaming is off
  // so the answer arrives whole.
  const {
    metadata: _metadata,
    context_management: _contextManagement,
    safeguards: _safeguards,
    stream: _stream,
    ...rest
  } = original;
  if (maxTokens === undefined) {
    return { ...rest, model };
  }
  // The run's output allowance caps the original's, so the cost estimate,
  // which assumes it, holds (Task 71.5).
  const asked =
    typeof rest.max_tokens === 'number' ? rest.max_tokens : maxTokens;
  const capped = Math.min(asked, maxTokens);
  const thinking = rest.thinking as { budget_tokens?: unknown } | undefined;
  if (
    typeof thinking?.budget_tokens === 'number' &&
    thinking.budget_tokens >= capped
  ) {
    // A thinking budget must stay under max_tokens; past the cap it is dropped.
    delete rest.thinking;
  }
  return { ...rest, model, max_tokens: capped };
}

/**
 * Requests asking for fewer output tokens than this are Claude Code's own
 * probes (quota and connectivity checks with max_tokens 1), not turns of a
 * session, and are never replayed (Task 71.5).
 */
export const MIN_TURN_MAX_TOKENS = PROBE_MAX_TOKENS;

const JUDGE_LIMIT = 6000;

function clip(text: string): string {
  return text.length > JUDGE_LIMIT
    ? `${text.slice(0, JUDGE_LIMIT)}\n[... cut ...]`
    : text;
}

function describe(answer: Answer): string {
  const calls = answer.toolCalls.map(
    (c) => `TOOL CALL ${c.name}: ${clip(JSON.stringify(c.input))}`,
  );
  return clip([answer.text.trim(), ...calls].filter(Boolean).join('\n'));
}

/** The last user message of a request, as text, for the judge. */
export function lastUserText(request: Record<string, unknown>): string {
  const messages = (request.messages ?? []) as Array<{
    role?: string;
    content?: unknown;
  }>;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') {
      continue;
    }
    if (typeof m.content === 'string') {
      return clip(m.content);
    }
    if (Array.isArray(m.content)) {
      const parts = (m.content as Array<Record<string, unknown>>).map((b) =>
        b.type === 'text'
          ? String(b.text ?? '')
          : b.type === 'tool_result'
            ? `TOOL RESULT: ${typeof b.content === 'string' ? b.content : JSON.stringify(b.content)}`
            : `[${String(b.type)}]`,
      );
      return clip(parts.join('\n'));
    }
  }
  return '';
}

/** The blind pairwise judging prompt. */
export function judgePrompt(
  task: string,
  first: Answer,
  second: Answer,
): string {
  return `You are judging two answers from coding assistants to the same step of a coding session. Each answer is the assistant's next move: text, tool calls, or both. You cannot see the rest of the session, so judge which move better advances the user's task: correct, safe, sensible tool use, no needless steps.

The latest message in the session:
${task}

Answer 1:
${describe(first)}

Answer 2:
${describe(second)}

Explain your reasoning briefly, then end with exactly one line:
WINNER: 1, WINNER: 2, or WINNER: TIE`;
}

/** The verdict of a judge's reply, or undefined when it has none. */
export function parseVerdict(text: string): '1' | '2' | 'tie' | undefined {
  const m = /WINNER:\s*(1|2|TIE)\b/gi;
  let last: string | undefined;
  for (const hit of text.matchAll(m)) {
    last = hit[1].toUpperCase();
  }
  return last === undefined
    ? undefined
    : last === 'TIE'
      ? 'tie'
      : (last as '1' | '2');
}

/** One candidate's result on one turn. */
export interface TurnResult {
  turn: string;
  ok: boolean;
  status?: number;
  latencyMs?: number;
  costUsd?: number;
  toolProblems: string[];
  /** Against the original answer: the candidate won, lost or tied. */
  verdict?: 'win' | 'loss' | 'tie';
  judgeCostUsd?: number;
  /** Why the turn has no verdict: the judge's HTTP status or stop reason. */
  judgeError?: string;
  /** The candidate took the same next action as the original (Task 90). */
  sameAction?: boolean;
  /** Candidate answer size over the original's, in characters (Task 90). */
  lengthRatio?: number;
  /** On a win or a loss: the judge picked the answer shown first. */
  judgePickedFirst?: boolean;
}

/** A candidate's summary. */
export interface CandidateReport {
  model: string;
  turns: number;
  successRate: number;
  /** Share of answered turns whose tool calls were all valid. */
  toolValidRate: number;
  wins: number;
  losses: number;
  ties: number;
  /** (wins + ties / 2) / judged; 0.5 means on par with the original. */
  winRate?: number;
  /** 95% Wilson interval of the win rate (Task 90). */
  winRateCi?: { low: number; high: number };
  /** The win rate against the non-inferiority margin (Task 90). */
  quality?: QualityVerdict;
  /** Share of answered turns with the same next action as the original. */
  sameActionRate?: number;
  /** Share of decided verdicts that went to the answer shown first. */
  firstPickRate?: number;
  /** Win rate on turns where the candidate's answer was the longer one. */
  longerWinRate?: number;
  /** Win rate on turns where the candidate's answer was the shorter one. */
  shorterWinRate?: number;
  costUsd: number;
  medianLatencyMs?: number;
  results: TurnResult[];
}

/** The candidate that replays the original answer, to calibrate the judge. */
export const CALIBRATION_CANDIDATE = 'original';

/**
 * How far below parity (0.5) a candidate may be and still count as not
 * worse. Ten points is a common non-inferiority margin for pairwise
 * preference; a candidate whose whole interval sits above 0.4 is accepted.
 */
export const NON_INFERIORITY_MARGIN = 0.1;

/**
 * not-worse: the whole interval is above parity minus the margin;
 * worse: the whole interval is below it; inconclusive otherwise, which
 * mostly means too few turns.
 */
export type QualityVerdict = 'not-worse' | 'worse' | 'inconclusive';

/**
 * The Wilson score interval of a proportion, 95% by default. Used rather
 * than the normal approximation because it stays inside [0, 1] and is
 * sensible for the 30 to 50 turns a replay judges. A tie counts as half a
 * win, as in the win rate.
 */
export function wilson(
  successes: number,
  n: number,
  z = 1.96,
): { low: number; high: number } {
  if (n <= 0) {
    return { low: 0, high: 1 };
  }
  const p = successes / n;
  const z2 = z * z;
  const centre = (p + z2 / (2 * n)) / (1 + z2 / n);
  const half =
    (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  return {
    low: Math.max(0, centre - half),
    high: Math.min(1, centre + half),
  };
}

/** The win rate's interval against the margin. */
export function qualityVerdict(
  ci: { low: number; high: number },
  margin = NON_INFERIORITY_MARGIN,
): QualityVerdict {
  const bar = 0.5 - margin;
  return ci.low >= bar ? 'not-worse' : ci.high < bar ? 'worse' : 'inconclusive';
}

/**
 * The next action of an answer, for the same-action score: the sorted set
 * of tool names it calls, or `text` when it calls none. Arguments are left
 * out: the same tool on another file is still the same kind of step.
 */
export function actionOf(answer: Answer): string {
  if (answer.toolCalls.length === 0) {
    return 'text';
  }
  return [...new Set(answer.toolCalls.map((c) => c.name))].sort().join('+');
}

/** Size of an answer in characters: its text and its tool calls. */
export function answerSize(answer: Answer): number {
  return (
    answer.text.length +
    answer.toolCalls.reduce(
      (n, c) => n + c.name.length + (JSON.stringify(c.input) ?? '').length,
      0,
    )
  );
}

function rateOf(results: TurnResult[]): number | undefined {
  if (results.length === 0) {
    return undefined;
  }
  const score = results.reduce(
    (s, r) => s + (r.verdict === 'win' ? 1 : r.verdict === 'tie' ? 0.5 : 0),
    0,
  );
  return score / results.length;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Summarize one candidate's turn results. */
export function summarize(
  model: string,
  results: TurnResult[],
): CandidateReport {
  const answered = results.filter((r) => r.ok);
  const judged = results.filter((r) => r.verdict !== undefined);
  const wins = judged.filter((r) => r.verdict === 'win').length;
  const losses = judged.filter((r) => r.verdict === 'loss').length;
  const ties = judged.filter((r) => r.verdict === 'tie').length;
  const ci = judged.length ? wilson(wins + ties / 2, judged.length) : undefined;
  const withAction = answered.filter((r) => r.sameAction !== undefined);
  const decided = judged.filter((r) => r.judgePickedFirst !== undefined);
  const longer = rateOf(
    judged.filter((r) => r.lengthRatio !== undefined && r.lengthRatio > 1),
  );
  const shorter = rateOf(
    judged.filter((r) => r.lengthRatio !== undefined && r.lengthRatio < 1),
  );
  const latency = median(
    answered
      .map((r) => r.latencyMs)
      .filter((v): v is number => v !== undefined),
  );
  return {
    model,
    turns: results.length,
    successRate: results.length ? answered.length / results.length : 0,
    toolValidRate: answered.length
      ? answered.filter((r) => r.toolProblems.length === 0).length /
        answered.length
      : 0,
    wins,
    losses,
    ties,
    ...(judged.length ? { winRate: (wins + ties / 2) / judged.length } : {}),
    ...(ci ? { winRateCi: ci, quality: qualityVerdict(ci) } : {}),
    ...(withAction.length
      ? {
          sameActionRate:
            withAction.filter((r) => r.sameAction).length / withAction.length,
        }
      : {}),
    ...(decided.length
      ? {
          firstPickRate:
            decided.filter((r) => r.judgePickedFirst).length / decided.length,
        }
      : {}),
    ...(longer !== undefined ? { longerWinRate: longer } : {}),
    ...(shorter !== undefined ? { shorterWinRate: shorter } : {}),
    costUsd:
      Math.round(
        results.reduce(
          (s, r) => s + (r.costUsd ?? 0) + (r.judgeCostUsd ?? 0),
          0,
        ) * 1e6,
      ) / 1e6,
    ...(latency !== undefined ? { medianLatencyMs: latency } : {}),
    results,
  };
}

/** What the runner needs from its host. */
export interface ReplayDeps {
  /** POST an Anthropic Messages body through the gateway. */
  send: (body: Record<string, unknown>) => Promise<{
    status: number;
    body: string;
    latencyMs: number;
  }>;
  /** USD of a usage record, or undefined when unpriced. */
  price: (
    model: string,
    usage: Record<string, number | undefined>,
  ) => number | undefined;
  /** Worst-case USD of a call, or undefined when unpriced. */
  estimate: (
    model: string,
    inputTokens: number,
    outputTokens: number,
    /** The prompt cache the request asks to write to (Task 146). */
    cacheWrite?: 'short' | 'long',
  ) => number | undefined;
  random?: () => number;
  /** Progress, one line per turn. */
  progress?: (line: string) => void;
}

/** Settings of one run. */
export interface ReplaySettings {
  candidates: string[];
  judge: string;
  /** Output tokens allowed per call. */
  maxTokens: number;
  /**
   * Output tokens allowed per judge call; default
   * {@link DEFAULT_JUDGE_MAX_TOKENS}. A reasoning judge spends part of it
   * before writing the verdict line.
   */
  judgeMaxTokens?: number;
  /** The approved amount; undefined means a dry run. */
  approvedUsd?: number;
}

/** The worst case of a run: every call at its full output allowance. */
export interface ReplayEstimate {
  calls: number;
  worstCaseUsd: number;
  unpriced: string[];
}

/**
 * Default judge allowance. 1024 was too small: Amazon Ergo used it up on
 * reasoning before the verdict on 4 of 6 real turns (2026-12-13).
 */
export const DEFAULT_JUDGE_MAX_TOKENS = 4096;

/** The judge's input estimate: the clipped task and two answers. */
const JUDGE_INPUT_TOKENS = Math.ceil((3 * JUDGE_LIMIT + 2000) / 3);

function judgeTokens(settings: ReplaySettings): number {
  return settings.judgeMaxTokens ?? DEFAULT_JUDGE_MAX_TOKENS;
}

/** Check the judge rule and price the worst case of a run. */
export function estimateRun(
  turns: ReplayTurn[],
  settings: ReplaySettings,
  deps: Pick<ReplayDeps, 'estimate'>,
): ReplayEstimate {
  const judgeFamily = familyOf(settings.judge);
  for (const c of settings.candidates) {
    if (
      judgeFamily === 'anthropic' ||
      (c !== CALIBRATION_CANDIDATE && familyOf(c) === judgeFamily)
    ) {
      throw new Error(
        `the judge ${settings.judge} must be of another family than the ` +
          `candidate ${c} and the original answers (anthropic)`,
      );
    }
  }
  const unpriced = new Set<string>();
  let worst = 0;
  let calls = 0;
  for (const c of settings.candidates) {
    for (const t of turns) {
      // The calibration replays the recorded answer: only the judge is paid.
      const answer =
        c === CALIBRATION_CANDIDATE
          ? 0
          : deps.estimate(
              c,
              t.inputTokens,
              settings.maxTokens,
              requestedCacheWrite(t.request),
            );
      const judge = deps.estimate(
        settings.judge,
        JUDGE_INPUT_TOKENS,
        judgeTokens(settings),
      );
      if (answer === undefined) {
        unpriced.add(c);
      }
      if (judge === undefined) {
        unpriced.add(settings.judge);
      }
      worst += (answer ?? 0) + (judge ?? 0);
      calls += c === CALIBRATION_CANDIDATE ? 1 : 2;
    }
  }
  return {
    calls,
    // Rounded up, so a check against the approved amount never undershoots.
    worstCaseUsd: Math.ceil(worst * 1e4) / 1e4,
    unpriced: [...unpriced],
  };
}

/** An Anthropic message that carries a recorded answer, for the calibration. */
function calibrationResponse(answer: Answer): Record<string, unknown> {
  return {
    content: [
      ...(answer.text ? [{ type: 'text', text: answer.text }] : []),
      ...answer.toolCalls.map((c, i) => ({
        type: 'tool_use',
        id: `calibration_${i}`,
        name: c.name,
        input: c.input,
      })),
    ],
    usage: {},
  };
}

/**
 * Replay the turns against every candidate, judging each answer against the
 * original. Stops before a call could pass the approved amount; the turns
 * left are reported as not run.
 */
export async function runReplay(
  turns: ReplayTurn[],
  settings: ReplaySettings,
  deps: ReplayDeps,
): Promise<{ reports: CandidateReport[]; spentUsd: number; stopped: boolean }> {
  const approved = settings.approvedUsd;
  if (approved === undefined || !(approved > 0)) {
    throw new Error('a real replay needs an approved amount (--approve-usd)');
  }
  const random = deps.random ?? Math.random;
  let spent = 0;
  let stopped = false;
  const reports: CandidateReport[] = [];
  for (const model of settings.candidates) {
    const results: TurnResult[] = [];
    const calibrating = model === CALIBRATION_CANDIDATE;
    for (const turn of turns) {
      const worst =
        (calibrating
          ? 0
          : (deps.estimate(
              model,
              turn.inputTokens,
              settings.maxTokens,
              requestedCacheWrite(turn.request),
            ) ?? Infinity)) +
        (deps.estimate(
          settings.judge,
          JUDGE_INPUT_TOKENS,
          judgeTokens(settings),
        ) ?? Infinity);
      /** What the candidate's call may cost; the calibration makes none. */
      const answerEstimate = (): number | undefined =>
        calibrating
          ? 0
          : deps.estimate(
              model,
              turn.inputTokens,
              settings.maxTokens,
              requestedCacheWrite(turn.request),
            );
      if (spent + worst > approved) {
        stopped = true;
        break;
      }
      const res = calibrating
        ? {
            status: 200,
            body: JSON.stringify(calibrationResponse(turn.reference)),
            latencyMs: 0,
          }
        : await deps.send(
            candidateRequest(turn.request, model, settings.maxTokens),
          );
      if (res.status !== 200) {
        results.push({
          turn: turn.id,
          ok: false,
          status: res.status,
          toolProblems: [],
        });
        spent += failedCallUsd(res.status, answerEstimate());
        deps.progress?.(`${model} ${turn.id}: HTTP ${res.status}`);
        continue;
      }
      let parsed: { usage?: Record<string, number | undefined> } & Record<
        string,
        unknown
      >;
      try {
        parsed = JSON.parse(res.body) as typeof parsed;
      } catch {
        results.push({
          turn: turn.id,
          ok: false,
          status: res.status,
          toolProblems: [],
        });
        // Answered but unreadable: the call was likely billed.
        spent += answerEstimate() ?? 0;
        continue;
      }
      const answer = answerOf(parsed) ?? { text: '', toolCalls: [] };
      const costUsd = calibrating ? 0 : deps.price(model, parsed.usage ?? {});
      spent += costUsd ?? answerEstimate() ?? 0;
      const referenceSize = answerSize(turn.reference);
      const result: TurnResult = {
        turn: turn.id,
        ok: true,
        status: 200,
        latencyMs: res.latencyMs,
        ...(costUsd !== undefined ? { costUsd } : {}),
        toolProblems: toolCallProblems(turn.request, answer),
        sameAction: actionOf(answer) === actionOf(turn.reference),
        ...(referenceSize > 0
          ? { lengthRatio: answerSize(answer) / referenceSize }
          : {}),
      };
      // Blind: the candidate is Answer 1 or 2 at random.
      const candidateFirst = random() < 0.5;
      const prompt = judgePrompt(
        lastUserText(turn.request),
        candidateFirst ? answer : turn.reference,
        candidateFirst ? turn.reference : answer,
      );
      const judged = await deps.send({
        model: settings.judge,
        max_tokens: judgeTokens(settings),
        messages: [{ role: 'user', content: prompt }],
      });
      if (judged.status === 200) {
        try {
          const j = JSON.parse(judged.body) as {
            usage?: Record<string, number | undefined>;
            stop_reason?: string;
          };
          const verdict = parseVerdict(answerOf(j)?.text ?? '');
          const judgeCost = deps.price(settings.judge, j.usage ?? {});
          spent +=
            judgeCost ??
            deps.estimate(
              settings.judge,
              JUDGE_INPUT_TOKENS,
              judgeTokens(settings),
            ) ??
            0;
          if (judgeCost !== undefined) {
            result.judgeCostUsd = judgeCost;
          }
          if (verdict && verdict !== 'tie') {
            result.judgePickedFirst = verdict === '1';
          }
          if (verdict) {
            result.verdict =
              verdict === 'tie'
                ? 'tie'
                : (verdict === '1') === candidateFirst
                  ? 'win'
                  : 'loss';
          } else {
            result.judgeError = `no verdict (stop: ${j.stop_reason ?? 'unknown'})`;
          }
        } catch {
          // Answered but unreadable: the call was likely billed.
          spent +=
            deps.estimate(
              settings.judge,
              JUDGE_INPUT_TOKENS,
              judgeTokens(settings),
            ) ?? 0;
          result.judgeError = 'unreadable judge reply';
        }
      } else {
        spent += failedCallUsd(
          judged.status,
          deps.estimate(
            settings.judge,
            JUDGE_INPUT_TOKENS,
            judgeTokens(settings),
          ),
        );
        result.judgeError = `judge HTTP ${judged.status}`;
      }
      results.push(result);
      deps.progress?.(
        `${model} ${turn.id}: ok, ${result.toolProblems.length} tool problem(s), ${result.verdict ?? `unjudged: ${result.judgeError ?? 'unknown'}`}`,
      );
    }
    reports.push(summarize(model, results));
    if (stopped) {
      break;
    }
  }
  return { reports, spentUsd: Math.round(spent * 1e6) / 1e6, stopped };
}

/** Report lines for the terminal. */
export function replayReportLines(reports: CandidateReport[]): string[] {
  const pct = (v: number | undefined) =>
    v === undefined ? '-' : `${Math.round(v * 100)}%`;
  return reports.map(
    (r) =>
      `${r.model}: ${r.turns} turns, success ${pct(r.successRate)}, valid tool calls ${pct(r.toolValidRate)}, ` +
      `vs original ${r.wins}W/${r.losses}L/${r.ties}T (win rate ${pct(r.winRate)}` +
      (r.winRateCi
        ? `, 95% CI ${pct(r.winRateCi.low)}-${pct(r.winRateCi.high)}: ${r.quality ?? '-'}`
        : '') +
      `), same action ${pct(r.sameActionRate)}, judge picked first ${pct(r.firstPickRate)}, ` +
      `win rate when longer ${pct(r.longerWinRate)} / shorter ${pct(r.shorterWinRate)}, ` +
      `$${r.costUsd.toFixed(4)}` +
      (r.medianLatencyMs !== undefined
        ? `, median ${Math.round(r.medianLatencyMs)} ms`
        : ''),
  );
}
