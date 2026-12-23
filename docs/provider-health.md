# Provider health: cooldown and rate limits

The gateway keeps a small record of which upstreams are failing, and stops
sending requests to them for a while. This page says what is recorded, what
is skipped, for how long, and what a client sees.

The settings are under `routing.cooldown` (see
[configuration.md](configuration.md)). The code is
`src/routing/cooldown.ts` and `src/routing/rate-limit-headers.ts`.

## What can be skipped

There is one circuit breaker per thing that can fail, not one per provider:

| Breaker  | Covers                                | Opened by                                                                                      |
| -------- | ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| provider | every model and account of a provider | requests that never left the machine (refused connection, failed name lookup, connect timeout) |
| model    | one model, for every account          | overload answers (529, 503), other timeouts, 5xx, a stream that broke                          |
| account  | one account's use of one model        | a rate limit (429)                                                                             |

A request is sent only when all three breakers that cover it allow it. So a
rate limit on one model does not stop the other models of the same provider,
and an overloaded model does not stop a healthy one.

The account is the account label of the hop when several accounts are
configured for a provider, and otherwise the kind of credential (the
client's own subscription, a configured key). A subscription's rate limit
therefore never holds back requests made with a configured key, or the
other way round.

## When a breaker opens

- **Rate limit (429): at once.** One refusal is the whole signal. The
  breaker stays open for as long as the provider says (see the next
  section), or `rateLimitSeconds` (60) when it does not say.
- **Overload with a stated time (a 503 or 529 with `retry-after`): at
  once**, for that time, for the whole model.
- **Everything else: by counting.** The breaker opens when the last
  `windowSeconds` (60) hold `allowedFails` (3) failures and they are at
  least `minFailureRatio` (0.5) of the calls in that window. It stays open
  for `cooldownSeconds` (120). A success does not erase earlier failures;
  they leave the count by age. The ratio keeps a busy provider that fails a
  few calls out of many from being skipped.

## How long: the provider's own headers

On an error answer the gateway reads, in this order:

1. `retry-after`, as seconds or as an HTTP date.
2. `anthropic-ratelimit-<bucket>-reset` (a time), for each bucket whose
   `-remaining` is `0`.
3. `x-ratelimit-reset-<bucket>` (a duration such as `1s` or `6m0s`), for
   each bucket whose `x-ratelimit-remaining-<bucket>` is `0`.

When several buckets are empty the latest reset is used. A reset of a bucket
that still has room is ignored. Whatever the provider says, the wait is
capped at `maxRetryAfterSeconds` (3600).

These headers are read on error answers only. The gateway does not slow
down or skip an upstream because a successful answer shows a nearly empty
bucket.

## Coming back: one probe

When the time has passed, the breaker does not simply close. The next
request is let through as a probe and the others are still skipped:

- the probe succeeds, or is answered with something that is not the
  provider's failure (a 400, for example): the breaker closes and counting
  starts afresh;
- the probe fails: the breaker opens again for a full `cooldownSeconds`
  (or for the time a new 429 names);
- the probe never reports (the client went away): another probe is allowed
  `windowSeconds` after the first.

## What happens to a skipped request

Nothing is sent to the skipped upstream. Then, in this order:

1. If only one account is rate limited and the provider has another
   account, the next account is tried.
2. Otherwise the next candidate of the route is tried, marked as a
   fallback with trigger `reliability`.
3. With no candidate left, the client gets an error in its own protocol
   with a `retry-after` header that says when the breaker will allow a
   probe: `rate_limit_error` (429) when a rate limit opened it,
   `overloaded_error` (529) otherwise. The usage event is not-dispatched
   with outcome `provider_rate_limited` or `provider_overloaded`.

## 429 and 529 are handled differently

|                  | 429 rate limit                                                | 529 / 503 overload                                    |
| ---------------- | ------------------------------------------------------------- | ----------------------------------------------------- |
| Whose problem    | this account's quota                                          | the provider's capacity for this model                |
| Breaker          | account, opens at once                                        | model, opens by count (or at once with `retry-after`) |
| Next thing tried | another account of the same provider, then the next candidate | the next candidate, at once                           |

## Subscription passthrough is never skipped

A request pinned to the client's own subscription (Claude Code or Codex with
its own login) has no fallback and is not retried. The breaker does not
refuse it either: every such request is sent, and the provider's own answer,
with its own `retry-after`, goes back to the client unchanged. Skipping is
only useful when there is somewhere else to go.

Failures of pinned requests are still recorded, under the subscription's own
account key, so they show up nowhere else.

## `retry-after` on translated errors

On a native route (a Messages client to Anthropic, for example) the
provider's error is relayed with its headers, `retry-after` included. On a
translated route the error is a new response in the client's protocol; it
now carries a `retry-after` header computed from the provider's headers as
above, so the client SDK waits as long as the provider asked.

## What is not done

- **Several accounts per provider are not configurable yet.** The breaker
  and the rotation handle accounts, and tests cover them with an injected
  account list, but the runtime has no setting that names a second account
  (Task 129). Until then "account" is the kind of credential.
- **The state is in memory.** A restart forgets every open breaker.
- **`TokenPool`** (`src/providers/anthropic/token-pool.ts`) is retired:
  nothing uses it. See its header comment.
