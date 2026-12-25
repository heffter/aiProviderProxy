/**
 * Operator reports (Task 41, PRD s16): `aipp doctor`, `aipp quota status`
 * and `aipp policy explain`. Each is a pure function from state to lines, so
 * the CLI commands stay thin and the output is testable. Every report states
 * the limits of what aipp guarantees, and shows unresolved liability first.
 */

import type { Config } from '../config/index.js';
import { outcomeText } from '../routing/session-class.js';
import { findingText } from '../routing/secret-scan.js';
import { checkContentUse } from '../routing/content-use.js';
import { resolveCredential } from '../config/credentials.js';
// The same loopback test the server uses to decide whether a token is needed.
import { isLoopbackHost } from '../config/loader.js';
import type { CredentialRef } from '../config/schema.js';
import { DEFAULT_CREDENTIAL_MODE } from '../gateway/credential-policy.js';
import type {
  BudgetDowngradeState,
  RouteExplanation,
} from '../gateway/server.js';
import {
  ceilingReached,
  overPerRequest,
  type Reservation,
  type WindowTotals,
} from '../ops/budget/ledger.js';
import type { PricingStats } from '../ops/pricing/store.js';
import { PINNING_MODES } from '../routing/session.js';
import { certificateCheck } from '../ops/readiness/readiness.js';
import type { ProviderCheck } from './provider-check.js';
import {
  conformanceLines,
  type ConformanceStatus,
} from '../ops/conformance/index.js';
import { ToolAuthorizer } from '../tools/index.js';
import type { SavingsReport, ShadowReport } from '../ops/savings/report.js';

/** The scope statement every spend-related report carries. */
export const GUARANTEE_SCOPE =
  'Spend admission is best-effort (soft): it admits on estimated liability ' +
  'and is not a spend guarantee. Hard mode is not available. Set a ' +
  'provider-side spending limit as well.';

/** A report: lines to print, and how many need the operator's attention. */
export interface Report {
  lines: string[];
  warnings: number;
}

const usd = (n: number, digits = 4): string => `$${n.toFixed(digits)}`;

/** The model catalogue, as `aipp doctor` and `aipp models status` show it. */
export interface CatalogueStats {
  models: number;
  /** When the newest layer's facts were collected. */
  generatedAt: string;
  ageDays: number;
  /** `models.catalogue.maxAgeDays`. */
  maxAgeDays: number;
  sources: readonly string[];
  /** Layers that were not used, and why. */
  problems: readonly string[];
  /** Models the routing tables name that the catalogue does not hold. */
  unknownNames: readonly string[];
  /**
   * Difficulties whose quality tier no model is rated at (Task 111), as
   * sentences. Absent: not looked at.
   */
  floorGaps?: readonly string[];
}

/** The catalogue lines shared by `aipp doctor` and `aipp models status`. */
export function catalogueLines(
  stats: CatalogueStats,
  warn: (text: string) => void,
): string[] {
  const lines: string[] = [];
  const first = [
    `  model catalogue: ${stats.models} model(s), facts of ${stats.generatedAt.slice(0, 10)} (${stats.ageDays} day(s) old)`,
  ];
  lines.push(...first);
  for (const problem of stats.problems) {
    warn(problem);
  }
  if (stats.ageDays > stats.maxAgeDays) {
    warn(
      `the model catalogue is ${stats.ageDays} days old (limit ${stats.maxAgeDays}): run "aipp models refresh"`,
    );
  }
  if (stats.unknownNames.length > 0) {
    // Not a warning: the source may simply not list a model. The effect is
    // stated so the owner can decide.
    lines.push(
      `  not in the catalogue, so never chosen for a request that needs a capability: ${stats.unknownNames.join(', ')}`,
    );
  }
  for (const gap of stats.floorGaps ?? []) {
    lines.push(`  ${gap}`);
  }
  return lines;
}

/** Everything `aipp doctor` reads besides the config. */
export interface DoctorContext {
  version: string;
  nodeVersion: string;
  platform: string;
  env: NodeJS.ProcessEnv;
  /** Registered provider ids and which are disabled. */
  providers: Array<{ id: string; disabled: boolean }>;
  /** Env var each provider reads its key from (absent: takes no key). */
  keyEnv: Readonly<Record<string, string>>;
  pricing?: PricingStats;
  /** The model catalogue in effect (Task 109). Absent: not looked at. */
  catalogue?: CatalogueStats;
  policyLoaded: boolean;
  /** Why the policy file is not applied (Task 112). */
  policyProblems?: readonly string[];
  /** Parts of the applied policy file that have no effect. */
  policyNotes?: readonly string[];
  /**
   * Private state files other users can read, and how many could not be
   * checked (Task 95). Absent when the caller did not look.
   */
  stateFiles?: { open: readonly string[]; unknown: number };
  /** The time of the report (Task 115). Absent: ages are not shown. */
  now?: Date;
  /** The oldest Node.js this version runs on. Absent: not compared. */
  minNodeVersion?: string;
  /** The configuration file that was read, and how many warnings it gave. */
  configFile?: { path: string; warnings: number };
  /**
   * The proxy's authority certificate (PEM), undefined inside when there
   * is none. Absent: the caller did not look.
   */
  proxyCert?: { certPem?: string };
  /** Rows in the Tokemetry outbox. Absent: no outbox, or not looked at. */
  outbox?: { pending: number; dead: number };
  /**
   * Models in the newest `requests` history entries that the price
   * snapshot has no price for. Absent: not looked at.
   */
  unpricedSeen?: { models: readonly string[]; requests: number };
  /** The live conformance probe (Task 124). Absent: no target configured. */
  conformance?: ConformanceStatus;
  /** The outcome of `--check-providers`. Absent: not asked for. */
  providerChecks?: readonly ProviderCheck[];
}

/** Numeric parts of a version such as `v22.4.0`; missing parts are 0. */
function versionParts(version: string): number[] {
  return version
    .replace(/^v/, '')
    .split('.')
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
}

/** Whether `version` is `minimum` or newer (major.minor.patch). */
export function versionAtLeast(version: string, minimum: string): boolean {
  const a = versionParts(version);
  const b = versionParts(minimum);
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff > 0;
    }
  }
  return true;
}

/** An age in words: hours below two days, days from there. */
function ageText(ms: number): string {
  const hours = Math.max(0, ms) / 3_600_000;
  return hours < 48
    ? `${Math.floor(hours)} h ago`
    : `${Math.floor(hours / 24)} days ago`;
}

/**
 * `aipp doctor`: versions, network exposure, durability, egress guard,
 * credential modes, spend guarantee scope and routing safety settings.
 * Never prints a secret: only whether one is configured.
 */
export function doctorReport(config: Config, ctx: DoctorContext): Report {
  const lines: string[] = [];
  let warnings = 0;
  const warn = (text: string): void => {
    warnings += 1;
    lines.push(`  WARN ${text}`);
  };

  lines.push(`aipp ${ctx.version}  node ${ctx.nodeVersion}  ${ctx.platform}`);
  if (
    ctx.minNodeVersion &&
    !versionAtLeast(ctx.nodeVersion, ctx.minNodeVersion)
  ) {
    warn(
      `Node.js ${ctx.nodeVersion} is older than ${ctx.minNodeVersion}, the oldest this version runs on`,
    );
  }
  if (ctx.configFile) {
    const n = ctx.configFile.warnings;
    lines.push(
      '',
      'Configuration',
      `  ${ctx.configFile.path}: valid${n > 0 ? `, with ${n} warning(s) (printed above this report)` : ''}`,
    );
  }
  lines.push('', 'Network');
  const { host, port, accessToken } = config.server;
  lines.push(`  listening on ${host}:${port}`);
  if (!isLoopbackHost(host) && accessToken === null) {
    warn(
      `${host} is not loopback and no server.accessToken is set: anyone on the network can use your provider keys`,
    );
  } else {
    lines.push(
      `  access token: ${accessToken === null ? 'none (loopback only)' : 'configured'}`,
    );
  }

  const sqlite = config.storage.sqlite;
  lines.push(
    '',
    'Durability',
    `  sqlite synchronous=${sqlite.synchronous} busyTimeoutMs=${sqlite.busyTimeoutMs}`,
  );
  if (sqlite.synchronous === 'normal') {
    warn(
      'synchronous=normal: the last commits (spend reservations, telemetry) can be lost on power failure',
    );
  }

  if (ctx.stateFiles) {
    lines.push('', 'State files');
    const { open, unknown } = ctx.stateFiles;
    if (open.length === 0) {
      lines.push('  private files are readable by you only');
    }
    for (const path of open) {
      warn(
        `${path} is readable by other users; restart the gateway to restrict it, or fix its permissions`,
      );
    }
    if (unknown > 0) {
      warn(`permissions of ${unknown} state file(s) could not be checked`);
    }
  }

  lines.push(
    '',
    'Egress guard',
    '  socket-level SSRF guard: on (private, loopback and link-local destinations refused)',
  );
  const providerEntries = config.providers as Record<
    string,
    | {
        allowPrivateNetwork?: boolean;
        credentialMode?: string;
        credential?: CredentialRef;
        accounts?: Record<string, { credential: CredentialRef }>;
        baseUrl?: string;
      }
    | undefined
  >;
  for (const [id, entry] of Object.entries(providerEntries)) {
    if (entry?.allowPrivateNetwork) {
      warn(`providers.${id}.allowPrivateNetwork is on`);
    }
  }
  if (config.integrations.tokemetry.allowPrivateNetwork) {
    warn('integrations.tokemetry.allowPrivateNetwork is on');
  }
  // The webhook opt-in adds a private origin to the egress allowlist too
  // (Task 54.9).
  if (config.alerts.webhookAllowPrivateNetwork) {
    warn('alerts.webhookAllowPrivateNetwork is on');
  }

  if (config.proxy.enabled && ctx.proxyCert) {
    lines.push('', 'Claude Code proxy');
    const { certPem } = ctx.proxyCert;
    if (certPem === undefined) {
      // Not a problem: the gateway makes one when it first starts.
      lines.push(
        '  no authority certificate yet; the gateway creates it at its first start',
      );
    } else {
      let check: { status: string; detail: string };
      try {
        check = certificateCheck(
          certPem,
          config.server.readiness.certificateWarnDays,
          (ctx.now ?? new Date()).getTime(),
        );
      } catch {
        check = {
          status: 'fail',
          detail:
            'the authority certificate cannot be read: run "aipp proxy init --rotate"',
        };
      }
      if (check.status === 'pass') {
        lines.push(`  ${check.detail}`);
      } else {
        warn(`proxy: ${check.detail}`);
      }
    }
  }

  lines.push('', 'Providers');
  const checked = new Map(
    (ctx.providerChecks ?? []).map((check) => [check.id, check]),
  );
  for (const { id, disabled } of ctx.providers) {
    const entry = providerEntries[id];
    const keyVar = ctx.keyEnv[id];
    let key = 'no key needed';
    if (entry?.credential) {
      // A file reference that cannot be read throws; doctor reports it like
      // any other unresolved reference instead of aborting (Task 54.9).
      let resolved: string | undefined;
      try {
        resolved = resolveCredential(entry.credential, ctx.env);
      } catch {
        resolved = undefined;
      }
      key =
        resolved !== undefined
          ? 'key: credentialRef'
          : 'key: credentialRef UNRESOLVED';
    } else if (keyVar) {
      key = ctx.env[keyVar] ? `key: ${keyVar}` : `no key (${keyVar} unset)`;
    }
    const mode = entry?.credentialMode ?? DEFAULT_CREDENTIAL_MODE;
    lines.push(
      `  ${id.padEnd(11)} ${disabled ? 'disabled' : 'enabled '}  ${key}  credentials=${mode}` +
        (entry?.baseUrl ? `  baseUrl=${entry.baseUrl}` : ''),
    );
    if (key.endsWith('UNRESOLVED')) {
      warn(`providers.${id}.credential resolves to nothing`);
    }
    // Task 129: further keys of the provider.
    for (const [label, account] of Object.entries(entry?.accounts ?? {})) {
      let resolved: string | undefined;
      try {
        resolved = resolveCredential(account.credential, ctx.env);
      } catch {
        resolved = undefined;
      }
      lines.push(
        `    account ${label}: ${resolved ? 'key: credentialRef' : 'key: credentialRef UNRESOLVED'}`,
      );
      if (!resolved) {
        warn(
          `providers.${id}.accounts.${label}.credential resolves to nothing; the gateway does not start`,
        );
      }
      const use = checkContentUse(config.routing.contentUse, {
        provider: id,
        account: label,
        credential: 'configured',
      });
      if (!use.allowed) {
        warn(
          `account ${id}/${label} is never used: routing.contentUse has no no-training record for it (add "account": "${label}" or "*")`,
        );
      }
    }
    const check = checked.get(id);
    if (check?.status === 'ok') {
      lines.push(`    check: ok (${check.detail})`);
    } else if (check?.status === 'failed') {
      warn(`${id} check failed: ${check.detail}`);
    } else if (check && !disabled) {
      lines.push(`    check: not done: ${check.detail}`);
    }
  }
  if (!ctx.providerChecks) {
    lines.push(
      '  (keys are not tried; "aipp doctor --check-providers" asks each provider)',
    );
  }

  const budget = config.budget;
  lines.push('', 'Spend', `  ${GUARANTEE_SCOPE}`);
  if (!budget.enabled) {
    lines.push('  budget: disabled (nothing is admitted or blocked)');
  } else {
    lines.push(
      `  budget: ${budget.monthlyUsd > 0 ? `monthly ${usd(budget.monthlyUsd, 2)}, ` : ''}daily ${usd(budget.dailyUsd, 2)}, hourly ${usd(budget.hourlyUsd, 2)}, per request ${usd(budget.perRequestUsd, 2)}, on breach ${budget.onBreach}`,
    );
  }
  // Prices are fetched only for budgets and cost anomaly detection, the same
  // condition the runtime uses; without either, a missing snapshot is no
  // problem (Task 54.9).
  const pricesUsed =
    budget.useTokemetryPricing &&
    (budget.enabled || (config.anomaly.enabled && config.alerts.enabled));
  if (!ctx.pricing?.fetchedAt) {
    if (pricesUsed) {
      warn(
        'no price snapshot: every model is unpriced, so budgets admit with no liability',
      );
    } else {
      lines.push(
        '  prices: none (not needed: budget and cost anomaly detection are off)',
      );
    }
  } else {
    const fetched = Date.parse(ctx.pricing.fetchedAt);
    const age =
      ctx.now && Number.isFinite(fetched)
        ? `, ${ageText(ctx.now.getTime() - fetched)}`
        : '';
    lines.push(
      `  prices: ${ctx.pricing.knownModels} model(s), fetched ${ctx.pricing.fetchedAt}${age}${ctx.pricing.stale ? ' (expired)' : ''}`,
    );
    if (ctx.pricing.stale) {
      warn('the price snapshot has expired');
    }
    if (ctx.unpricedSeen && ctx.unpricedSeen.models.length > 0) {
      warn(
        `no price for ${ctx.unpricedSeen.models.length} model(s) used in the last ${ctx.unpricedSeen.requests} request(s): ${ctx.unpricedSeen.models.join(', ')}`,
      );
    }
  }
  if (ctx.catalogue) {
    // The summary line first, then its warnings.
    const collected: string[] = [];
    const rest = catalogueLines(ctx.catalogue, (text) => {
      warnings += 1;
      collected.push(`  WARN ${text}`);
    });
    lines.push(rest[0], ...collected, ...rest.slice(1));
  }

  if (ctx.conformance) {
    // Each failing check is a warning here, so its own line is left out.
    const failing: string[] = [];
    const shown = conformanceLines(
      ctx.conformance,
      ctx.now?.getTime(),
      (text) => failing.push(text),
    ).filter((line) => !line.startsWith('    FAIL '));
    lines.push('', 'Conformance probe', ...shown);
    failing.forEach(warn);
  }

  if (ctx.outbox) {
    const { pending, dead } = ctx.outbox;
    lines.push(
      '',
      'Tokemetry',
      `  outbox: ${pending} waiting, ${dead} dead-lettered`,
    );
    if (dead > 0) {
      warn(
        `${dead} usage event(s) could not be delivered to Tokemetry: see "aipp tokemetry dlq", then "aipp tokemetry redrive"`,
      );
    }
    if (pending > config.server.readiness.outboxPendingWarn) {
      warn(
        `${pending} usage event(s) wait for Tokemetry, more than server.readiness.outboxPendingWarn (${config.server.readiness.outboxPendingWarn})`,
      );
    }
  }

  const routing = config.routing;
  lines.push(
    '',
    'Routing',
    `  mode: ${routing.mode}${PINNING_MODES.has(routing.mode) ? ' (sessions pinned)' : ''}`,
    `  provider-bound state: ${routing.continuation.onBoundState}`,
    `  eligibility records: ${routing.eligibility.length} configured + built-ins`,
    `  routing policy file: ${routing.policy.enforce ? (ctx.policyLoaded ? 'enforced' : 'enforce on, but no valid file') : 'not enforced'}`,
  );
  if (routing.policy.enforce && !ctx.policyLoaded) {
    warn('routing.policy.enforce is on but no valid policy file was found');
  }
  // Task 112: tool authorization is experimental; say when it is on, how
  // the policy is chosen, and what in it cannot work as written.
  if (config.tools.enabled) {
    const authorizer = new ToolAuthorizer(config.tools);
    const general = authorizer.selectionFor();
    lines.push(
      '',
      'Tool authorization (experimental)',
      `  active packs: ${general.packs.length > 0 ? general.packs.join(', ') : 'none'}${general.agent ? `; agent entry: ${general.agent}` : ''}`,
    );
    for (const problem of authorizer.configProblems()) {
      warn(problem);
    }
    if (
      Object.keys(config.tools.clients).length > 0 &&
      config.server.localKeys.mode !== 'required'
    ) {
      warn(
        'tools.clients has entries but server.localKeys.mode is not "required": a client that leaves its key out gets the policy of its surface instead',
      );
    }
    if (config.tools.trustClientHeaders) {
      warn(
        'tools.trustClientHeaders is on: a client chooses its own tool policy with the X-Task-Type and X-Agent-Id headers',
      );
    }
  }

  if (routing.policy.enforce) {
    for (const problem of ctx.policyProblems ?? []) {
      warn(`routing policy not applied: ${problem}`);
    }
    for (const note of ctx.policyNotes ?? []) {
      warn(`routing policy: ${note}`);
    }
  }

  lines.push(
    '',
    warnings === 0 ? 'No problems found.' : `${warnings} warning(s).`,
  );
  return { lines, warnings };
}

/** Everything `aipp quota status` reads. */
export interface QuotaContext {
  budget: Config['budget'];
  totals: WindowTotals;
  open: Reservation[];
}

/**
 * `aipp quota status`: headroom per window after booked spend and open
 * liability. Uncertain calls come first: their liability counts against the
 * budget until an operator releases it.
 */
export function quotaReport(ctx: QuotaContext): Report {
  const lines: string[] = [];
  const uncertain = ctx.open.filter((r) => r.state === 'uncertain');
  const inFlight = ctx.open.filter((r) => r.state !== 'uncertain');
  let warnings = 0;

  if (uncertain.length > 0) {
    warnings += 1;
    const held = uncertain.reduce((sum, r) => sum + r.liabilityUsd, 0);
    lines.push(
      `UNRESOLVED: ${uncertain.length} uncertain call(s) hold ${usd(held)} of liability.`,
      '  Each may or may not have been billed. Check the provider, then:',
      '  aipp budget release <id> --reason "<what you found>" [--actual <usd>]',
    );
    for (const r of uncertain) {
      lines.push(
        `  ${r.id}  ${usd(r.liabilityUsd, 6)}  ${r.provider}/${r.model}  since ${new Date(r.updatedAt).toISOString()}`,
      );
    }
    lines.push('');
  }

  lines.push(GUARANTEE_SCOPE);
  const b = ctx.budget;
  if (!b.enabled) {
    lines.push('Budget is disabled: nothing is admitted or blocked.');
  }
  const t = ctx.totals;
  const row = (
    name: string,
    limit: number,
    booked: number,
    liability: number,
  ): string => {
    if (limit <= 0) {
      return `${name.padEnd(9)} no limit  booked ${usd(booked)}  open liability ${usd(liability)}`;
    }
    const headroom = Math.max(0, limit - booked - liability);
    return `${name.padEnd(9)} limit ${usd(limit, 2)}  booked ${usd(booked)}  open liability ${usd(liability)}  headroom ${usd(headroom)}`;
  };
  lines.push(
    row('today', b.dailyUsd, t.dailyCommitted, t.dailyLiability),
    row('this hour', b.hourlyUsd, t.hourlyCommitted, t.hourlyLiability),
    ...(b.monthlyUsd > 0
      ? [row('month', b.monthlyUsd, t.monthlyCommitted, t.monthlyLiability)]
      : []),
    `per request: ceiling ${usd(b.perRequestUsd, 2)} (estimated liability of one hop)`,
    `in flight: ${inFlight.length} reservation(s)`,
  );
  for (const r of inFlight) {
    lines.push(
      `  ${r.id}  ${r.state}  ${usd(r.liabilityUsd, 6)}  ${r.provider}/${r.model}`,
    );
  }
  return { lines, warnings };
}

/** The admission inputs for `aipp policy explain`. */
export interface ExplainAdmission {
  budget: Config['budget'];
  totals?: WindowTotals;
  /** Estimated liability per hop index; undefined when unpriced. */
  liability: Array<number | undefined>;
  /** Per hop index: blocked for want of a price (`refusesUnpriced`). */
  refused?: boolean[];
}

/**
 * `aipp policy explain`: the candidate hops in order, why any is excluded,
 * what each would transform, and the admission math for each.
 */
/**
 * The budget state policy explain decides a downgrade on (Task 58), read
 * from the ledger totals without opening a budget manager: the daily percent
 * the live gateway uses, and a reached ceiling when onBreach is downgrade
 * (hourly first, as at admission).
 */
export function explainBudgetState(
  b: {
    enabled: boolean;
    dailyUsd: number;
    hourlyUsd: number;
    monthlyUsd?: number;
    onBreach: string;
    downgradeTo: string;
  },
  t: WindowTotals | undefined,
): BudgetDowngradeState {
  if (!b.enabled || !t) {
    return { percent: 0 };
  }
  const daily = t.dailyCommitted + t.dailyLiability;
  const percent = b.dailyUsd > 0 ? (daily / b.dailyUsd) * 100 : 0;
  if (b.onBreach !== 'downgrade') {
    return { percent };
  }
  const breachType = ceilingReached(
    t.hourlyCommitted + t.hourlyLiability,
    b.hourlyUsd,
  )
    ? 'hourly'
    : ceilingReached(daily, b.dailyUsd)
      ? 'daily'
      : ceilingReached(
            t.monthlyCommitted + t.monthlyLiability,
            b.monthlyUsd ?? 0,
          )
        ? 'monthly'
        : undefined;
  return breachType
    ? { percent, breach: { model: b.downgradeTo, breachType } }
    : { percent };
}

export function explainReport(
  explanation: RouteExplanation,
  admission: ExplainAdmission,
): Report {
  const lines: string[] = [];
  let warnings = 0;
  lines.push(
    `requested ${explanation.requestedModel}: ${explanation.policy} (${explanation.reason})` +
      (explanation.complexity ? `, complexity ${explanation.complexity}` : ''),
  );
  if (explanation.preset) {
    lines.push(`routing preset: ${explanation.preset}`);
  }
  if (explanation.sessionClass) {
    const c = explanation.sessionClass;
    lines.push(
      `session class: ${c.class} (${c.why}); shadow: ${outcomeText(c.outcome)}` +
        (c.route && c.outcome !== 'same' ? ` (${c.route})` : ''),
    );
  }
  if (explanation.overrides) {
    lines.push(`request overrides: ${explanation.overrides}`);
  }
  if (explanation.pinned) {
    lines.push(
      'pinned: subscription token (no rewrite, no fallback, no retry)',
    );
  }
  if (explanation.downgrade) {
    const d = explanation.downgrade;
    lines.push(`downgrade: ${d.from} -> ${d.to} (${d.reason})`);
  }
  if (explanation.boundState.length > 0) {
    lines.push(
      `provider-bound state: ${explanation.boundState.join(', ')} (policy: ${explanation.continuationPolicy})`,
    );
  }
  const b = admission.budget;
  const t = admission.totals;
  let dispatchable = 0;
  explanation.hops.forEach((hop, i) => {
    const excluded: string[] = [];
    if (hop.eligibility.status !== 'allowed') {
      excluded.push(`eligibility: ${hop.eligibility.reason}`);
    }
    if (hop.continuation.action === 'reject') {
      excluded.push(`continuation: ${hop.continuation.reason}`);
    }
    if (hop.coolingDown) {
      excluded.push('cooling down after repeated failures');
    }
    if (excluded.length === 0) {
      dispatchable += 1;
    }
    lines.push(
      '',
      `${i + 1}. ${hop.role} ${hop.provider}/${hop.model}${hop.account ? ` (account ${hop.account})` : ''}`,
      `   ${hop.native ? 'native' : 'translated'}, credential ${hop.credentialClass}, eligibility ${hop.eligibility.status}`,
      `   transforms: ${hop.transforms.length > 0 ? hop.transforms.join(', ') : 'none'}`,
    );
    if (hop.secretScan) {
      const found = hop.secretScan.findings;
      lines.push(
        `   secret scan: ${hop.secretScan.action}; this request holds ` +
          (found.length > 0 ? findingText(found) : 'no key-shaped text'),
      );
    }
    for (const e of excluded) {
      lines.push(`   EXCLUDED ${e}`);
    }
    const liability = admission.liability[i];
    if (!b.enabled || hop.credentialClass === 'subscription') {
      lines.push(
        `   admission: not applied (${b.enabled ? 'subscription traffic' : 'budget disabled'})`,
      );
    } else if (admission.refused?.[i]) {
      lines.push(
        '   admission: no price is known for this model and budget.unpriced.action is "refuse" -> block',
      );
    } else if (liability === undefined) {
      lines.push('   admission: unpriced model, admitted with no liability');
    } else {
      const reasons: string[] = [];
      if (overPerRequest(liability, b.perRequestUsd)) {
        reasons.push(`over per-request ${usd(b.perRequestUsd, 2)}`);
      }
      if (
        t &&
        ceilingReached(t.dailyCommitted + t.dailyLiability, b.dailyUsd)
      ) {
        reasons.push('daily window full');
      }
      if (
        t &&
        ceilingReached(t.hourlyCommitted + t.hourlyLiability, b.hourlyUsd)
      ) {
        reasons.push('hourly window full');
      }
      if (
        t &&
        ceilingReached(t.monthlyCommitted + t.monthlyLiability, b.monthlyUsd)
      ) {
        reasons.push('monthly window full');
      }
      const verdict =
        reasons.length === 0
          ? 'admit'
          : `breach (${reasons.join(', ')}) -> ${b.onBreach}`;
      lines.push(
        `   admission: liability ${usd(liability, 6)}` +
          (t
            ? `; daily ${usd(t.dailyCommitted + t.dailyLiability)} of ${usd(b.dailyUsd, 2)}, hourly ${usd(t.hourlyCommitted + t.hourlyLiability)} of ${usd(b.hourlyUsd, 2)}` +
              (b.monthlyUsd > 0
                ? `, monthly ${usd(t.monthlyCommitted + t.monthlyLiability)} of ${usd(b.monthlyUsd, 2)}`
                : '')
            : '') +
          ` -> ${verdict}`,
      );
    }
  });
  if (dispatchable === 0) {
    warnings += 1;
    lines.push(
      '',
      'No candidate can be dispatched: the request would be refused.',
    );
  }
  lines.push('', GUARANTEE_SCOPE);
  return { lines, warnings };
}

/** Display options for {@link savingsReport}. */
export interface SavingsDisplay {
  /** The window, in days, the report covers. */
  days: number;
  /** How many sessions to list. */
  top: number;
  /** Whether a price snapshot was available. */
  priced: boolean;
}

/**
 * `aipp savings` (Task 65): naive routing savings, overall and per session.
 * Warns (exit 1) when there is no price snapshot, since then nothing can be
 * priced.
 */
/**
 * Lines for dynamic routing's shadow results (Task 68.3), printed under the
 * savings report.
 */
export function shadowLines(r: ShadowReport): string[] {
  const moved = r.sessions - r.stayed;
  const lines = [
    '',
    `Dynamic routing (shadow): ${r.sessions} decision(s), one per session and model asked for; ${moved} would move.`,
  ];
  for (const [id, n] of Object.entries(r.movedTo).sort((a, b) => b[1] - a[1])) {
    lines.push(`  -> ${id}: ${n}`);
  }
  if (r.subscriptionTokens > 0 || r.subscriptionApiUsd > 0) {
    lines.push(
      `  off the subscription: ${r.subscriptionTokens} token(s) of window use freed ` +
        `(${usd(r.subscriptionListUsd)} at list price) for ${usd(r.subscriptionApiUsd)} of API spend`,
    );
  }
  if (r.apiActualUsd > 0 || r.apiWouldBeUsd > 0) {
    lines.push(
      `  API-key sessions: actual ${usd(r.apiActualUsd)}, would be ${usd(r.apiWouldBeUsd)}, ` +
        `saving ${usd(r.apiActualUsd - r.apiWouldBeUsd)}`,
    );
  }
  if (r.beforePerModel > 0) {
    lines.push(
      `  NOTE: ${r.beforePerModel} decision(s) were logged before 2026-12-26, for the session's first request only;`,
      '  what such a session asked of other models is not in these figures.',
    );
  }
  if (r.unpriced > 0) {
    lines.push(
      `  ${r.unpriced} moved session(s) left out of these sums: not every request has a price`,
    );
  }
  const downshifts = Object.entries(r.downshift.to).sort((a, b) => b[1] - a[1]);
  if (downshifts.length > 0) {
    const share =
      r.downshift.requestedListUsd > 0
        ? ` (${Math.round((r.downshift.targetListUsd / r.downshift.requestedListUsd) * 100)}%)`
        : '';
    lines.push(
      `  downshift on the subscription (Task 72): ${downshifts
        .map(([id, n]) => `${n} -> ${id}`)
        .join(', ')}`,
      `    list price ${usd(r.downshift.requestedListUsd)} as requested, ` +
        `${usd(r.downshift.targetListUsd)} downshifted${share}; a cost-weighted ` +
        'window (aipp window-burn) keeps that share',
    );
  }
  lines.push(
    'Shadow mode moves nothing. The chosen model is assumed to finish the',
    'same work with the same tokens; see docs/dynamic-routing.md.',
  );
  return lines;
}

export function savingsReport(r: SavingsReport, d: SavingsDisplay): Report {
  const lines: string[] = [];
  let warnings = 0;
  if (!d.priced) {
    warnings += 1;
    lines.push(
      'WARNING: no price snapshot. Run the gateway with Tokemetry pricing ' +
        'configured to write pricing-snapshot.json, then retry.',
    );
  }
  const p = r.priced;
  lines.push(
    `Routing savings, last ${d.days} day(s): ${r.considered} successful request(s).`,
    `  priced:        ${p.requests} (${p.switched} served by another model than requested)`,
    `  subscription:  ${r.subscription} (no per-token cost; not in the totals)`,
    `  unpriced:      ${r.unpriced}`,
    `  actual cost:   ${usd(p.actualUsd)}`,
    `  at requested:  ${usd(p.comparisonUsd)}`,
    `  naive saving:  ${usd(p.savingsUsd)}` +
      (p.comparisonUsd > 0
        ? ` (${((p.savingsUsd / p.comparisonUsd) * 100).toFixed(1)}%)`
        : ''),
    'Naive: the requested model is assumed to use the same tokens and to',
    'solve the same tasks. It is an upper bound; see docs/savings.md.',
  );
  if (r.unpricedModels.length > 0) {
    lines.push(`No price for: ${r.unpricedModels.join(', ')}`);
  }
  if (r.sessions.length > 0) {
    lines.push(
      '',
      `Top sessions by saving (${Math.min(d.top, r.sessions.length)} of ${r.sessions.length}):`,
    );
    for (const s of r.sessions.slice(0, d.top)) {
      lines.push(
        `  ${s.sessionId}  ${s.requests} req, ${s.switched} switched, ` +
          `actual ${usd(s.actualUsd)}, saving ${usd(s.savingsUsd)}`,
      );
    }
  }
  return { lines, warnings };
}
