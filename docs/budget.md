# Budgets and cost estimates

aipp can enforce spend ceilings (`budget`) and alert on cost anomalies
(`anomaly`, `alerts`). Both need a price per token. Tokemetry is the pricing
authority ([D-013](architecture/decisions/D-013-pricing-authority.md)). aipp
keeps a local, versioned snapshot of Tokemetry's current rate cards and uses
it only to estimate cost for these decisions (Task 25). Tokemetry reprices
every exported event itself.

## Configuration

```jsonc
{
  "budget": {
    "enabled": true,
    "dailyUsd": 50,
    "hourlyUsd": 10,
    "perRequestUsd": 2,
    // Ceiling for the UTC calendar month; 0 (the default) means none.
    "monthlyUsd": 60,
    "onBreach": "block",
    // Fetch prices from Tokemetry (default true), refreshed every hour.
    "useTokemetryPricing": true,
    "pricingTtlMinutes": 60,
  },
  "integrations": {
    "tokemetry": {
      "enabled": true,
      "baseUrl": "http://127.0.0.1:8787",
      "allowPrivateNetwork": true,
      // The token needs the query:read scope for pricing (and ingest scopes
      // for export).
      "credential": { "type": "env", "name": "TOKEMETRY_TOKEN" },
    },
  },
}
```

The snapshot is fetched only when budgets or anomaly alerts are on. It needs
`integrations.tokemetry.baseUrl` and a credential. A loopback Tokemetry also
needs `allowPrivateNetwork`, because every outbound call goes through the
egress guard.

## How the snapshot works

- aipp fetches `GET <baseUrl>/api/v2/pricing?active_on=<today>` with the bearer
  token. From the rate cards it keeps the base price for each model: USD,
  realtime mode, no region, service tier or context bracket.
- It saves the result to `~/.aiproviderproxy/pricing-snapshot.json`, so a
  restart has prices at once.
- When the snapshot expires (`pricingTtlMinutes`), it is refreshed in the
  background. A failed refresh keeps the previous snapshot and records the
  error, and the next try waits 5 seconds, doubling per failure up to 5
  minutes (Task 54.11); before, an unreachable Tokemetry meant a fetch and a
  warning for every request. No request ever waits for pricing.
- Prices per category are input, output, cache read, and the two Anthropic
  cache-write tiers.
  - Anthropic reports input excluding the cache, so the categories add up.
  - OpenAI-format providers report cached tokens inside the prompt count, so
    fresh input is the prompt minus the cache reads.
  - Advisor sub-inferences are priced at the advisor model.

## Unpriced is not free

There is no built-in price table, so a model can be missing from the
snapshot: a new model, a preview, a model of a provider Tokemetry has no
rate cards for. Until Task 102 such a model reserved nothing at admission and
booked nothing afterwards, so its traffic passed every ceiling unseen. Now it
is priced at a fallback (`budget.unpriced`):

1. A provider in `freeProviders` (default `["ollama"]`, a local runtime)
   costs nothing.
2. Otherwise `inputUsdPerMTok` and `outputUsdPerMTok`, when both are set.
3. Otherwise the highest input price and the highest output price the
   snapshot has for the same provider. This leans high on purpose: an
   unknown model is more often a new flagship than a cheap one.
4. A cache category the snapshot has no price for is priced from the input
   price: cache reads at `cacheReadMultiplier` (default 1, the price of fresh
   input), 5-minute cache writes at `cacheWriteShortMultiplier` (1.25) and
   1-hour writes at `cacheWriteLongMultiplier` (2). These are Anthropic's
   ratios for writes; the read default is deliberately not the discount.

The same price is used for the admission estimate, the booked spend, the
overflow cap and the per-provider limits.

`budget.unpriced.action` decides whether such a hop is sent at all:

- `fallback` (the default) sends it and books it at the fallback price.
- `refuse` does not send a hop whose model has no price of its own while
  budgets are enabled: HTTP 429 with code `budget_exceeded` and a message
  naming the model and the setting. Free providers are still sent.

The budget status counts, for the current UTC month:

- `fallbackPricedEvents`: events booked at a fallback price. Their spend is
  an upper estimate, not a bill.
- `unpricedEvents`: events with nothing to fall back on (no snapshot at all,
  or a provider the snapshot has no complete price for, and no configured
  rate). These are not added to spend and never booked as $0. Anomaly
  detection skips them.

Both counts are kept in `budget.db` per day, so they survive a restart and
add up across processes. A rising `fallbackPricedEvents` means a model needs
a rate card in Tokemetry.

Two other cases are kept out of spend:

- Unknown usage (Task 32) is counted as `uncertainEvents`.
- Traffic on a Claude subscription (Task 33) is counted as
  `subscriptionEvents`. Its API-price equivalent is kept apart as
  `subscriptionEquivalentUsd`, because it is not API spend.

The budget status includes `pricing`: `knownModels`, `fetchedAt`, `expiresAt`,
`stale` and the last refresh error.

## Spend admission (Task 36)

Budgets apply to all three surfaces (`/v1/messages`, `/v1/responses` and
`/v1/chat/completions`), and to every hop of a request: retries, account
rotations and fallbacks. Admission is **best-effort, not a spend guarantee**:
it works from estimated liability.

How it works:

1. Immediately before a hop is sent, aipp estimates its worst-case cost.
   - Input: the request text at `budget.admission.charsPerToken` (default 3,
     deliberately high). The same setting estimates the output of a stream cut
     off before its final usage, even with budgets off (see
     `architecture/streaming.md`). Each image or document adds `imageTokens`
     (default 1600).
   - Output: the request's own maximum (`max_tokens`, `max_output_tokens` or
     `max_completion_tokens`), else `defaultMaxOutputTokens` (default 4096).
   - The estimate is priced from the Tokemetry snapshot, or at the fallback
     price for a model the snapshot does not know (see "Unpriced is not
     free"). Only a model with nothing to fall back on is admitted with no
     liability.
   - A request that marks content with `cache_control` is estimated as a
     cache write: its whole input at the 5-minute write price, or the 1-hour
     price when any marker asks for `"ttl": "1h"` (Task 102). A cache write
     costs 1.25 to 2 times fresh input, so the estimate before was too low
     for exactly the large prompts that are cached.
2. In one `BEGIN IMMEDIATE` transaction, aipp reads this hour's, today's and
   this month's booked spend plus the liability of open reservations. If nothing is
   breached, it inserts the hop's reservation with its dispatch intent.
   - A request whose own estimate exceeds `perRequestUsd` is a per-request
     breach.
   - A window is breached once booked spend plus open liability reaches its
     ceiling. At most one admission crosses a ceiling, even with concurrent
     requests.
   - A ceiling of `0` means no ceiling for that window or for one request
     (Task 60.1). Before, `0` breached every admission.
   - The windows are checked in the order hourly, daily, monthly, and the
     first one reached is the breach reported.
   - The month is the UTC calendar month (Task 75.1). Its total is summed
     from the ledger's daily keys, so it survives compaction, which keeps
     each day's total.
3. On a breach, `onBreach` decides what happens:
   - `block` (the default, OD-6): HTTP 429 with code `budget_exceeded`, and
     nothing is sent;
   - `downgrade`: while the hourly, daily or monthly ceiling is reached, a
     request is routed to `downgradeTo` instead of its model (Task 60.2;
     on `/v1/responses` and `/v1/chat/completions` too since Task 108).
     The response carries `x-aipp-downgraded`, `x-aipp-original-model` and
     `x-aipp-downgrade-reason`. A policy rule with `neverDowngrade` keeps
     its model, and `routing.downgrade` (the percent-threshold downgrade)
     takes precedence. On `/v1/responses` a cheaper model that cannot
     serve the request (hosted tools, reasoning state bound to another
     provider, no translation) is not used: the request keeps its model;
   - `warn` and `alert`: the request is admitted unchanged. The breach is
     reported only as a breach alert, which needs `alerts.enabled`.
4. When the hop's usage event arrives, the reservation is settled:
   - known usage books the actual cost and drops the liability;
   - a complete upstream error (status and body received, for example a 429
     or 500) generated nothing. It is recorded as zero tokens with provenance
     `estimated`, and its liability is dropped (owner decision Q12). Otherwise
     a burst of rate limits would hold the hourly window with spend that never
     happened;
   - a hop that provably never reached the provider (connection refused, name
     lookup failure, connect timeout, TLS certificate failure, or an egress
     guard refusal) cannot have been billed. It is recorded as a known zero
     and its liability is dropped (Task 60.3). Before, every failed connect
     during a provider outage held one hop of liability, until the window
     filled and `block` refused healthy traffic too;
   - unknown usage (a connection that broke after the request was written,
     or a stream cut off before its final usage report) becomes `uncertain`
     and **keeps** its liability. It is never released as $0.

Further rules:

- If the database stays locked past `storage.sqlite.busyTimeoutMs`, the
  request gets an overload response and is not sent. That is 529
  `overloaded_error` on Messages, and 503 with code `ledger_busy` on Responses
  and Chat.
- After a crash or kill, reservations still waiting to be sent are released.
  Those that may have been sent become `uncertain`. The status reports both as
  `recoveredAtStart`.
- Only a dead process's reservations are recovered (Task 57). Each process
  registers a boot in `budget.db` and renews its heartbeat every 30 seconds;
  reservations carry the boot that admitted them. Recovery runs at start and
  on every heartbeat, and touches only rows of boots whose heartbeat is over
  2 minutes old (a graceful shutdown marks its boot dead at once) and rows
  from before Task 57. A second process on the same `budget.db`, or an old
  process still draining during a restart, keeps its in-flight requests.
- Every process sees the others' spend (Task 102). Admission always read
  the ledger itself. The cached totals behind the budget status, the
  breach downgrade and `check()` are now re-read whenever another process
  has written to `budget.db` (SQLite's `data_version`); before, they were
  refreshed only when the hour changed.
- Subscription traffic is not admitted, because it is not API spend.
- Spend events are not dropped by the queue: the budget sink's queue has no
  limit. A ledger write that finds the database busy is retried five times,
  from 100 ms and doubling (`busyRetries`, `busyRetryDelayMs` on the manager;
  Task 54.5). A write that still fails is logged by the event registry and its
  spend is not booked; a reservation it should have settled keeps its
  liability until a restart marks it uncertain (`aipp budget release`).

### Releasing uncertain liability

```bash
aipp budget status
aipp budget release <attempt-id> --reason "provider dashboard shows $0.02" --actual 0.02
```

`release` works only on an `uncertain` reservation. It needs a reason, and it
writes an audit row (`ledger_adjustments`) with the reason and the operator.
`--actual` books what the provider really charged. The command opens the
ledger directly and is safe to run next to a running gateway.

### Alerts (Task 51)

With `budget.enabled` and `alerts.enabled` both on, the budget raises alerts.
The anomaly detector does not need to be on. There are two kinds:

- **Threshold.** One alert per entry in `budget.alertThresholds` (default
  50, 80 and 95), the first time the day's booked spend plus open liability
  reaches that percent of `dailyUsd`. Each fires once per day, including
  while another ceiling is breached. An alert the alert manager suppressed
  (its cooldown, or alerts turned off) stays due and is sent on a later
  event, so a threshold crossed just after midnight is not lost (Task 54.12). Liability counts, so an alert can fire at
  admission, before the call has cost anything. 95% and above is critical,
  80% a warning, and the rest info.
- **Breach.** When an admission hits a ceiling (`daily`, `hourly` or
  `per-request`), whatever `onBreach` then does. Breach alerts are critical.
  The alert manager's `cooldownMs` stops repeats, so one alert covers a burst
  of refused requests.

Alerts are stored locally (`aipp alerts recent`) and go to `alerts.webhookUrl`
when one is set. An alert failure never affects admission or settlement.
Which thresholds have fired is kept in memory, so after a restart the
thresholds already crossed fire once more.

### Cost

Each admission is one durable commit on the event loop. See
[performance-baseline.md](architecture/performance-baseline.md#spend-admission-task-36).

### Retention (Task 57)

Rows older than `budget.retentionDays` (default 90) are compacted at start and
then once a day:

- `spend_log` rows are rolled up into one row per hourly window (model
  `(compacted)`), so every past day's and hour's total stays the same;
- closed reservations (reconciled, released) are deleted;
- `uncertain` reservations are written off: a `retention_write_off` row in
  `ledger_adjustments` records the liability, then the reservation is
  deleted, so `aipp budget status` no longer lists it;
- open reservations and `ledger_adjustments` are never deleted.

This bounds the file (about 1.5 MB a day at 5,000 requests) while keeping the
totals and the audit trail (owner decision 2026-12-11, refining PRD v2.3
s9.4: spend history is kept as hourly totals past the window).

## Pre-flight estimates

`POST /v1/estimate` estimates a request's tokens and prices them from the
snapshot. For a model the snapshot does not price, it still returns the token
counts, with `estimated_cost_usd: null` and `pricing_source: "unpriced"`. No
price is ever guessed; aipp has no built-in price table anywhere.

Token counts here use the typical 4 characters per token, because this is an
expected cost. Admission and cut-off stream estimates use
`budget.admission.charsPerToken` (default 3), which leans high on purpose.

### Built-in downgrade map (Task 62)

When `routing.downgrade.mapping` is empty, the threshold downgrade uses the
built-in map. It only pairs models that accept the same request parameters,
so a request that is valid for the original model stays valid for the
cheaper one:

| Requested           | Downgraded to       |
| ------------------- | ------------------- |
| `claude-fable-5-2`  | `claude-opus-5-5`   |
| `claude-opus-5-5`   | `claude-sonnet-5-5` |
| `claude-opus-5`     | `claude-sonnet-5`   |
| `claude-opus-4-6`   | `claude-sonnet-4-6` |
| `claude-sonnet-4-6` | `claude-haiku-4-5`  |

A model with no entry is never downgraded. Opus 4.7 and 4.8 have none
because Sonnet 4.6 rejects effort `xhigh`, and Sonnet 5.5 has none because
Haiku 5.5 does not accept its `between_tools` thinking mode. Add your own
entries in `routing.downgrade.mapping` if your clients avoid those.
