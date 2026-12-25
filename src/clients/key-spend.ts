/**
 * What each local key has used (Task 122): requests and API spend per
 * label and UTC day, kept in `local-key-spend.json`.
 *
 * It is what a key's budget is checked against and what `aipp key list`
 * shows. It follows the budget's rules for what counts as spend
 * (`priceEvent`): subscription traffic is not API spend, and a request
 * whose cost is not known is counted, never booked as $0. One that ended
 * without usage is booked at what was reserved for it (Task 143).
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { restrictToUser } from '../config/security.js';
import { Reservations, costOrHeld } from '../ops/budget/reservations.js';
import { setAside } from '../ops/trackers/damaged.js';
import type { UsageEventSink } from '../lifecycle/event-sinks.js';
import type { CanonicalUsageEvent } from '../lifecycle/usage-event.js';
import type { KeySpendView } from './local-keys.js';

/** The spend file, in the state directory. */
export const LOCAL_KEY_SPEND_FILE = 'local-key-spend.json';

/** Days of history kept: the current month and the one before it. */
export const KEY_SPEND_KEEP_DAYS = 62;

/** How long changes may wait in memory before they are written, ms. */
export const KEY_SPEND_FLUSH_MS = 5000;

/** One label's use on one UTC day. */
export interface KeyDay {
  /** Attempts recorded, whatever they cost. */
  requests: number;
  /** API spend, USD. */
  usd: number;
  /** Attempts billed to a subscription (not API spend). */
  subscription: number;
  /** Attempts whose cost is not known. */
  unpriced: number;
}

/** label -> `YYYY-MM-DD` -> use. */
export type KeySpendDays = Record<string, Record<string, KeyDay>>;

/** The UTC day of a time, `YYYY-MM-DD`. */
export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** The spend file's path under a state directory. */
export function keySpendPath(home: string): string {
  return join(home, LOCAL_KEY_SPEND_FILE);
}

/** The recorded days; empty when there is no file or it is damaged. */
export function readKeySpend(
  home: string,
  onDamaged: (path: string) => void = () => undefined,
): KeySpendDays {
  const path = keySpendPath(home);
  if (!existsSync(path)) {
    return {};
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      days?: unknown;
    } | null;
    const days = raw?.days;
    if (typeof days !== 'object' || days === null || Array.isArray(days)) {
      return {};
    }
    const out: KeySpendDays = {};
    const num = (v: unknown): number =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
    for (const [label, byDay] of Object.entries(days)) {
      if (typeof byDay !== 'object' || byDay === null) {
        continue;
      }
      out[label] = {};
      for (const [day, d] of Object.entries(byDay as Record<string, unknown>)) {
        const v = (d ?? {}) as Partial<KeyDay>;
        out[label][day] = {
          requests: num(v.requests),
          usd: num(v.usd),
          subscription: num(v.subscription),
          unpriced: num(v.unpriced),
        };
      }
    }
    return out;
  } catch {
    onDamaged(path);
    return {};
  }
}

/** A label's use in the UTC day and month of `now`. */
export function keyUse(
  days: KeySpendDays,
  label: string,
  now: number,
): { today: KeyDay; month: KeyDay } {
  const empty = (): KeyDay => ({
    requests: 0,
    usd: 0,
    subscription: 0,
    unpriced: 0,
  });
  const today = utcDay(now);
  const month = empty();
  let day = empty();
  for (const [date, d] of Object.entries(days[label] ?? {})) {
    if (date.slice(0, 7) !== today.slice(0, 7)) {
      continue;
    }
    month.requests += d.requests;
    month.usd += d.usd;
    month.subscription += d.subscription;
    month.unpriced += d.unpriced;
    if (date === today) {
      day = { ...d };
    }
  }
  return { today: day, month };
}

/** What one attempt adds to its key's use. */
export interface KeyCharge {
  /** API spend; undefined when the cost is not known. */
  usd: number | undefined;
  /** Billed to a subscription: counted, not spend. */
  subscription: boolean;
}

/** The running record of what each key used. */
export class LocalKeySpend implements KeySpendView {
  private readonly days: KeySpendDays;
  private readonly reservations = new Reservations();
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly flushMs: number;
  private readonly warn: (message: string) => void;

  constructor(
    private readonly home: string,
    options: { flushMs?: number; warn?: (message: string) => void } = {},
  ) {
    this.flushMs = options.flushMs ?? KEY_SPEND_FLUSH_MS;
    this.warn = options.warn ?? (() => undefined);
    this.days = readKeySpend(home, (path) =>
      this.warn(setAside(path, "The keys' spend starts from $0.")),
    );
  }

  /** Add one attempt to a label's day. */
  record(label: string, charge: KeyCharge, at: number): void {
    const byDay = (this.days[label] ??= {});
    const day = (byDay[utcDay(at)] ??= {
      requests: 0,
      usd: 0,
      subscription: 0,
      unpriced: 0,
    });
    day.requests += 1;
    if (charge.subscription) {
      day.subscription += 1;
    } else if (charge.usd === undefined) {
      day.unpriced += 1;
    } else {
      day.usd += charge.usd;
    }
    this.prune(at);
    this.dirty = true;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, this.flushMs);
      this.timer.unref?.();
    }
  }

  private restricted = false;

  /** Drop days older than {@link KEY_SPEND_KEEP_DAYS}. */
  private prune(now: number): void {
    const oldest = utcDay(now - KEY_SPEND_KEEP_DAYS * 86_400_000);
    for (const [label, byDay] of Object.entries(this.days)) {
      for (const day of Object.keys(byDay)) {
        if (day < oldest) {
          delete byDay[day];
        }
      }
      if (Object.keys(byDay).length === 0) {
        delete this.days[label];
      }
    }
  }

  spent(label: string, now: number): { dailyUsd: number; monthlyUsd: number } {
    const use = keyUse(this.days, label, now);
    // With what its requests in flight are expected to cost (Task 143).
    const held = this.reservations.held(label);
    return {
      dailyUsd: use.today.usd + held,
      monthlyUsd: use.month.usd + held,
    };
  }

  reserve(attemptId: string, label: string, usd: number | undefined): void {
    this.reservations.hold(attemptId, label, usd);
  }

  release(attemptId: string | undefined): number | undefined {
    return this.reservations.release(attemptId);
  }

  /** Write what changed. A failed write is tried again with the next one. */
  flush(): void {
    if (!this.dirty) {
      return;
    }
    try {
      mkdirSync(this.home, { recursive: true });
      const path = keySpendPath(this.home);
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(
        temp,
        `${JSON.stringify({ version: 1, days: this.days })}\n`,
        { mode: 0o600 },
      );
      // Once per run: it blocks for tens of milliseconds on Windows, and this
      // file is written every few seconds. Later copies take the access of
      // the state directory, which the gateway restricts when it starts.
      if (!this.restricted) {
        restrictToUser(this.home, process.platform, true);
        restrictToUser(temp);
        this.restricted = true;
      }
      renameSync(temp, path);
      this.dirty = false;
    } catch (err) {
      this.warn(
        `local keys: the spend file was not written: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Write what is left and stop the timer. */
  close(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.flush();
  }
}

/**
 * The sink that books each finished attempt of a request with a key.
 * Lossless, like the budget's: a dropped event is spend a limit never
 * sees.
 */
export class LocalKeySpendSink implements UsageEventSink {
  readonly name = 'local-key-spend';
  readonly lossless = true;

  constructor(
    private readonly spend: LocalKeySpend,
    /** The cost of an event; undefined when it is not known. */
    private readonly price: (event: CanonicalUsageEvent) => number | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Every attempt ends in exactly one final event: `attempt` for one that
   * was followed by another, `logical_request` for the last. Both are
   * booked, as the budget does.
   */
  onAttemptFinal(event: CanonicalUsageEvent): void {
    this.book(event);
  }

  onLogicalRequestFinal(event: CanonicalUsageEvent): void {
    this.book(event);
  }

  private book(event: CanonicalUsageEvent): void {
    if (!event.clientKey) {
      return;
    }
    const held = this.spend.release(event.attemptId);
    const subscription = event.routing?.credentialClass === 'subscription';
    this.spend.record(
      event.clientKey,
      {
        subscription,
        usd: subscription ? 0 : costOrHeld(event, this.price(event), held),
      },
      this.now(),
    );
  }

  flush(): Promise<void> {
    this.spend.flush();
    return Promise.resolve();
  }
}
