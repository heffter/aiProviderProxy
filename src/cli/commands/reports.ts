/**
 * `aipp window-burn`, `aipp savings` and `aipp overflow`: reports built
 * from the local logs.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { loadConfig, redactError } from '../../config/index.js';
import { dataFile, DATA_FILES } from '../../ops/index.js';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import {
  attribute,
  burnIntervals,
  burnReportLines,
  claudeReadings,
  parseBurnLog,
  parseHistoryLine,
  summarizeBurn,
  type BurnRequest,
} from '../../ops/subscription/burn.js';
import { PriceSnapshotStore } from '../../ops/pricing/store.js';
import { savingsReport, shadowLines } from '../operator.js';
import {
  buildSavingsReport,
  buildShadowReport,
  type ShadowDecision,
} from '../../ops/savings/report.js';
import { SHADOW_FILE } from '../../routing/dynamic-shadow.js';
import {
  monthKey,
  OVERFLOW_DECISIONS_FILE,
  OVERFLOW_SPEND_FILE,
  OverflowDecisionStore,
  OverflowSpend,
} from '../../routing/overflow.js';
import {
  buildOverflowReport,
  overflowLines,
  readOverflowAttempts,
} from '../../ops/overflow/report.js';
import { priceAgeNote } from '../../ops/pricing/snapshot.js';
import {
  BURN_FILE,
  WINDOWS_FILE,
  readWindowSnapshots,
} from '../../ops/subscription/windows.js';
import {
  checkForecast,
  forecastCheckLines,
} from '../../ops/subscription/forecast.js';
import { readHistory } from '../../ops/dashboard/data.js';
import { resolveModel } from '../../models/index.js';
import { type CliIO, positiveInt, printReport } from '../shared.js';
import { parseOptions, lastValue } from '../args.js';

export async function cmdWindowBurn(
  io: CliIO,
  args: string[] = [],
): Promise<number> {
  const options = parseOptions(args, { flags: ['--forecast-check'] });
  if (!options) {
    io.err('usage: aipp window-burn [--forecast-check]');
    return 2;
  }
  const burnFile = dataFile(BURN_FILE);
  if (!existsSync(burnFile)) {
    io.out(
      'No window-burn log yet: it starts with the next subscription response.',
    );
    return 0;
  }
  if (options.flags.has('--forecast-check')) {
    // Task 116: how far the forecast was from what happened, per method.
    for (const line of forecastCheckLines(
      checkForecast(parseBurnLog(readFileSync(burnFile, 'utf8'))),
    )) {
      io.out(line);
    }
    return 0;
  }
  const intervals = burnIntervals(
    claudeReadings(
      parseBurnLog(readFileSync(burnFile, 'utf8')),
      readWindowSnapshots(dataFile(WINDOWS_FILE)),
    ),
  );
  const since = Math.min(...intervals.map((i) => i.from), Infinity);
  const requests: BurnRequest[] = [];
  const historyFile = dataFile('history.jsonl');
  if (Number.isFinite(since) && existsSync(historyFile)) {
    const lines = createInterface({
      input: createReadStream(historyFile, 'utf8'),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      const r = parseHistoryLine(line);
      if (r && r.ts > since) {
        requests.push(r);
      }
    }
    requests.sort((a, b) => a.ts - b.ts);
  }
  const pricing = new PriceSnapshotStore({
    path: dataFile('pricing-snapshot.json'),
  });
  pricing.load();
  const age = priceAgeNote(pricing.current(), new Date());
  if (age) {
    io.out(age);
  }
  for (const line of burnReportLines(
    summarizeBurn(attribute(intervals, requests, pricing.current())),
  )) {
    io.out(line);
  }
  return 0;
}

/** Shadow decisions from the log; unreadable lines are skipped. */
function readShadowDecisions(file: string): ShadowDecision[] {
  const out: ShadowDecision[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const d = JSON.parse(line) as Partial<ShadowDecision>;
      if (
        typeof d.sessionId === 'string' &&
        typeof d.ts === 'string' &&
        typeof d.requested === 'string' &&
        typeof d.choice === 'string'
      ) {
        out.push({
          ts: d.ts,
          sessionId: d.sessionId,
          requested: d.requested,
          choice: d.choice,
          stay: d.stay === true,
          subscription: d.subscription === true,
          ...(typeof d.downshift === 'string'
            ? { downshift: d.downshift }
            : {}),
          ...(d.perModel === true ? { perModel: true } : {}),
        });
      }
    } catch {
      // A torn last line from a crash; the rest is still good.
    }
  }
  return out;
}

const SAVINGS_USAGE = 'usage: aipp savings [--days <n>] [--top <n>] [--json]';

/**
 * `aipp savings` (Task 65): price the history log's requests at the served
 * and at the requested model and report the naive routing saving, overall
 * and per session. Reads local files only; no egress.
 */
export async function cmdSavings(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  const isCount = (raw: string | undefined) => positiveInt(raw) !== undefined;
  const options = parseOptions(args, {
    values: { '--days': isCount, '--top': isCount },
    flags: ['--json'],
  });
  if (!options) {
    io.err(SAVINGS_USAGE);
    return 2;
  }
  const days = positiveInt(lastValue(options, '--days')) ?? 30;
  const top = positiveInt(lastValue(options, '--top')) ?? 10;
  const json = options.flags.has('--json');
  try {
    const { config } = loadConfig(file);
    const pricing = new PriceSnapshotStore({
      path: dataFile('pricing-snapshot.json'),
    });
    pricing.load();
    const snapshot = pricing.current();
    // Read once, without request content: the reports need metadata only and
    // the log can be gigabytes when content logging is on (Task 84).
    const history = await readHistory(
      dataFile(DATA_FILES.history),
      Number.POSITIVE_INFINITY,
      { dropContent: true },
    );
    const resolveRequested = (model: string) =>
      resolveModel(model, { overrides: config.models.overrides }) ?? undefined;
    const report = buildSavingsReport(history, snapshot, {
      since: new Date(Date.now() - days * 86_400_000),
      resolveRequested,
    });
    // Task 68.3: dynamic routing's shadow decisions, when any were logged.
    const shadowFile = dataFile(SHADOW_FILE);
    const shadow = existsSync(shadowFile)
      ? buildShadowReport(readShadowDecisions(shadowFile), history, snapshot, {
          since: new Date(Date.now() - days * 86_400_000),
          resolveRequested,
        })
      : undefined;
    if (json) {
      io.out(
        JSON.stringify({
          days,
          pricesAvailable: snapshot !== undefined,
          pricesExpired: priceAgeNote(snapshot, new Date()) !== undefined,
          ...report,
          ...(shadow ? { shadow } : {}),
        }),
      );
      return 0;
    }
    const printed = savingsReport(report, {
      days,
      top,
      priced: snapshot !== undefined,
    });
    const age = priceAgeNote(snapshot, new Date());
    if (age) {
      printed.lines.push(age);
    }
    if (shadow) {
      printed.lines.push(...shadowLines(shadow));
    }
    return printReport(io, printed);
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

const OVERFLOW_USAGE = 'usage: aipp overflow [--json]';

/**
 * `aipp overflow` (Task 73.4): live overflow's sessions, requests and spend
 * this month against the overflow cap, for the canary review. Reads local
 * files only and never writes the gateway's.
 */
export async function cmdOverflow(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  // Nothing, or `--json` once.
  const options = parseOptions(args, { flags: ['--json'] });
  if (!options || args.length > 1) {
    io.err(OVERFLOW_USAGE);
    return 2;
  }
  const json = options.flags.has('--json');
  try {
    const { config } = loadConfig(file);
    const cfg = config.routing.dynamic;
    const decisions = new OverflowDecisionStore({
      file: dataFile(OVERFLOW_DECISIONS_FILE),
      readOnly: true,
    }).all();
    // Spend is read, never booked here: nothing is priced.
    const spentUsd = new OverflowSpend({
      file: dataFile(OVERFLOW_SPEND_FILE),
      price: () => undefined,
    }).spent();
    const report = buildOverflowReport({
      mode: cfg.mode,
      canaryPercent: cfg.canaryPercent,
      capUsd: cfg.overflowMonthlyUsd,
      spentUsd,
      month: monthKey(Date.now()),
      decisions,
      attempts: await readOverflowAttempts(dataFile(DATA_FILES.routingLog)),
    });
    if (json) {
      io.out(JSON.stringify(report));
      return 0;
    }
    for (const line of overflowLines(report)) {
      io.out(line);
    }
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
