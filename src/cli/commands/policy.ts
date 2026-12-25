/**
 * `aipp policy replay` and `aipp policy explain`: what the routing policy
 * would do, without sending anything.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { refusesUnpriced } from '../../ops/budget/unpriced.js';
import { priceAgeNote } from '../../ops/pricing/snapshot.js';
import { resolveModel } from '../../models/index.js';
import { configHome, loadConfig, redactError } from '../../config/index.js';
import { dataFile, DATA_FILES } from '../../ops/index.js';
import {
  readPolicyFile,
  policyFilePath,
  replayPolicy,
  type Complexity,
  type ReplayRecord,
} from '../../routing/index.js';
import { existsSync, readFileSync } from 'node:fs';
import { SqliteLedgerStore } from '../../ops/budget/ledger.js';
import { dailyWindow, hourlyWindow } from '../../ops/budget/index.js';
import { openDb } from '../../ops/sqlite.js';
import { estimateLiability } from '../../ops/budget/liability.js';
import type { WindowTotals } from '../../ops/budget/ledger.js';
import { PriceSnapshotStore } from '../../ops/pricing/store.js';
import { createGateway } from '../../gateway/server.js';
import { applyRoutingPreset, routingForKey } from '../../config/presets.js';
import { readLocalKeys } from '../../clients/local-keys.js';
import {
  buildProviderRegistry,
  type ProviderEntryConfig,
} from '../../gateway/providers.js';
import type { ContinuationSurface } from '../../routing/continuation.js';
import { explainBudgetState, explainReport } from '../operator.js';
import { type CliIO, positiveInt, printReport } from '../shared.js';
import { flagValue, parseOptions, lastValue, present } from '../args.js';
import {
  SECRET_SCAN_FILE,
  buildSecretScanReport,
  secretScanLines,
  type SecretScanRecord,
} from '../../routing/secret-scan.js';
import {
  SESSION_CLASS_FILE,
  buildSessionClassReport,
  sessionClassLines,
  type SessionClassRecord,
} from '../../routing/session-class.js';

const COMPLEXITIES: readonly Complexity[] = ['simple', 'moderate', 'complex'];

/** Map an untyped routing-log v2 line to a replay record (lenient defaults). */
function toReplayRecord(rec: Record<string, unknown>): ReplayRecord {
  const complexity = rec.complexity;
  const routed =
    typeof rec.routedModel === 'string'
      ? rec.routedModel
      : typeof rec.candidateModel === 'string'
        ? rec.candidateModel
        : '';
  // As live routing names it (Task 146).
  const candidate =
    typeof rec.provider === 'string' ? `${rec.provider}/${routed}` : routed;
  return {
    agentName: typeof rec.agentName === 'string' ? rec.agentName : undefined,
    agentFingerprint:
      typeof rec.agentFingerprint === 'string'
        ? rec.agentFingerprint
        : undefined,
    taskType: typeof rec.taskType === 'string' ? rec.taskType : 'general',
    complexity: COMPLEXITIES.includes(complexity as Complexity)
      ? (complexity as Complexity)
      : 'moderate',
    candidateModel: candidate,
  };
}

/**
 * `aipp policy replay` -- simulate a policy over the routing-log v2 records
 * and report which routed models it would have changed. Reads only local files;
 * no network egress and no writes.
 */
export function cmdPolicy(args: string[], io: CliIO): number {
  if (args[0] !== 'replay') {
    io.err(
      'usage: aipp policy replay [--policy <file>] [--log <file>] | aipp policy explain <model> ...',
    );
    return 2;
  }
  const policyPath = flagValue(args, '--policy') ?? policyFilePath();
  const logPath = flagValue(args, '--log') ?? dataFile(DATA_FILES.routingLog);

  const read = readPolicyFile(policyPath);
  const policy = read.policy;
  if (!policy) {
    io.err(
      read.missing
        ? `no policy file at ${policyPath}`
        : `the policy at ${policyPath} cannot be applied:`,
    );
    for (const problem of read.problems) {
      io.err(`  ${problem}`);
    }
    return 1;
  }
  for (const note of read.notes) {
    io.err(`note: ${note}`);
  }
  if (!existsSync(logPath)) {
    io.err(`no routing log at ${logPath}`);
    return 1;
  }

  const records: ReplayRecord[] = [];
  /** Requests about which the log does not say what a rule may ask for. */
  let bare = 0;
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const rec = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof rec.attemptIndex === 'number' && rec.attemptIndex > 0) {
        // A retry or a fallback: the policy chose once, for the request.
        continue;
      }
      if (
        rec.agentName === undefined &&
        rec.agentFingerprint === undefined &&
        rec.taskType === undefined &&
        rec.complexity === undefined
      ) {
        bare += 1;
      }
      records.push(toReplayRecord(rec));
    } catch {
      // skip a malformed line rather than aborting the whole replay
    }
  }

  const summary = replayPolicy(records, policy);
  // A rule that names the model already in use, in another form, changes none.
  const changes = summary.changes.filter((change) => {
    const to = resolveModel(change.to);
    return !to || `${to.provider}/${to.model}` !== change.from;
  });
  io.out(
    `replayed ${summary.total} request(s): ${changes.length} changed, ${summary.total - changes.length} unchanged`,
  );
  if (bare > 0) {
    io.out(
      `NOT TESTED: rules on an agent, a task type or a difficulty. The routing log does not record these; ${bare} request(s) were taken as "general" and "moderate".`,
    );
  }
  for (const change of changes) {
    io.out(`  ${change.from} -> ${change.to}  (${change.resolvedBy})`);
  }
  return 0;
}

const EXPLAIN_USAGE =
  'usage: aipp policy explain <model> [--surface messages|responses|chat] ' +
  '[--prompt <text>] [--body <file.json>] [--header <name>=<value>]... ' +
  '[--key <label>]';

/** A minimal request body for `policy explain`, per surface. */
function explainBody(
  surface: ContinuationSurface,
  model: string,
  prompt: string,
): Record<string, unknown> {
  if (surface === 'openai_responses') {
    return { model, input: prompt, max_output_tokens: 1024 };
  }
  return {
    model,
    max_tokens: 1024,
    messages: [{ role: 'user', content: prompt }],
  };
}

/**
 * The request headers given to `aipp policy explain` as `--header
 * name=value`. The name is lower-cased, the value is everything after the
 * first `=` (so it may contain one), and a repeated name keeps the last.
 */
export function explainHeaders(
  given: readonly string[],
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const header of given) {
    const [name, ...rest] = header.split('=');
    headers[name.toLowerCase()] = rest.join('=');
  }
  return headers;
}

/**
 * `aipp policy explain` (Task 41): candidates in order, exclusion reasons,
 * transforms and admission math for one request, computed by the gateway's
 * own routing code without sending anything.
 */
export async function cmdPolicyExplain(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  const surfaces: Record<string, ContinuationSurface> = {
    messages: 'anthropic_messages',
    responses: 'openai_responses',
    chat: 'openai_chat',
  };
  // args[0] is "explain".
  const options = parseOptions(args.slice(1), {
    values: {
      '--surface': (raw) => Object.hasOwn(surfaces, raw ?? ''),
      '--prompt': present,
      '--body': present,
      '--header': (raw) => (raw ?? '').includes('='),
      '--key': present,
    },
    positionals: 1,
  });
  if (!options) {
    io.err(EXPLAIN_USAGE);
    return 2;
  }
  const model = options.positionals.at(0);
  const surface: ContinuationSurface =
    surfaces[lastValue(options, '--surface') ?? ''] ?? 'anthropic_messages';
  const prompt = lastValue(options, '--prompt') ?? 'hello';
  const bodyFile = lastValue(options, '--body');
  const headers = explainHeaders(options.values['--header'] ?? []);
  if (!model && !bodyFile) {
    io.err(EXPLAIN_USAGE);
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const body = bodyFile
      ? (JSON.parse(readFileSync(bodyFile, 'utf8')) as Record<string, unknown>)
      : explainBody(surface, model as string, prompt);
    if (model) {
      body.model = model;
    }
    // Task 119: explain with the routing preset in force, as the gateway
    // routes with it.
    let effective = applyRoutingPreset(config);
    // Task 136: and with the preset of the local key, when one is named.
    const label = lastValue(options, '--key');
    if (label !== undefined) {
      const key = readLocalKeys(configHome()).find(
        (k) => k.label === label && !k.revokedAt,
      );
      if (!key) {
        io.err(`error: no valid local key with the label "${label}"`);
        return 1;
      }
      if (key.preset !== undefined) {
        const routing = routingForKey(
          config.routing,
          effective.routing,
          key.preset,
        );
        if (!routing) {
          io.err(
            `error: the key "${label}" names the preset "${key.preset}", which the configuration no longer has; its requests are refused`,
          );
          return 1;
        }
        effective = { ...effective, routing };
      }
    }
    const gateway = createGateway({
      config: effective,
      registry: buildProviderRegistry({
        env: process.env,
        providers: config.providers as Record<string, ProviderEntryConfig>,
      }),
      transport: async () => {
        throw new Error('policy explain never dispatches');
      },
    });
    // Read-only: the ledger is not created when missing.
    let totals: WindowTotals | undefined;
    const ledgerFile = dataFile('budget.db');
    if (existsSync(ledgerFile)) {
      const db = openDb(ledgerFile);
      try {
        const now = Date.now();
        totals = new SqliteLedgerStore(db).totals(
          dailyWindow(now),
          hourlyWindow(now),
        );
      } finally {
        db.close();
      }
    }
    const explanation = gateway.explain({
      surface,
      body,
      headers,
      budget: explainBudgetState(config.budget, totals),
    });
    if (!explanation) {
      io.err(`error: unknown model "${String(body.model)}"`);
      return 1;
    }
    const pricing = new PriceSnapshotStore({
      path: dataFile('pricing-snapshot.json'),
    });
    pricing.load();
    const snapshot = pricing.current();
    const settings = config.budget.admission;
    const liability = explanation.hops.map((hop) =>
      estimateLiability(
        snapshot,
        { provider: hop.provider, model: hop.model, body },
        settings,
        config.budget.unpriced,
      ),
    );
    const age = priceAgeNote(snapshot, new Date());
    if (age) {
      io.out(age);
    }
    return printReport(
      io,
      explainReport(explanation, {
        budget: config.budget,
        liability,
        refused: explanation.hops.map((hop) =>
          refusesUnpriced(
            config.budget.unpriced,
            snapshot,
            hop.provider,
            hop.model,
          ),
        ),
        ...(totals ? { totals } : {}),
      }),
    );
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

const CLASSES_USAGE = 'usage: aipp policy classes [--days N]';

/** The days `aipp policy classes` looks back when not told. */
export const DEFAULT_CLASS_REPORT_DAYS = 14;

/**
 * `aipp policy classes` (Task 119): what the session-class shadow log
 * recorded, per class: how many sessions, and what a class route would
 * have done.
 */
export function cmdPolicyClasses(args: string[], io: CliIO): number {
  // args[0] is "classes".
  const options = parseOptions(args.slice(1), {
    values: { '--days': (raw) => positiveInt(raw) !== undefined },
  });
  if (!options || options.positionals.length > 0) {
    io.err(CLASSES_USAGE);
    return 2;
  }
  const days =
    positiveInt(lastValue(options, '--days')) ?? DEFAULT_CLASS_REPORT_DAYS;
  try {
    const file = dataFile(SESSION_CLASS_FILE);
    const records: SessionClassRecord[] = [];
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) {
          continue;
        }
        try {
          const r = JSON.parse(line) as Partial<SessionClassRecord>;
          if (
            typeof r.ts === 'string' &&
            typeof r.sessionId === 'string' &&
            typeof r.class === 'string' &&
            typeof r.outcome === 'string' &&
            typeof r.planned === 'string'
          ) {
            records.push(r as SessionClassRecord);
          }
        } catch {
          // A torn line: skip it.
        }
      }
    }
    const since = new Date(Date.now() - days * 86_400_000);
    for (const line of sessionClassLines(
      buildSessionClassReport(records, since),
      days,
    )) {
      io.out(line);
    }
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

const SECRETS_USAGE = 'usage: aipp policy secrets [--days N]';

/** The days `aipp policy secrets` looks back when not told. */
export const DEFAULT_SECRET_REPORT_DAYS = 30;

/**
 * `aipp policy secrets` (Task 120): what the outbound secret scan found,
 * per provider and rule. Counts only; the log holds no secret.
 */
export function cmdPolicySecrets(args: string[], io: CliIO): number {
  // args[0] is "secrets".
  const options = parseOptions(args.slice(1), {
    values: { '--days': (raw) => positiveInt(raw) !== undefined },
  });
  if (!options || options.positionals.length > 0) {
    io.err(SECRETS_USAGE);
    return 2;
  }
  const days =
    positiveInt(lastValue(options, '--days')) ?? DEFAULT_SECRET_REPORT_DAYS;
  try {
    const file = dataFile(SECRET_SCAN_FILE);
    const records: SecretScanRecord[] = [];
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) {
          continue;
        }
        try {
          const r = JSON.parse(line) as Partial<SecretScanRecord>;
          if (
            typeof r.ts === 'string' &&
            typeof r.requestId === 'string' &&
            typeof r.provider === 'string' &&
            typeof r.action === 'string' &&
            Array.isArray(r.findings)
          ) {
            records.push(r as SecretScanRecord);
          }
        } catch {
          // A torn line: skip it.
        }
      }
    }
    const since = new Date(Date.now() - days * 86_400_000);
    for (const line of secretScanLines(
      buildSecretScanReport(records, since),
      days,
    )) {
      io.out(line);
    }
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
