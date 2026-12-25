/**
 * `aipp budget`, `aipp quota` and `aipp balance`: spend, reservations and
 * what each provider account has left.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { loadConfig, redactError } from '../../config/index.js';
import { dataFile } from '../../ops/index.js';
import { existsSync } from 'node:fs';
import { readHistory } from '../../ops/dashboard/data.js';
import { DATA_FILES } from '../../ops/trackers/paths.js';
import {
  cacheHealthLines,
  cacheHealthReports,
  cacheObservation,
} from '../../ops/cache-health/cache-health.js';
import { SqliteLedgerStore } from '../../ops/budget/ledger.js';
import { dailyWindow, hourlyWindow } from '../../ops/budget/index.js';
import { openDb } from '../../ops/sqlite.js';
import {
  balanceReportLines,
  collectBalances,
  type BalanceFetch,
} from '../../ops/balance/balance.js';
import type { Reservation, WindowTotals } from '../../ops/budget/ledger.js';
import { envWithCredentials, providerKeyEnv } from '../../gateway/providers.js';
import { MIN_RETENTION_DAYS } from '../../ops/budget/budget.js';
import { defaultEgressFetch } from '../../net/egress.js';
import { quotaReport } from '../operator.js';
import {
  WINDOWS_FILE,
  readWindowSnapshots,
  windowReportLines,
} from '../../ops/subscription/windows.js';
import { type CliIO, printReport, usd, cliActor } from '../shared.js';
import { parseOptions, lastValue, present, type ValueCheck } from '../args.js';

const BUDGET_USAGE =
  'usage: aipp budget status | aipp budget release <attempt-id> --reason <text> [--actual <usd>]';

/**
 * `aipp quota status` (Task 41): headroom per window after booked spend and
 * open liability, with unresolved (uncertain) calls listed first.
 */
/**
 * The ledger's current windows and open reservations, for the read-only
 * status commands (Task 54.13). A missing ledger means nothing was admitted
 * yet: it reads as empty and is not created.
 */
async function readLedgerStatus(): Promise<{
  totals: WindowTotals;
  open: Reservation[];
}> {
  const file = dataFile('budget.db');
  if (!existsSync(file)) {
    return {
      totals: {
        dailyCommitted: 0,
        dailyLiability: 0,
        hourlyCommitted: 0,
        hourlyLiability: 0,
        monthlyCommitted: 0,
        monthlyLiability: 0,
      },
      open: [],
    };
  }
  const db = openDb(file);
  try {
    const ledger = new SqliteLedgerStore(db);
    const now = Date.now();
    return {
      totals: ledger.totals(dailyWindow(now), hourlyWindow(now)),
      open: await ledger.listOpen(),
    };
  } finally {
    db.close();
  }
}

/**
 * The most history entries `aipp quota status` reads for cache health;
 * it stops earlier at the first entry older than `activeMinutes`.
 */
export const CACHE_HEALTH_HISTORY_REQUESTS = 5000;

export async function cmdQuota(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  if (args[0] !== 'status') {
    io.err('usage: aipp quota status');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const { totals, open } = await readLedgerStatus();
    const code = printReport(
      io,
      quotaReport({ budget: config.budget, totals, open }),
    );
    // Task 67: the subscription plan's own windows, as last read from a
    // subscription response. Informational: they do not change the exit code.
    if (config.subscriptionWindows.enabled) {
      io.out('');
      for (const line of windowReportLines(
        readWindowSnapshots(dataFile(WINDOWS_FILE)),
        config.subscriptionWindows.thresholds,
        Date.now(),
      )) {
        io.out(line);
      }
    }
    // Task 118: whether each recent session still reads its prompt from the
    // cache. Also informational; nothing is printed without cached sessions.
    if (config.cacheHealth.enabled) {
      const now = Date.now();
      const history = await readHistory(
        dataFile(DATA_FILES.history),
        CACHE_HEALTH_HISTORY_REQUESTS,
        {
          dropContent: true,
          since: now - config.cacheHealth.activeMinutes * 60_000,
        },
      );
      const lines = cacheHealthLines(
        cacheHealthReports(
          history.flatMap((entry) => cacheObservation(entry) ?? []),
          config.cacheHealth,
          now,
        ),
        config.cacheHealth,
      );
      if (lines.length > 0) {
        io.out('');
        lines.forEach((line) => io.out(line));
      }
    }
    return code;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/** Providers that never hold prepaid money: local runtimes. */
const NO_ACCOUNT_PROVIDERS = new Set(['ollama']);

/**
 * `aipp balance` (Task 81): money left on each provider account. Live where
 * the provider has a balance endpoint, otherwise estimated from
 * `providers.<id>.prepaid`. Reads only; spends nothing.
 */
export async function cmdBalance(
  io: CliIO,
  file: string,
  // The guarded fetch (Task 142): it follows no redirect with the key.
  fetchFn: BalanceFetch = (url, init) => defaultEgressFetch()(url, init),
): Promise<number> {
  try {
    const { config } = loadConfig(file);
    const providers = config.providers as Record<
      string,
      | {
          enabled?: boolean;
          baseUrl?: string;
          prepaid?: { amountUsd: number; asOf: string };
        }
      | undefined
    >;
    const env = envWithCredentials(process.env, providers, () => undefined);
    // Task 114: providers the configuration defines are accounts too. None
    // has a live balance reader, so their key is never sent from here.
    const keyEnvs = providerKeyEnv(config.providers);
    const ids = Object.keys(keyEnvs).filter((id) => {
      const entry = providers[id];
      if (NO_ACCOUNT_PROVIDERS.has(id) || entry?.enabled === false) {
        return false;
      }
      const keyEnv = keyEnvs[id];
      return Boolean((keyEnv && env[keyEnv]) || entry?.prepaid);
    });
    const ledgerFile = dataFile('budget.db');
    const db = existsSync(ledgerFile) ? openDb(ledgerFile) : undefined;
    try {
      const ledger = db ? new SqliteLedgerStore(db) : undefined;
      const now = new Date();
      const rows = await collectBalances({
        providers: ids,
        keyFor: (id) => {
          const keyEnv = keyEnvs[id];
          // Task 142: with another base URL the key is that server's, not
          // the vendor's whose balance would be asked for.
          if (providers[id]?.baseUrl) {
            return undefined;
          }
          return keyEnv ? env[keyEnv] : undefined;
        },
        prepaidFor: (id) => providers[id]?.prepaid,
        spendSince: (since) => ledger?.spendByProvider(since) ?? {},
        recording: config.budget.enabled,
        // Neither older rows, which are compacted, nor the time before budgets
        // were first on are in the ledger.
        recordsSinceMs: Math.max(
          ledger?.oldestCall() ?? now.getTime(),
          now.getTime() -
            Math.max(config.budget.retentionDays, MIN_RETENTION_DAYS) *
              86_400_000,
        ),
        // The budget's month (Task 146), so that both name the same spend.
        monthStartMs: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
        fetchFn,
      });
      for (const line of balanceReportLines(rows)) {
        io.out(line);
      }
      return 0;
    } finally {
      db?.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp budget status|release` (Task 36). Opens the local spend ledger
 * directly and runs no startup recovery, so it is safe next to a running
 * gateway. Release clears an uncertain reservation's liability and writes an
 * audit row; it is the only way uncertain liability goes away.
 */
export async function cmdBudget(args: string[], io: CliIO): Promise<number> {
  const sub = args[0];
  if (sub !== 'status' && sub !== 'release') {
    io.err(BUDGET_USAGE);
    return 2;
  }
  const id = sub === 'release' ? args[1] : undefined;
  // `status` ignores both options and takes them even with no value;
  // `release` needs the value.
  const check: ValueCheck = sub === 'release' ? present : () => true;
  const options = parseOptions(args.slice(sub === 'release' ? 2 : 1), {
    values: { '--reason': check, '--actual': check },
  });
  if (!options) {
    io.err(BUDGET_USAGE);
    return 2;
  }
  const reason = lastValue(options, '--reason');
  const actual =
    '--actual' in options.values
      ? Number(lastValue(options, '--actual'))
      : undefined;
  if (
    sub === 'release' &&
    (!id ||
      !reason ||
      (actual !== undefined && !(Number.isFinite(actual) && actual >= 0)))
  ) {
    io.err(BUDGET_USAGE);
    return 2;
  }
  try {
    if (sub !== 'release') {
      const { totals: t, open } = await readLedgerStatus();
      io.out('Spend admission is best-effort, not a spend guarantee.');
      io.out(
        `today: booked ${usd(t.dailyCommitted)}  open liability ${usd(t.dailyLiability)}`,
      );
      io.out(
        `this hour: booked ${usd(t.hourlyCommitted)}  open liability ${usd(t.hourlyLiability)}`,
      );
      io.out(
        `this month: booked ${usd(t.monthlyCommitted)}  open liability ${usd(t.monthlyLiability)}`,
      );
      io.out(`open reservations: ${open.length}`);
      for (const r of open) {
        io.out(
          `  ${r.id}  ${r.state}  ${usd(r.liabilityUsd, 6)}  ${r.provider}/${r.model}  ${new Date(r.createdAt).toISOString()}`,
        );
      }
      return 0;
    }
    const db = openDb(dataFile('budget.db'));
    try {
      const ledger = new SqliteLedgerStore(db);
      const released = await ledger.manualRelease(
        id as string,
        {
          reason: reason as string,
          actor: cliActor(),
          ...(actual !== undefined ? { actualUsd: actual } : {}),
        },
        Date.now(),
      );
      io.out(
        `released ${released.id}: liability ${usd(released.liabilityUsd, 6)} cleared` +
          (actual !== undefined ? `, ${usd(actual, 6)} booked` : ''),
      );
      return 0;
    } finally {
      db.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
