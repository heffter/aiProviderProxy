/**
 * The conformance service (Task 124): plans a run and bounds its cost,
 * probes every configured target, keeps the result, reports what changed,
 * and repeats on a schedule when the owner has switched that on.
 *
 * A run spends API money, a little. Nothing here runs unless it was
 * approved: a scheduled run by `conformance.enabled` and its
 * `maxUsdPerRun`, a run on request by the amount given with it.
 */

import {
  probeBodies,
  probeTarget,
  type ProbeRequest,
  type ProbeResponse,
  type ProbeTraits,
} from './probe.js';
import {
  appendRun,
  compareRuns,
  readConformance,
  type ConformanceChange,
  type ConformanceRun,
  type TargetResult,
} from './store.js';

/** The label the probe's requests are recorded under. */
export const CONFORMANCE_CLIENT_LABEL = 'conformance-probe';

/** How often the schedule looks whether a run is due. */
export const CONFORMANCE_TICK_MS = 15 * 60_000;

/** `conformance` in the configuration. */
export interface ConformanceSettings {
  enabled: boolean;
  intervalHours: number;
  targets: ReadonlyArray<{ model: string; project?: string }>;
  maxUsdPerRun: number;
  maxTokens: number;
  timeoutSeconds: number;
}

/** What a run would probe and what it could cost at most. */
export interface ConformancePlan {
  /** The sum over the targets that would be probed, USD. */
  estimateUsd: number;
  targets: Array<{ model: string; estimateUsd?: number; skipped?: string }>;
}

/** The outcome of asking for a run. */
export type ConformanceOutcome =
  | { ran: false; reason: string; plan: ConformancePlan }
  | {
      ran: true;
      plan: ConformancePlan;
      run: ConformanceRun;
      changes: ConformanceChange[];
    };

/** What `GET /api/conformance` and `aipp doctor` show. */
export interface ConformanceStatus {
  enabled: boolean;
  intervalHours: number;
  maxUsdPerRun: number;
  targets: string[];
  running: boolean;
  lastRun?: ConformanceRun;
  /** How the last run differs from what was seen before it. */
  changes: ConformanceChange[];
  /** When the schedule runs next; absent while it is off or has no target. */
  nextDueAt?: string;
}

export interface ConformanceServiceOptions {
  settings: ConformanceSettings;
  /** The file the runs are kept in. */
  file: string;
  /** The gateway's own request handler. */
  handle: (request: ProbeRequest) => Promise<ProbeResponse>;
  /**
   * The most one Chat Completions body can cost, USD. `null`: the model
   * has no price. `undefined`: the gateway does not know the model.
   */
  estimateUsd: (body: Record<string, unknown>) => number | null | undefined;
  /** What is known of a model that changes how it is asked. */
  traits?: (model: string) => ProbeTraits;
  /** Headers every probe request carries (the gateway token). */
  headers?: Record<string, string>;
  /** Told of every run's changes; there may be none. */
  onChanges?: (changes: ConformanceChange[], run: ConformanceRun) => void;
  warn?: (message: string) => void;
  now?: () => number;
  tickMs?: number;
}

/** A dollar amount this small needs more than cents. */
export function usd(amount: number): string {
  return `$${amount.toFixed(amount < 0.01 ? 6 : 2)}`;
}

/** Status of a run read from the file, for a caller without the service. */
export function statusFromFile(
  settings: ConformanceSettings,
  file: string,
  running = false,
): ConformanceStatus {
  const runs = readConformance(file);
  const lastRun = runs.at(-1);
  const scheduled = settings.enabled && settings.targets.length > 0;
  return {
    enabled: settings.enabled,
    intervalHours: settings.intervalHours,
    maxUsdPerRun: settings.maxUsdPerRun,
    targets: settings.targets.map((t) => t.model),
    running,
    ...(lastRun ? { lastRun } : {}),
    changes: lastRun ? compareRuns(runs.slice(0, -1), lastRun) : [],
    ...(scheduled && lastRun
      ? {
          nextDueAt: new Date(
            Date.parse(lastRun.startedAt) + settings.intervalHours * 3_600_000,
          ).toISOString(),
        }
      : {}),
  };
}

export class ConformanceService {
  private readonly now: () => number;
  private running = false;
  private closing = false;
  /** The run under way, for {@link close}. */
  private current: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** No scheduled attempt before this time, whatever the file says. */
  private notBefore = 0;

  constructor(private readonly options: ConformanceServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  status(): ConformanceStatus {
    return statusFromFile(
      this.options.settings,
      this.options.file,
      this.running,
    );
  }

  /** What a run would do now. Sends nothing. */
  plan(): ConformancePlan {
    const { settings, estimateUsd } = this.options;
    let total = 0;
    const targets = settings.targets.map(({ model }) => {
      const bodies = probeBodies(
        model,
        settings.maxTokens,
        this.options.traits?.(model),
      );
      let sum = 0;
      for (const body of Object.values(bodies)) {
        const cost = estimateUsd(body as Record<string, unknown>);
        if (cost === undefined) {
          return { model, skipped: 'the gateway does not know this model' };
        }
        if (cost === null) {
          return {
            model,
            skipped:
              'no price for this model, so the cost of a probe cannot be bounded',
          };
        }
        sum += cost;
      }
      total += sum;
      return { model, estimateUsd: sum };
    });
    return { estimateUsd: total, targets };
  }

  /**
   * Run every target once, if the estimate is within `approvedUsd`.
   * Requests go one after another: a probe is in no hurry.
   */
  run(
    trigger: ConformanceRun['trigger'],
    approvedUsd: number,
  ): Promise<ConformanceOutcome> {
    const run = this.execute(trigger, approvedUsd);
    if (this.running) {
      this.current = Promise.allSettled([this.current, run]);
    }
    return run;
  }

  private async execute(
    trigger: ConformanceRun['trigger'],
    approvedUsd: number,
  ): Promise<ConformanceOutcome> {
    const { settings } = this.options;
    const plan = this.plan();
    if (this.running) {
      return { ran: false, reason: 'a run is in progress', plan };
    }
    if (settings.targets.length === 0) {
      return {
        ran: false,
        reason: 'no target is configured (conformance.targets)',
        plan,
      };
    }
    if (plan.targets.every((t) => t.skipped !== undefined)) {
      return { ran: false, reason: 'no target can be probed', plan };
    }
    if (!(plan.estimateUsd <= approvedUsd)) {
      return {
        ran: false,
        reason: `the estimate, ${usd(plan.estimateUsd)}, is more than the approved ${usd(approvedUsd)}`,
        plan,
      };
    }
    this.running = true;
    try {
      const startedAt = new Date(this.now()).toISOString();
      const targets: TargetResult[] = [];
      for (const [i, planned] of plan.targets.entries()) {
        if (this.closing) {
          return { ran: false, reason: 'the gateway is stopping', plan };
        }
        if (planned.skipped !== undefined) {
          targets.push({
            model: planned.model,
            skipped: planned.skipped,
            checks: [],
          });
          continue;
        }
        const project = settings.targets[i].project;
        targets.push({
          model: planned.model,
          estimateUsd: planned.estimateUsd,
          checks: await probeTarget({
            model: planned.model,
            maxTokens: settings.maxTokens,
            traits: this.options.traits?.(planned.model),
            timeoutMs: settings.timeoutSeconds * 1000,
            handle: this.options.handle,
            headers: {
              ...this.options.headers,
              ...(project ? { 'x-aipp-project': project } : {}),
            },
            now: this.now,
          }),
        });
      }
      const run: ConformanceRun = {
        startedAt,
        finishedAt: new Date(this.now()).toISOString(),
        trigger,
        estimateUsd: plan.estimateUsd,
        targets,
      };
      const earlier = readConformance(this.options.file);
      const changes = compareRuns(earlier, run);
      try {
        appendRun(this.options.file, run);
      } catch (err) {
        this.options.warn?.(
          `conformance: the run could not be saved: ${String(err)}`,
        );
      }
      this.options.onChanges?.(changes, run);
      return { ran: true, plan, run, changes };
    } finally {
      this.running = false;
    }
  }

  /** When the schedule should run next, in ms; undefined while it is off. */
  private dueAt(): number | undefined {
    const { settings, file } = this.options;
    if (!settings.enabled || settings.targets.length === 0) {
      return undefined;
    }
    const last = readConformance(file).at(-1);
    const afterLast = last
      ? Date.parse(last.startedAt) + settings.intervalHours * 3_600_000
      : 0;
    return Math.max(Number.isFinite(afterLast) ? afterLast : 0, this.notBefore);
  }

  /** Run on the schedule if a run is due. Never throws. */
  async runIfDue(): Promise<ConformanceOutcome | undefined> {
    const due = this.dueAt();
    if (due === undefined || this.now() < due || this.running) {
      return undefined;
    }
    const { settings, warn } = this.options;
    // A run that is refused, or that could not be saved, is not tried
    // again at every tick: once per interval is what was approved.
    this.notBefore = this.now() + settings.intervalHours * 3_600_000;
    try {
      const outcome = await this.run('schedule', settings.maxUsdPerRun);
      if (!outcome.ran) {
        warn?.(
          `conformance: the scheduled run did not start: ${outcome.reason}`,
        );
      }
      return outcome;
    } catch (err) {
      warn?.(`conformance: the scheduled run failed: ${String(err)}`);
      return undefined;
    }
  }

  /** Start looking for due runs. Does nothing while the schedule is off. */
  start(): void {
    if (this.timer || !this.options.settings.enabled) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runIfDue();
    }, this.options.tickMs ?? CONFORMANCE_TICK_MS);
    this.timer.unref?.();
  }

  /**
   * Stop the schedule and start no further target. Resolves when the target
   * being probed is done (Task 143).
   */
  async close(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.closing = true;
    await this.current;
  }
}
