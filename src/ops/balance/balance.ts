/**
 * Provider account balances (Task 81): how much money is left on each API
 * account aipp uses.
 *
 * Two sources, never mixed in one figure:
 *
 * - **live**: the provider's own balance endpoint, read with the configured
 *   key. Only providers with an official, documented endpoint are asked
 *   (DeepSeek `/user/balance`, OpenRouter `/credits`), and only at the
 *   provider's own API host, so a key never travels anywhere else.
 * - **estimate**: an amount the owner entered (`providers.<id>.prepaid`,
 *   amount and date) minus what aipp's budget ledger recorded for that
 *   provider since that date. It cannot see spend made with the same key
 *   outside aipp, and says so.
 *
 * Most providers (OpenAI, Anthropic, Google, Together, Bedrock) publish no
 * balance endpoint for an inference key; see docs/balance.md.
 */

/** Fetch as the balance readers use it; injected for tests. */
export type BalanceFetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{ status: number; text: () => Promise<string> }>;

/** A balance the provider reported. */
export interface LiveBalance {
  /** Money left, in `currency`. */
  available: number;
  /** Money put on the account, when the provider says. */
  total?: number;
  /** Money used, when the provider says. */
  used?: number;
  /** ISO currency code as the provider reports it. */
  currency: string;
  /** Which endpoint the figure came from. */
  source: string;
}

/** A balance reader for one provider. */
interface LiveReader {
  /** The provider's official API host; the key is sent nowhere else. */
  url: string;
  parse: (body: unknown) => LiveBalance | undefined;
}

function num(value: unknown): number | undefined {
  const n =
    typeof value === 'string' ? Number(value) : (value as number | undefined);
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

/**
 * Providers with an official balance endpoint readable by an inference key.
 * DeepSeek: https://api-docs.deepseek.com/api/get-user-balance.
 * OpenRouter: https://openrouter.ai/docs/api-reference/get-credits.
 */
export const LIVE_READERS: Readonly<Record<string, LiveReader>> = {
  deepseek: {
    url: 'https://api.deepseek.com/user/balance',
    parse: (body) => {
      const infos = (body as { balance_infos?: unknown[] }).balance_infos;
      if (!Array.isArray(infos) || infos.length === 0) {
        return undefined;
      }
      // Prefer the USD entry; an account topped up in CNY reports CNY.
      const entry = (infos.find(
        (i) => (i as { currency?: string }).currency === 'USD',
      ) ?? infos[0]) as Record<string, unknown>;
      const available = num(entry.total_balance);
      if (available === undefined) {
        return undefined;
      }
      return {
        available,
        currency: String(entry.currency ?? 'USD'),
        source: 'deepseek /user/balance',
      };
    },
  },
  openrouter: {
    url: 'https://openrouter.ai/api/v1/credits',
    parse: (body) => {
      const data = (body as { data?: Record<string, unknown> }).data;
      const total = num(data?.total_credits);
      const used = num(data?.total_usage);
      if (total === undefined || used === undefined) {
        return undefined;
      }
      return {
        available: Math.round((total - used) * 1e6) / 1e6,
        total,
        used,
        currency: 'USD',
        source: 'openrouter /credits',
      };
    },
  },
};

/**
 * Ask one provider for its balance.
 *
 * @returns The balance, or an error text that never contains the key.
 */
export async function readLiveBalance(
  provider: string,
  key: string,
  fetchFn: BalanceFetch,
  timeoutMs = 10_000,
): Promise<{ balance?: LiveBalance; error?: string }> {
  const reader = LIVE_READERS[provider];
  if (!reader) {
    return { error: 'no balance endpoint' };
  }
  try {
    const res = await fetchFn(reader.url, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      return { error: `HTTP ${res.status}` };
    }
    const balance = reader.parse(JSON.parse(await res.text()) as unknown);
    return balance ? { balance } : { error: 'unreadable reply' };
  } catch (err) {
    return {
      error:
        err instanceof Error && err.name === 'TimeoutError'
          ? 'timed out'
          : 'request failed',
    };
  }
}

/** The owner's record of money put on an account. */
export interface PrepaidEntry {
  amountUsd: number;
  /** ISO date or date-time the amount was true. */
  asOf: string;
}

/** An estimate from a prepaid entry and aipp's recorded spend. */
export interface BalanceEstimate {
  available: number;
  amountUsd: number;
  asOf: string;
  /** Spend aipp recorded for the provider since `asOf`. */
  spentUsd: number;
  /** Liability of calls whose cost is unknown, counted as spent. */
  uncertainUsd: number;
}

/** Remaining money from a prepaid entry, never below zero. */
export function estimateBalance(
  prepaid: PrepaidEntry,
  spend: { spentUsd: number; uncertainUsd: number },
): BalanceEstimate {
  const left = prepaid.amountUsd - spend.spentUsd - spend.uncertainUsd;
  return {
    available: Math.max(0, Math.round(left * 1e6) / 1e6),
    amountUsd: prepaid.amountUsd,
    asOf: prepaid.asOf,
    spentUsd: spend.spentUsd,
    uncertainUsd: spend.uncertainUsd,
  };
}

/** One provider's row in the report. */
export interface BalanceRow {
  provider: string;
  live?: LiveBalance;
  liveError?: string;
  estimate?: BalanceEstimate;
  /**
   * Spend aipp recorded for the provider this UTC month, in USD; undefined
   * when nothing is recorded, as budgets are off (Task 146).
   */
  monthSpentUsd: number | undefined;
  /** Calls since the prepaid date whose cost is not known. */
  unpricedCalls?: number;
  /**
   * The day the records begin, when that is after the prepaid date; `none`
   * without any call on record.
   */
  recordsStart?: string;
}

function money(n: number, currency = 'USD'): string {
  return currency === 'USD'
    ? `$${n.toFixed(2)}`
    : `${n.toFixed(2)} ${currency}`;
}

/** Report lines for `aipp balance`. */
export function balanceReportLines(rows: BalanceRow[]): string[] {
  const lines: string[] = [];
  const width = Math.max(8, ...rows.map((r) => r.provider.length));
  for (const row of rows) {
    const name = row.provider.padEnd(width);
    const month =
      row.monthSpentUsd === undefined
        ? 'aipp records no spend: budgets are off'
        : `aipp this month ${money(row.monthSpentUsd)}`;
    if (row.live) {
      const l = row.live;
      const detail =
        l.total !== undefined && l.used !== undefined
          ? ` (${money(l.total, l.currency)} in, ${money(l.used, l.currency)} used)`
          : '';
      lines.push(
        `${name}  ${money(l.available, l.currency)} left${detail}  live: ${l.source}  ${month}`,
      );
    } else if (row.estimate) {
      const e = row.estimate;
      const uncertain =
        e.uncertainUsd > 0 ? ` + ${money(e.uncertainUsd)} uncertain` : '';
      lines.push(
        `${name}  ~${money(e.available)} left  estimate: ${money(e.amountUsd)} on ${e.asOf} - ${money(e.spentUsd)} via aipp${uncertain}  ${month}`,
      );
      if (row.unpricedCalls) {
        lines.push(
          `${' '.repeat(width)}  at most that: ${row.unpricedCalls} call(s) without a known price are not in it`,
        );
      }
      if (row.recordsStart) {
        lines.push(
          `${' '.repeat(width)}  at most that: ${
            row.recordsStart === 'none'
              ? 'no call is on record yet'
              : `the first call on record is of ${row.recordsStart}`
          }; anything aipp spent before that is not in this sum`,
        );
      }
    } else if (row.monthSpentUsd === undefined) {
      lines.push(
        `${name}  unknown  ${row.liveError ? `live: ${row.liveError}; ` : ''}an estimate needs budget.enabled: ${month}`,
      );
    } else {
      lines.push(
        `${name}  unknown  ${row.liveError ? `live: ${row.liveError}; ` : ''}set providers.${row.provider}.prepaid to estimate  ${month}`,
      );
    }
  }
  if (rows.some((r) => r.estimate)) {
    lines.push(
      '',
      '~ estimates count only spend made through aipp since the prepaid date, while budgets were on.',
    );
  }
  return lines;
}

/** What {@link collectBalances} needs. */
export interface CollectInput {
  /** Provider ids to report, in order. */
  providers: string[];
  /** Each provider's configured key, when it has one. */
  keyFor: (provider: string) => string | undefined;
  /** Each provider's prepaid entry, when the owner set one. */
  prepaidFor: (provider: string) => PrepaidEntry | undefined;
  /** aipp's recorded spend per provider since a time. */
  spendSince: (
    sinceMs: number,
  ) => Record<
    string,
    { spentUsd: number; uncertainUsd: number; unpricedCalls?: number }
  >;
  /** Whether spend is recorded at all: budgets are on. */
  recording: boolean;
  /** When the first call on record was made; undefined without any. */
  recordsSinceMs: number | undefined;
  /** Start of the current UTC month, as the budget counts it, epoch ms. */
  monthStartMs: number;
  fetchFn: BalanceFetch;
}

/**
 * Build the report rows: a live balance where the provider has an endpoint
 * and a key, otherwise an estimate when a prepaid entry exists.
 */
export async function collectBalances(
  input: CollectInput,
): Promise<BalanceRow[]> {
  const month = input.spendSince(input.monthStartMs);
  return Promise.all(
    input.providers.map(async (provider): Promise<BalanceRow> => {
      const row: BalanceRow = {
        provider,
        monthSpentUsd: input.recording
          ? (month[provider]?.spentUsd ?? 0)
          : undefined,
      };
      const key = input.keyFor(provider);
      if (key && LIVE_READERS[provider]) {
        const live = await readLiveBalance(provider, key, input.fetchFn);
        if (live.balance) {
          row.live = live.balance;
          return row;
        }
        row.liveError = live.error;
      }
      const prepaid = input.prepaidFor(provider);
      if (prepaid && input.recording) {
        const since = Date.parse(prepaid.asOf);
        const spend = input.spendSince(since)[provider] ?? {
          spentUsd: 0,
          uncertainUsd: 0,
          unpricedCalls: 0,
        };
        row.estimate = estimateBalance(prepaid, spend);
        row.unpricedCalls = spend.unpricedCalls ?? 0;
        // By day: the prepaid date has no time.
        const day = (ms: number): string =>
          new Date(ms).toISOString().slice(0, 10);
        const first = input.recordsSinceMs;
        if (first === undefined) {
          row.recordsStart = 'none';
        } else if (day(since) < day(first)) {
          row.recordsStart = day(first);
        }
      }
      return row;
    }),
  );
}
