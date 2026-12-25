/**
 * `aipp mcp`, `aipp replay-eval` and `aipp council-eval`: the council
 * tool server and the evaluations that send requests through the gateway.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { createLocalFetch } from '../../net/local-fetch.js';
import type { EvalReply } from '../../ops/replay/failed-call.js';
import { join } from 'node:path';
import { loadConfig, redactError } from '../../config/index.js';
import { dataFile } from '../../ops/index.js';
import type { Config } from '../../config/index.js';
import { existsSync, writeFileSync } from 'node:fs';
import {
  priceAgeNote,
  priceMessagesUsage,
  ratesFor,
} from '../../ops/pricing/snapshot.js';
import { PriceSnapshotStore } from '../../ops/pricing/store.js';
import { PRODUCT_VERSION } from '../../identity.js';
import { homedir } from 'node:os';
import { isLoopbackHost } from '../../config/loader.js';
import { gatewayCouncil, serveMcp } from '../../council/mcp.js';
import { statusTools } from '../status-tools.js';
import { familyOf } from '../../council/host.js';
import {
  DEFAULT_JUDGE_MAX_TOKENS,
  estimateRun,
  replayReportLines,
  CALIBRATION_CANDIDATE,
  runReplay,
  selectTurns,
} from '../../ops/replay/replay.js';
import {
  councilEvalLines,
  DEFAULT_PER_SESSION,
  estimateCouncilEval,
  historyQuestions,
  runCouncilEval,
  selectHardQuestions,
  transcriptQuestions,
  type CouncilEvalSettings,
} from '../../ops/council-eval/eval.js';
import { resolveSecret } from '../../config/credentials.js';
import { projectFromHeader } from '../../routing/data-region.js';
import { resolveModel } from '../../models/index.js';
import { type CliIO, type CliDeps } from '../shared.js';
import { flagValue, hasFlag } from '../args.js';

/**
 * `aipp window-burn` (Task 72): relate each 1% rise of a subscription window
 * to the requests that caused it, by model, to learn whether the window is
 * cost-weighted. Streams history.jsonl from the first logged reading on.
 */
/**
 * `aipp mcp` (Task 74.3): a stdio MCP server whose `council` tool relays to
 * the running gateway's `POST /api/council`. Messages use stdout; anything
 * for the user goes to stderr.
 */
export async function cmdMcp(
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  let config: Config;
  try {
    config = loadConfig(file).config;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
  const env = deps.mcp?.env ?? process.env;
  // A wildcard bind is reached on loopback, like a loopback bind.
  const bind = config.server.host;
  const host =
    isLoopbackHost(bind) || bind === '0.0.0.0' || bind === '::'
      ? '127.0.0.1'
      : bind;
  const token = resolveSecret(config.server.accessToken);
  const defaultProject = projectFromHeader(env.AIPP_PROJECT);
  await serveMcp(
    deps.mcp?.input ?? process.stdin,
    deps.mcp?.output ?? process.stdout,
    {
      council: gatewayCouncil({
        baseUrl: `http://${host.includes(':') ? `[${host}]` : host}:${config.server.port}`,
        ...(token ? { token } : {}),
        ...(env.AIPP_KEY ? { localKey: env.AIPP_KEY } : {}),
        ...(deps.mcp?.fetchImpl ? { fetchImpl: deps.mcp.fetchImpl } : {}),
      }),
      version: PRODUCT_VERSION,
      ...(defaultProject ? { defaultProject } : {}),
      // Task 117: read-only status tools beside the council.
      tools: statusTools(file),
    },
  );
  return 0;
}

/**
 * Prices for the evaluation commands (replay-eval, council-eval): the worst
 * case of a call and the cost of a usage record, from the price snapshot.
 */
function evalPricing(io: CliIO): {
  estimate: (
    model: string,
    input: number,
    output: number,
    cacheWrite?: 'short' | 'long',
  ) => number | undefined;
  price: (
    model: string,
    usage: Record<string, number | undefined>,
  ) => number | undefined;
} {
  const store = new PriceSnapshotStore({
    path: dataFile('pricing-snapshot.json'),
  });
  store.load();
  const snapshot = store.current();
  const age = priceAgeNote(snapshot, new Date());
  if (age) {
    io.err(age);
  }
  const providerOf = (model: string): string =>
    resolveModel(model)?.provider ?? familyOf(model);
  return {
    estimate: (model, input, output, cacheWrite) => {
      const rates = snapshot
        ? ratesFor(snapshot, providerOf(model), model)
        : undefined;
      if (rates?.input === undefined || rates.output === undefined) {
        return undefined;
      }
      // Writing the prompt to the cache is dearer than plain input, where the
      // provider charges for it (Task 146).
      const inputRate = Math.max(
        rates.input,
        (cacheWrite && rates.cacheWriteShort) ?? 0,
        (cacheWrite === 'long' ? rates.cacheWriteLong : undefined) ?? 0,
      );
      return input * inputRate + output * rates.output;
    },
    price: (model, usage) =>
      priceMessagesUsage(
        snapshot,
        { provider: providerOf(model), model },
        usage,
      ),
  };
}

/**
 * POST JSON to the running gateway, with its access token and the named
 * project (for data-region rules); a network failure reads as status 0.
 */
function gatewayPoster(
  config: Config,
  projectFlag: string | undefined,
  deps: CliDeps,
): (path: string, body: Record<string, unknown>) => Promise<EvalReply> {
  const bind = config.server.host;
  const host =
    isLoopbackHost(bind) || bind === '0.0.0.0' || bind === '::'
      ? '127.0.0.1'
      : bind;
  const hostPart = host.includes(':') ? `[${host}]` : host;
  const base = `http://${hostPart}:${config.server.port}`;
  const token = resolveSecret(config.server.accessToken);
  const project = projectFromHeader(projectFlag);
  const doFetch = deps.fetchImpl ?? createLocalFetch();
  return async (path, body) => {
    const started = Date.now();
    try {
      const res = await doFetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'x-aipp-token': token } : {}),
          ...(project ? { 'x-aipp-project': project } : {}),
          // Task 122: a gateway that requires local keys gets this one.
          ...(process.env.AIPP_KEY
            ? { 'x-aipp-key': process.env.AIPP_KEY }
            : {}),
        },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        body: await res.text(),
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      const { code } = ((err as Error).cause ?? {}) as { code?: string };
      return {
        status: 0,
        body: '',
        latencyMs: Date.now() - started,
        // No gateway listens there: nothing was sent, nothing can be billed.
        ...(code === 'ECONNREFUSED' ? { notSent: true as const } : {}),
      };
    }
  };
}

/**
 * Keeps the content of a project with its own data regions out of a run made
 * for another project or none (Task 142): it would go out under the wrong
 * regions. Such a project is replayed by naming it.
 */
function projectGate(
  config: Config,
  flag: string | undefined,
): {
  mayReplay: (project: string | undefined) => boolean;
  report: (io: CliIO) => void;
} {
  const asked = projectFromHeader(flag);
  const own = config.routing.dataRegion.projects;
  const left = new Map<string, number>();
  let unnamed = 0;
  return {
    mayReplay: (project) => {
      if (project === undefined) {
        unnamed += 1;
        return true;
      }
      if (project === asked || !Object.hasOwn(own, project)) {
        return true;
      }
      left.set(project, (left.get(project) ?? 0) + 1);
      return false;
    },
    report: (io) => {
      for (const [project, count] of left) {
        io.out(
          `left out ${count} turns of the project "${project}", which has its own data regions; replay them with --project ${project}`,
        );
      }
      if (unnamed > 0 && Object.keys(own).length > 0) {
        io.out(
          `${unnamed} logged turns name no project; if some belong to one with its own data regions, name it with --project`,
        );
      }
    },
  };
}

const REPLAY_USAGE =
  'usage: aipp replay-eval --candidates m1,m2 --judge m [--turns 40] [--seed 1]\n' +
  '       [--project name] [--max-tokens 4096] [--judge-max-tokens 4096]\n' +
  '       [--calibrate] [--approve-usd n]';

/**
 * `aipp replay-eval` (Task 71): replay real turns from the content log
 * against candidate models through the running gateway, judged blind
 * against the original answers. Without `--approve-usd` it only selects the
 * turns and prices the worst case; nothing is sent. `--calibrate` adds the
 * candidate `original`, which judges each original answer against itself
 * (Task 90): a fair judge scores it about even.
 */
export async function cmdReplayEval(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  const candidates = (flagValue(args, '--candidates') ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  if (hasFlag(args, '--calibrate')) {
    candidates.unshift(CALIBRATION_CANDIDATE);
  }
  const judge = flagValue(args, '--judge');
  const num = (flag: string, fallback: number): number => {
    const v = flagValue(args, flag);
    return v === undefined ? fallback : Number(v);
  };
  const limit = num('--turns', 40);
  const seed = num('--seed', 1);
  const maxTokens = num('--max-tokens', 4096);
  const judgeMaxTokens = num('--judge-max-tokens', DEFAULT_JUDGE_MAX_TOKENS);
  const approveRaw = flagValue(args, '--approve-usd');
  const approvedUsd = approveRaw === undefined ? undefined : Number(approveRaw);
  if (
    candidates.length === 0 ||
    !judge ||
    ![limit, seed, maxTokens, judgeMaxTokens].every(
      (n) => Number.isInteger(n) && n > 0,
    ) ||
    (approvedUsd !== undefined && !(approvedUsd > 0))
  ) {
    io.err(REPLAY_USAGE);
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(file).config;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
  const historyFile = dataFile('history.jsonl');
  if (!existsSync(historyFile)) {
    io.err(
      'No content log (history.jsonl) to replay; turn content logging on.',
    );
    return 1;
  }
  const { estimate, price } = evalPricing(io);
  const gate = projectGate(config, flagValue(args, '--project'));
  const turns = await selectTurns(historyFile, {
    limit,
    seed,
    mayReplay: gate.mayReplay,
  });
  gate.report(io);
  const settings = {
    candidates,
    judge,
    maxTokens,
    judgeMaxTokens,
    ...(approvedUsd !== undefined ? { approvedUsd } : {}),
  };
  let est;
  try {
    est = estimateRun(turns, settings, { estimate });
  } catch (err) {
    io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const sessions = new Set(turns.map((t) => t.sessionId ?? t.id)).size;
  io.out(
    `${turns.length} turns from ${sessions} sessions (seed ${seed}); ` +
      `${est.calls} calls, worst case $${est.worstCaseUsd.toFixed(2)}`,
  );
  if (est.unpriced.length > 0) {
    io.out(`no price for: ${est.unpriced.join(', ')}`);
  }
  if (approvedUsd === undefined) {
    io.out(
      'Dry run: nothing was sent. Real session content goes to the candidate ' +
        'providers; rerun with --approve-usd <amount> to spend up to that amount.',
    );
    return 0;
  }
  if (est.unpriced.length > 0) {
    io.err('error: every model needs a price to keep to the approved amount');
    return 1;
  }
  const post = gatewayPoster(config, flagValue(args, '--project'), deps);
  const { reports, spentUsd, stopped } = await runReplay(turns, settings, {
    estimate,
    price,
    send: (body) => post('/v1/messages', body),
    progress: (line) => io.err(line),
  });
  for (const line of replayReportLines(reports)) {
    io.out(line);
  }
  io.out(
    `spent $${spentUsd.toFixed(4)} of $${approvedUsd}` +
      (stopped ? '; stopped before the approved amount' : ''),
  );
  // The report keeps turn ids and scores only, never content.
  const stamp = new Date().toISOString().split(':').join('-');
  const reportFile = dataFile(`replay-eval-${stamp}.json`);
  writeFileSync(
    reportFile,
    JSON.stringify({ settings, seed, spentUsd, stopped, reports }, null, 2),
  );
  io.out(`report: ${reportFile}`);
  return 0;
}

const COUNCIL_EVAL_USAGE =
  'usage: aipp council-eval --judge m [--baselines claude-opus-5-5,claude-sonnet-5-5]\n' +
  '       [--questions 40] [--seed 1] [--max-tokens 4096] [--judge-max-tokens 4096]\n' +
  '       [--source transcripts|history] [--transcripts dir] [--per-session 3]\n' +
  '       [--cap-usd n] [--project name] [--approve-usd n]';

/**
 * `aipp council-eval` (Task 79, phase 1): hard questions typed in Claude
 * Code (its transcripts by default, or the content log), answered by each
 * baseline model and by the council through the
 * running gateway, judged blind. Without `--approve-usd` it only selects
 * the questions and prices the worst case; nothing is sent.
 */
export async function cmdCouncilEval(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  const baselines = (
    flagValue(args, '--baselines') ?? 'claude-opus-5-5,claude-sonnet-5-5'
  )
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const judge = flagValue(args, '--judge');
  const num = (flag: string, fallback: number): number => {
    const v = flagValue(args, flag);
    return v === undefined ? fallback : Number(v);
  };
  const limit = num('--questions', 40);
  const seed = num('--seed', 1);
  const maxTokens = num('--max-tokens', 4096);
  const judgeMaxTokens = num('--judge-max-tokens', DEFAULT_JUDGE_MAX_TOKENS);
  const perSession = num('--per-session', DEFAULT_PER_SESSION);
  const source = flagValue(args, '--source') ?? 'transcripts';
  const approveRaw = flagValue(args, '--approve-usd');
  const approvedUsd = approveRaw === undefined ? undefined : Number(approveRaw);
  const capRaw = flagValue(args, '--cap-usd');
  if (
    baselines.length === 0 ||
    !judge ||
    (source !== 'transcripts' && source !== 'history') ||
    ![limit, seed, maxTokens, judgeMaxTokens, perSession].every(
      (n) => Number.isInteger(n) && n > 0,
    ) ||
    (approvedUsd !== undefined && !(approvedUsd > 0)) ||
    (capRaw !== undefined && !(Number(capRaw) > 0))
  ) {
    io.err(COUNCIL_EVAL_USAGE);
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(file).config;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
  const from =
    source === 'history'
      ? dataFile('history.jsonl')
      : (flagValue(args, '--transcripts') ??
        join(homedir(), '.claude', 'projects'));
  if (!existsSync(from)) {
    io.err(`No ${source} to take questions from: ${from}`);
    return 1;
  }
  // The council's own cap bounds each run; a lower --cap-usd tightens it.
  const councilCapUsd = Math.min(
    config.council.maxCostUsd,
    capRaw === undefined ? Infinity : Number(capRaw),
  );
  const { estimate, price } = evalPricing(io);
  const gate = projectGate(config, flagValue(args, '--project'));
  const questions = await selectHardQuestions(
    source === 'history'
      ? historyQuestions(from, gate.mayReplay)
      : transcriptQuestions(from),
    { limit, seed, perSession },
  );
  gate.report(io);
  if (
    source !== 'history' &&
    Object.keys(config.routing.dataRegion.projects).length > 0
  ) {
    // Task 142: nothing in a transcript tells which aipp project it was.
    io.out(
      'transcripts name no aipp project; if some belong to one with its own data regions, name it with --project or use --source history',
    );
  }
  const settings: CouncilEvalSettings = {
    baselines,
    judge,
    maxTokens,
    judgeMaxTokens,
    councilCapUsd,
    councilModels: [...config.council.proposers, config.council.chairman],
    ...(approvedUsd !== undefined ? { approvedUsd } : {}),
  };
  let est;
  try {
    est = estimateCouncilEval(questions, settings, { estimate });
  } catch (err) {
    io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const sessions = new Set(questions.map((q) => q.sessionId ?? q.id)).size;
  io.out(
    `${questions.length} hard questions from ${sessions} sessions (seed ${seed}); ` +
      `${est.calls} calls, worst case $${est.worstCaseUsd.toFixed(2)} ` +
      `(council capped at $${councilCapUsd} a question)`,
  );
  if (est.unpriced.length > 0) {
    io.out(`no price for: ${est.unpriced.join(', ')}`);
  }
  if (!config.council.enabled) {
    io.out('The council is off (council.enabled); a real run needs it on.');
  }
  if (approvedUsd === undefined) {
    io.out(
      'Dry run: nothing was sent. Real session content goes to the council ' +
        'and baseline providers; rerun with --approve-usd <amount> to spend up to that amount.',
    );
    return 0;
  }
  if (!config.council.enabled) {
    io.err('error: turn the council on (council.enabled) before a real run');
    return 1;
  }
  if (est.unpriced.length > 0) {
    io.err('error: every model needs a price to keep to the approved amount');
    return 1;
  }
  const post = gatewayPoster(config, flagValue(args, '--project'), deps);
  const project = projectFromHeader(flagValue(args, '--project'));
  const { results, report } = await runCouncilEval(questions, settings, {
    estimate,
    price,
    send: (body) => post('/v1/messages', body),
    council: (body) =>
      post('/api/council', { ...body, ...(project ? { project } : {}) }),
    progress: (line) => io.err(line),
  });
  for (const line of councilEvalLines(report)) {
    io.out(line);
  }
  io.out(
    `spent $${report.spentUsd.toFixed(4)} of $${approvedUsd}` +
      (report.stopped ? '; stopped before the approved amount' : ''),
  );
  // The report keeps question ids and scores only, never content.
  const stamp = new Date().toISOString().split(':').join('-');
  const reportFile = dataFile(`council-eval-${stamp}.json`);
  writeFileSync(
    reportFile,
    JSON.stringify({ settings, seed, report, results }, null, 2),
  );
  io.out(`report: ${reportFile}`);
  return 0;
}
