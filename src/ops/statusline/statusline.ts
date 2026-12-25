/**
 * The one line `aipp statusline` prints (Task 116), for the status line of
 * Claude Code or any other tool that shows the output of a command.
 *
 * Pure: everything it says is handed in. The line is plain ASCII, so it
 * reads the same in every terminal encoding.
 */

import { durationText, forecastWindow } from '../subscription/forecast.js';
import { planStopped, type WindowSnapshot } from '../subscription/windows.js';

/** The newest request the gateway served. */
export interface LastRequest {
  provider: string;
  routedModel: string;
}

/** Overflow spend of the current month. */
export interface OverflowState {
  spentUsd: number;
  /** The monthly cap, when one is known. */
  capUsd?: number;
}

/** Everything the line is built from. */
export interface StatusLineInput {
  now: number;
  /** The persisted window readings, all accounts. */
  snapshots: readonly WindowSnapshot[];
  /**
   * Whose windows to show: a provider id. `anthropic` is the Claude
   * subscription (snapshots without a provider are Anthropic's).
   */
  provider: string;
  lastRequest?: LastRequest;
  overflow?: OverflowState;
}

/** The separator between the parts of the line. */
const SEPARATOR = ' | ';

/** From this age on the line says how old its window readings are, ms. */
const OLD_READING_MS = 60 * 60 * 1000;

/** The provider of snapshots that name none. */
export const DEFAULT_STATUS_PROVIDER = 'anthropic';

/** The newest snapshot of a provider's plan, if any. */
export function latestSnapshot(
  snapshots: readonly WindowSnapshot[],
  provider: string,
): WindowSnapshot | undefined {
  let latest: WindowSnapshot | undefined;
  for (const snapshot of snapshots) {
    if ((snapshot.provider ?? DEFAULT_STATUS_PROVIDER) !== provider) {
      continue;
    }
    if (!latest || snapshot.observedAt > latest.observedAt) {
      latest = snapshot;
    }
  }
  return latest;
}

/** The windows of a snapshot as parts of the line. */
function windowParts(snapshot: WindowSnapshot, now: number): string[] {
  const parts: string[] = [];
  for (const reading of snapshot.windows) {
    const forecast = forecastWindow(reading, snapshot.observedAt, now);
    if (forecast.state === 'reset') {
      // The percentage is of a window that is over; leave it out.
      continue;
    }
    const percent = `${Math.round(reading.utilization * 100)}%`;
    const left =
      reading.resetsAt !== undefined
        ? `resets ${durationText(reading.resetsAt - now)}`
        : '';
    let detail = left;
    if (forecast.state === 'runs-out') {
      detail =
        (forecast.exhaustsAt ?? now) <= now
          ? 'may be used up'
          : `out in ~${durationText((forecast.exhaustsAt ?? now) - now)}`;
    } else if (forecast.state === 'exhausted') {
      detail = left ? `used up, ${left}` : 'used up';
    }
    parts.push(`${reading.window} ${percent}${detail ? ` (${detail})` : ''}`);
  }
  return parts;
}

/** A dollar amount: cents up to 100 dollars, whole dollars above. */
function dollars(amount: number): string {
  const text = amount >= 100 ? String(Math.round(amount)) : amount.toFixed(2);
  return '$' + text;
}

/**
 * Build the line: the plan's windows, the model the last request went to,
 * and the overflow spend of the month. Parts without data are left out;
 * with no window reading the line says so.
 */
export function statusLine(input: StatusLineInput): string {
  const parts: string[] = [];
  const snapshot = latestSnapshot(input.snapshots, input.provider);
  const windows = snapshot ? windowParts(snapshot, input.now) : [];
  parts.push(...(windows.length > 0 ? windows : ['windows: no reading']));
  if (snapshot && planStopped(snapshot, input.now)) {
    parts.push('plan stopped');
  }
  const age = snapshot ? input.now - snapshot.observedAt : 0;
  if (windows.length > 0 && age >= OLD_READING_MS) {
    parts.push(`read ${durationText(age)} ago`);
  }
  if (input.lastRequest) {
    const { provider, routedModel } = input.lastRequest;
    parts.push(
      `-> ${provider === input.provider ? routedModel : `${provider}/${routedModel}`}`,
    );
  }
  if (input.overflow) {
    const { spentUsd, capUsd } = input.overflow;
    const cap = capUsd !== undefined ? '/' + dollars(capUsd) : '';
    parts.push(`overflow ${dollars(spentUsd)}${cap} mo`);
  }
  return `aipp ${parts.join(SEPARATOR)}`;
}
