/**
 * Subscription-window awareness (Task 67).
 *
 * Anthropic answers subscription (OAuth) traffic with
 * `anthropic-ratelimit-unified-*` headers that describe the plan's rolling
 * windows: per window (`5h`, `7d`, ...) a `utilization` fraction (0..1), a
 * `reset` time in epoch seconds, a `status` and, for some, a `pace`; plus the
 * overall `status`, the `representative-claim` (the window that binds) and the
 * overage state. Observed on a live response, 2026-12-11.
 *
 * The tracker keeps the latest reading per subscription account, persists it
 * so `aipp quota status` can read it without the gateway, and raises a
 * threshold alert once per window, threshold and reset. It never sends
 * anything anywhere: the readings come from responses the client receives
 * anyway.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { JsonlLog, LatestFile } from '../logfile/jsonl-log.js';
import { forecastText, forecastWindow } from './forecast.js';

/** Header-name prefix of the unified subscription rate-limit headers. */
export const UNIFIED_PREFIX = 'anthropic-ratelimit-unified-';

/** The file, in the aipp data directory, that holds the latest readings. */
export const WINDOWS_FILE = 'subscription-windows.json';

/**
 * The response header naming the subscription's organization. Unlike the
 * OAuth token, which Claude Code refreshes, it stays the same, so readings
 * are filed under it when present.
 */
export const ORGANIZATION_HEADER = 'anthropic-organization-id';

/** A one-way fingerprint of an organization id; the id is never stored. */
export function organizationAccount(organizationId: string): string {
  return createHash('sha256')
    .update(`organization:${organizationId}`)
    .digest('hex')
    .slice(0, 16);
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() === name) {
      const value = Array.isArray(raw) ? raw[0] : raw;
      return value && value.trim() !== '' ? value.trim() : undefined;
    }
  }
  return undefined;
}

/** One window's reading. */
export interface WindowReading {
  /** The window as the headers name it, e.g. `5h` or `7d`. */
  window: string;
  /**
   * The provider's own name for the window when the label is derived, e.g.
   * Codex's `primary` for a window labelled `5h` (Task 47).
   */
  name?: string;
  /** Fraction used, 0..1. */
  utilization: number;
  /** When the window resets, epoch ms. */
  resetsAt?: number;
  /** The window's status, e.g. `allowed` or `rejected`. */
  status?: string;
  /** Whether usage runs ahead of an even pace, e.g. `fast`. */
  pace?: string;
}

/** The latest readings for one subscription account. */
export interface WindowSnapshot {
  /** A one-way fingerprint of the account's credential; never the credential. */
  account: string;
  /**
   * The plan's provider when it is not Anthropic, e.g. `openai` for a
   * ChatGPT-login Codex (Task 47). Absent means `anthropic`.
   */
  provider?: string;
  /** When the response carrying these readings arrived, epoch ms. */
  observedAt: number;
  /** Overall status, e.g. `allowed` or `rejected`. */
  status?: string;
  /** The window that currently binds, e.g. `five_hour`. */
  representativeClaim?: string;
  /** Whether usage past the plan is allowed, e.g. `rejected`. */
  overageStatus?: string;
  windows: WindowReading[];
}

/** A threshold crossing on one window. */
export interface WindowAlert {
  account: string;
  /** As on {@link WindowSnapshot}: absent means `anthropic`. */
  provider?: string;
  window: string;
  /** The crossed threshold, percent. */
  threshold: number;
  /** Fraction used when crossed, 0..1. */
  utilization: number;
  resetsAt?: number;
}

interface WindowsFile {
  snapshots: WindowSnapshot[];
  /** Threshold alerts already raised: `account|window|threshold|resetsAt`. */
  fired: string[];
  /** Credential fingerprint to the organization account it was last seen on. */
  aliases?: Record<string, string>;
}

const WINDOW_FIELDS = ['utilization', 'reset', 'status', 'pace'] as const;
type WindowField = (typeof WINDOW_FIELDS)[number];

function finite(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parse the unified headers of one response. Returns undefined when the
 * response carries no window utilization (an API-key response, or an
 * upstream that does not send them).
 *
 * @param headers Response headers; names are matched case-insensitively.
 * @param account The account fingerprint to file the readings under.
 * @param now Arrival time, epoch ms.
 */
export function parseUnifiedHeaders(
  headers: Record<string, string | string[] | undefined>,
  account: string,
  now: number,
): WindowSnapshot | undefined {
  const unified = new Map<string, string>();
  for (const [name, raw] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!lower.startsWith(UNIFIED_PREFIX) || raw === undefined) {
      continue;
    }
    unified.set(
      lower.slice(UNIFIED_PREFIX.length),
      Array.isArray(raw) ? (raw[0] ?? '') : raw,
    );
  }
  // Window fields are `<window>-<field>`; a window counts only when it has a
  // utilization, so `overage-status` is never mistaken for a window.
  const fields = new Map<string, Partial<Record<WindowField, string>>>();
  for (const [key, value] of unified) {
    const field = WINDOW_FIELDS.find((f) => key.endsWith(`-${f}`));
    if (!field) {
      continue;
    }
    const window = key.slice(0, -(field.length + 1));
    fields.set(window, { ...fields.get(window), [field]: value });
  }
  const windows: WindowReading[] = [];
  for (const [window, f] of fields) {
    const utilization = finite(f.utilization);
    if (utilization === undefined) {
      continue;
    }
    const reset = finite(f.reset);
    windows.push({
      window,
      utilization: Math.max(0, utilization),
      ...(reset !== undefined ? { resetsAt: reset * 1000 } : {}),
      ...(f.status ? { status: f.status } : {}),
      ...(f.pace ? { pace: f.pace } : {}),
    });
  }
  if (windows.length === 0) {
    return undefined;
  }
  windows.sort((a, b) => a.window.localeCompare(b.window));
  const status = unified.get('status');
  const claim = unified.get('representative-claim');
  const overage = unified.get('overage-status');
  return {
    account,
    observedAt: now,
    ...(status ? { status } : {}),
    ...(claim ? { representativeClaim: claim } : {}),
    ...(overage ? { overageStatus: overage } : {}),
    windows,
  };
}

/** Keep only the string-to-string entries of a hand-editable record. */
function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    ),
  );
}

function readFile(file: string): WindowsFile {
  if (!existsSync(file)) {
    return { snapshots: [], fired: [] };
  }
  try {
    const parsed = JSON.parse(
      readFileSync(file, 'utf8'),
    ) as Partial<WindowsFile>;
    return {
      snapshots: Array.isArray(parsed.snapshots) ? parsed.snapshots : [],
      fired: Array.isArray(parsed.fired) ? parsed.fired : [],
      aliases: stringRecord(parsed.aliases),
    };
  } catch {
    // A torn or hand-edited file is not worth failing a status command over.
    return { snapshots: [], fired: [] };
  }
}

/** The persisted readings, newest observation first. */
export function readWindowSnapshots(file: string): WindowSnapshot[] {
  return [...readFile(file).snapshots].sort(
    (a, b) => b.observedAt - a.observedAt,
  );
}

/** Options for {@link SubscriptionWindowTracker}. */
export interface WindowTrackerOptions {
  /** Where to persist the readings; omitted keeps them in memory only. */
  file?: string;
  /** Alert thresholds, percent (e.g. 80 and 95). */
  thresholds: readonly number[];
  /**
   * Per-provider overrides of `thresholds`, keyed like
   * {@link WindowSnapshot.provider} (`anthropic` when absent).
   */
  providerThresholds?: Readonly<Record<string, readonly number[]>>;
  now?: () => number;
  /** Called once per window, threshold and reset when it is crossed. */
  onThreshold?: (alert: WindowAlert) => void;
  /** Called with every recorded snapshot, e.g. the Tokemetry push (67.3). */
  onSnapshot?: (snapshot: WindowSnapshot) => void;
  /**
   * The least time between two writes of unchanged readings, ms. A change in
   * any window's utilization, status or reset is written at once.
   */
  writeIntervalMs?: number;
  /**
   * Window-burn log (Task 72): one JSON line per change of a window's
   * utilization or reset, so `aipp window-burn` can relate window use to the
   * requests in between. Omitted: not logged.
   */
  burnLog?: string;
  /**
   * Time a change waits in memory before the readings file and the burn
   * log are written, ms (Task 113). Several changes in that time cost one
   * write of the readings file.
   */
  flushIntervalMs?: number;
}

/** One line of the window-burn log. */
export interface BurnReading {
  /** Whose plan; absent for Anthropic's, and in lines before Task 146. */
  provider?: string;
  ts: number;
  account: string;
  window: string;
  utilization: number;
  resetsAt?: number;
}

/** The file, in the aipp data directory, that holds the window-burn log. */
export const BURN_FILE = 'window-burn.jsonl';

/** Keeps the latest subscription-window readings and raises threshold alerts. */
export class SubscriptionWindowTracker {
  private readonly snapshotsByAccount = new Map<string, WindowSnapshot>();
  private readonly fired: Set<string>;
  private readonly aliases = new Map<string, string>();
  private readonly now: () => number;
  private lastWrite = 0;
  private lastWritten = '';
  private readonly readingsFile: LatestFile | undefined;
  /** The window-burn log, for retention (Task 113); unset when not logged. */
  readonly burnLog: JsonlLog | undefined;

  constructor(private readonly options: WindowTrackerOptions) {
    this.now = options.now ?? Date.now;
    const flush =
      options.flushIntervalMs !== undefined
        ? { flushIntervalMs: options.flushIntervalMs }
        : {};
    this.readingsFile = options.file
      ? new LatestFile({ file: options.file, ...flush })
      : undefined;
    this.burnLog = options.burnLog
      ? new JsonlLog({ file: options.burnLog, ...flush })
      : undefined;
    const saved = options.file
      ? readFile(options.file)
      : { snapshots: [], fired: [] };
    for (const s of saved.snapshots) {
      this.snapshotsByAccount.set(s.account, s);
    }
    // Remembered across restarts, so a restart at 85% does not raise the
    // 80% alert a second time for the same window.
    this.fired = new Set(saved.fired);
    for (const [credential, account] of Object.entries(saved.aliases ?? {})) {
      this.aliases.set(credential, account);
    }
  }

  /**
   * Record the readings of one response. Never throws: a malformed header or
   * an unwritable file must not fail the request that carried it.
   *
   * @returns The parsed snapshot, or undefined when the response had none.
   */
  observe(
    headers: Record<string, string | string[] | undefined>,
    credentialAccount: string,
  ): WindowSnapshot | undefined {
    try {
      const now = this.now();
      // File under the organization when the response names one, so a
      // refreshed token does not start a second set of readings and alerts.
      const organization = headerValue(headers, ORGANIZATION_HEADER);
      const account = organization
        ? organizationAccount(organization)
        : credentialAccount;
      const snapshot = parseUnifiedHeaders(headers, account, now);
      if (!snapshot) {
        return undefined;
      }
      if (account !== credentialAccount) {
        this.aliases.set(credentialAccount, account);
      }
      this.record(snapshot, now);
      return snapshot;
    } catch {
      return undefined;
    }
  }

  /**
   * Record a snapshot parsed elsewhere, such as Codex's plan headers (Task
   * 47). Never throws.
   */
  observeSnapshot(snapshot: WindowSnapshot): void {
    try {
      this.record(snapshot, this.now());
    } catch {
      // An unwritable file must not fail the request that carried it.
    }
  }

  private record(snapshot: WindowSnapshot, now: number): void {
    this.logBurn(this.snapshotsByAccount.get(snapshot.account), snapshot);
    this.snapshotsByAccount.set(snapshot.account, snapshot);
    this.checkThresholds(snapshot, now);
    this.persist(now);
    try {
      this.options.onSnapshot?.(snapshot);
    } catch {
      // A listener never fails the request that carried the readings.
    }
  }

  /** Append the windows whose utilization or reset changed (Task 72). */
  private logBurn(
    before: WindowSnapshot | undefined,
    after: WindowSnapshot,
  ): void {
    const log = this.burnLog;
    if (!log) {
      return;
    }
    const lines: string[] = [];
    for (const w of after.windows) {
      const old = before?.windows.find((b) => b.window === w.window);
      if (
        old &&
        old.utilization === w.utilization &&
        old.resetsAt === w.resetsAt
      ) {
        continue;
      }
      const reading: BurnReading = {
        ...(after.provider ? { provider: after.provider } : {}),
        ts: after.observedAt,
        account: after.account,
        window: w.window,
        utilization: w.utilization,
        ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      };
      lines.push(JSON.stringify(reading));
    }
    for (const line of lines) {
      log.appendLine(line);
    }
  }

  /**
   * Write the readings and burn lines accepted so far (shutdown, tests).
   * Never rejects.
   */
  async flush(): Promise<void> {
    await Promise.all([this.readingsFile?.flush(), this.burnLog?.flush()]);
  }

  /**
   * The latest readings for the subscription a credential belongs to: its
   * organization's when a response has named one, else the credential's own.
   */
  snapshotFor(credentialAccount: string): WindowSnapshot | undefined {
    const account = this.aliases.get(credentialAccount) ?? credentialAccount;
    return this.snapshotsByAccount.get(account);
  }

  /** The latest readings, newest observation first. */
  snapshots(): WindowSnapshot[] {
    return [...this.snapshotsByAccount.values()].sort(
      (a, b) => b.observedAt - a.observedAt,
    );
  }

  private checkThresholds(snapshot: WindowSnapshot, now: number): void {
    // Forget alerts for windows that have since reset.
    for (const key of this.fired) {
      const resetsAt = Number(key.split('|')[3]);
      if (resetsAt > 0 && resetsAt <= now) {
        this.fired.delete(key);
      }
    }
    const thresholds = [
      ...(this.options.providerThresholds?.[snapshot.provider ?? 'anthropic'] ??
        this.options.thresholds),
    ].sort((a, b) => b - a);
    for (const w of snapshot.windows) {
      // Only the highest crossed threshold alerts; the lower ones are marked
      // so that a first reading at 96% raises one alert, not two.
      const crossed = thresholds.filter((t) => w.utilization * 100 >= t);
      let alerted = false;
      for (const threshold of crossed) {
        const key = [
          snapshot.account,
          w.window,
          threshold,
          w.resetsAt ?? 0,
        ].join('|');
        if (this.fired.has(key)) {
          alerted = true;
          continue;
        }
        this.fired.add(key);
        if (!alerted) {
          alerted = true;
          this.options.onThreshold?.({
            account: snapshot.account,
            ...(snapshot.provider ? { provider: snapshot.provider } : {}),
            window: w.window,
            threshold,
            utilization: w.utilization,
            ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
          });
        }
      }
    }
  }

  private persist(now: number): void {
    const file = this.readingsFile;
    if (!file) {
      return;
    }
    const snapshots = this.snapshots();
    const fired = [...this.fired].sort();
    // Compare without the arrival times, so a steady state is not rewritten
    // on every response.
    const aliases = Object.fromEntries(
      [...this.aliases].sort(([a], [b]) => a.localeCompare(b)),
    );
    const content = JSON.stringify({
      windows: snapshots.map((s) => ({ ...s, observedAt: 0 })),
      fired,
      aliases,
    });
    const interval = this.options.writeIntervalMs ?? 60_000;
    if (content === this.lastWritten && now - this.lastWrite < interval) {
      return;
    }
    const body: WindowsFile = { snapshots, fired, aliases };
    // Written atomically and off the event loop (Task 113): this ran as a
    // synchronous write and rename on every change of a window.
    file.set(`${JSON.stringify(body, null, 2)}\n`);
    this.lastWrite = now;
    this.lastWritten = content;
  }
}

/** The windows a subscription plan is known to have. */
export const EXPECTED_WINDOWS: readonly string[] = ['5h', '7d'];

/** Percent with no decimals, for display. */
function pct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

/** Describe how long until `resetsAt`, e.g. `in 3h 20m`. */
export function untilReset(resetsAt: number | undefined, now: number): string {
  if (resetsAt === undefined) {
    return 'reset unknown';
  }
  const mins = Math.max(0, Math.round((resetsAt - now) / 60_000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  const parts = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  return `resets in ${parts}`;
}

/**
 * Report lines for `aipp quota status`.
 *
 * @param snapshots The persisted readings.
 * @param thresholds Alert thresholds, percent; a window at or past the lowest
 *   is marked.
 * @param now Current time, epoch ms.
 */
export function windowReportLines(
  snapshots: readonly WindowSnapshot[],
  thresholds: readonly number[],
  now: number,
): string[] {
  if (snapshots.length === 0) {
    return [
      'Subscription windows: no reading yet (one arrives with the next',
      '  subscription request through the gateway).',
    ];
  }
  const warnAt = Math.min(...thresholds);
  const lines = ['Subscription windows:'];
  for (const s of snapshots) {
    const age = Math.round((now - s.observedAt) / 60_000);
    lines.push(
      `  account ${s.account.slice(0, 8)}  status ${s.status ?? 'unknown'}` +
        (s.representativeClaim ? `  binding ${s.representativeClaim}` : '') +
        `  (read ${age} min ago)`,
    );
    for (const w of s.windows) {
      // Task 116: where the window is heading, after the reading itself.
      const forecast = forecastWindow(w, s.observedAt, now);
      // The rest is about a window that is over (Task 146).
      const over = forecast.state === 'reset';
      const mark = !over && w.utilization * 100 >= warnAt ? '  <-- high' : '';
      const heading = forecastText(forecast, now);
      lines.push(
        `    ${w.window.padEnd(4)} ${pct(w.utilization).padStart(4)}  ` +
          (over
            ? heading
            : untilReset(w.resetsAt, now) + (heading ? `  ${heading}` : '')) +
          (w.pace && !over ? `  pace ${w.pace}` : '') +
          (w.status && w.status !== 'allowed' && !over ? `  ${w.status}` : '') +
          mark,
      );
    }
    // A plan does not always report every window (Anthropic has sent only
    // the 7-day one since 2026-12-12). Say so, or the absence reads as 0%.
    for (const expected of EXPECTED_WINDOWS) {
      if (!s.windows.some((w) => w.window === expected)) {
        lines.push(
          `    ${expected.padEnd(4)}    -  not in the provider's last response`,
        );
      }
    }
  }
  if (
    lines.some((line) => line.includes('at reset') || line.includes('runs out'))
  ) {
    lines.push('  Forecasts are estimates from the use so far in each window.');
  }
  return lines;
}

/**
 * Whether a plan refused its last request for a reason no window shows, such as
 * used-up credits (Task 146). Not after one of its windows has reset: what the
 * reading says may be over.
 */
export function planStopped(snapshot: WindowSnapshot, now: number): boolean {
  return (
    snapshot.status === 'rejected' &&
    snapshot.windows.every(
      (w) =>
        w.status !== 'rejected' &&
        forecastWindow(w, snapshot.observedAt, now).state !== 'reset',
    )
  );
}
