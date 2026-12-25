# Dynamic routing

Dynamic routing picks, for each new session, the cheapest model that is good
enough for the work (Task 68). It runs in **shadow mode** first: it records
where it would have sent each session and what that would have cost, and
moves nothing. You read the results with `aipp savings`. **Live mode**
(Task 73) then moves a canary share of new subscription sessions onto
aipp's own keys when the subscription window is under pressure; see
[Live mode](#live-mode-overflow-task-73).

## How it decides

1. **Difficulty sets a quality floor.** The complexity classifier rates the
   session's request `simple`, `moderate` or `complex` (for an agent loop it
   rates the instruction that started the loop, not the tool results). That
   needs a `fast`, `strong` or `frontier` model respectively. Context the
   client injects into the user turn, such as Claude Code's
   `<system-reminder>` blocks carrying CLAUDE.md and memory, is not scored,
   with or without attributes on the tag (`<system-reminder id="...">`,
   seen from 2026-12-16 and stripped since Task 79). How the rating is made,
   and a second mode that reads the structure of the request instead of
   English words alone, is in `docs/classifier.md`; each shadow record
   carries the other mode's verdict as `classifierOther`.
2. **Candidates.** A model is a candidate when it is rated (see below), its
   provider has a key and is enabled, it has a price in the Tokemetry
   snapshot, and it can take the request: tools when the request has tools,
   vision when it has images, and a context window that fits the input
   together with the answer (the request's own output cap, or
   `expectedOutputTokens` when it names none).
   Since Task 109 it must also have a record in the
   [model catalogue](model-catalogue.md), and that record must say
   `supported` for everything the request carries (tools, a reasoning
   control, an image, a document, a JSON schema). A rated model the
   catalogue does not hold is never proposed.
   Its data region must also be allowed for the request's project
   ([eligibility.md](eligibility.md#data-regions-per-project)), so a
   China-hosted model is proposed only to an allowlisted project. Its
   provider must also be recorded as not training on content
   ([eligibility.md](eligibility.md#content-use-task-80)).
3. **Cost, prompt cache included** (Task 70). Each option is priced per turn
   of the session:
   - a warm model, which is the requested one, reads `cachedShare` of the
     input from its cache and writes the rest
     (`cacheRead`, `cacheWriteShort`, falling back to the input price);
   - a model the session would move to must first write the whole prompt
     once, and that rewrite is spread over `sessionTurns`;
   - plus `expectedOutputTokens` of output.

   The defaults come from the owner's week of 2026-12-04..11: 97.8% of input
   tokens were cache reads (`cachedShare` default 0.95), and sessions averaged
   14 turns (`sessionTurns` default 14).

4. **The subscription has a shadow price.** A request on your Claude
   subscription costs nothing extra while its windows have room, so it always
   wins then. As a window fills, the subscription is priced at its list price
   times a pressure factor:
   - each window's use is projected to its reset with a damped forecast,
     `used * (2 - elapsedShare)`. The linear rate is trusted in proportion to
     how much of the window has passed, so an early-week burst at most
     doubles the reading. The linear forecast read 70% after two days as
     230%.
   - below `softLimit` (default 0.8, i.e. projected to end at 80%) the
     factor is 0;
   - it rises linearly to 1 at `hardLimit` (default 1.0);
   - a refused or used-up window makes the subscription unavailable;
   - `subscriptions.claude.softLimit` and `hardLimit` override both limits
     for the Claude subscription ([provider-limits.md](provider-limits.md)).

   A candidate whose provider is over one of its `providers.<id>.limits` is
   not proposed.

   So as the 7-day window runs ahead of pace, simple work moves to cheap
   models first, and the window that is left goes to the work that needs it.

5. **Ties keep the requested model.**
6. **Once per session.** The decision is made on the session's first request
   and kept; a session is never moved mid-way.

Readings of the subscription windows come from the gateway's own
subscription responses ([subscription-windows.md](subscription-windows.md)).

## Same model first (Task 107)

Owner decision of 2026-12-22: a session that leaves the subscription goes
to **Claude on another platform first, a cheaper different model second**.

The requested Claude model on Amazon Bedrock and on Google Vertex AI joins
the candidates when that platform has a credential, an allowed data region
and a `no-training` record
([integrations/claude-platforms.md](integrations/claude-platforms.md)). It
takes the rating of the requested model, because it is that model, and the
Anthropic price (10 percent more on a geographic Bedrock profile).

The rule, applied after the comparison above:

1. If staying is the cheapest option, the session stays. Nothing changes
   while the subscription window has room.
2. Otherwise, if the same model on a platform costs less than staying (the
   subscription's shadow price has passed the platform's real price), it is
   chosen, even when a different model is cheaper still. With both
   platforms set up, the cheaper one.
3. Otherwise the cheapest adequate model is chosen, as before. This is the
   case at moderate window pressure: paying full price for the same model
   is not yet worth it, moving easy work to a small model is.

So with a platform set up, a complex session on an exhausted window has
somewhere to go for the first time: no other model is rated for it. Every
option is still recorded, cheapest first, and the reason says when the
same model was preferred over a cheaper one.

`routing.dynamic.preferSameModel: false` restores the plain
cheapest-adequate choice. The overflow cap, the canary and "decided once
per session" apply unchanged.

## Quality ratings

The built-in ratings come from Terminal-Bench 4.1
([tbench.ai/leaderboard](https://www.tbench.ai/leaderboard), read
2026-12-12). It is the one current independent board for agentic coding, and
it scores each model inside a coding agent. Its intervals are about ±3
points, so tiers are relative to Claude Opus 5.5 (65.8):

- `frontier`: within 5 points of Opus 5.5;
- `strong`: within 10 points;
- `fast`: a vendor's small tier with no independent score, rated for simple
  turns only until the offline replay (Task 71) measures it.

Each entry carries its `score`, `source` and `asOf` date.

No shipped model is rated `strong`: the scored models are all within 5
points of Opus 5.5, and the small ones have no score. A `moderate` request
therefore needs a `frontier` model, like a `complex` one, until you rate a
model `strong` in `routing.dynamic.qualityTiers`. `aipp doctor` and
`aipp models status` state this.

| Model                                                                        | Terminal-Bench 4.1 | Tier     |
| ---------------------------------------------------------------------------- | ------------------ | -------- |
| `anthropic/claude-fable-5-2`, `anthropic/claude-opus-5-5`                    | 65.8               | frontier |
| `anthropic/claude-sonnet-5-5`                                                | 63.9               | frontier |
| `openai/gpt-6.2-astra`                                                       | 62.1               | frontier |
| `openai/gpt-6.2-sol`                                                         | 61.5               | frontier |
| `openai/gpt-6.1-sol`                                                         | 60.9               | frontier |
| `anthropic/claude-haiku-5-5`, `openai/gpt-6-luna`, `google/gemini-2.5-flash` | none               | fast     |

Context windows are the vendor's for Claude. For OpenAI they are what Codex
reports for the model (measured 2026-12-12). The following are left out until
you rate them or the replay does, because they have no score or no measured
context:

- GPT-6.3 Astra and Gemini 4;
- Kimi, DeepSeek and GLM.

Every other model is never chosen until you rate it. Rate newer models (and
correct these) in config; `null` removes a built-in rating:

```jsonc
{
  "routing": {
    "dynamic": {
      "mode": "shadow",
      "softLimit": 0.8,
      "hardLimit": 1.0,
      "expectedOutputTokens": 1000,
      "cachedShare": 0.95,
      "sessionTurns": 14,
      "qualityTiers": {
        "openai/gpt-6-sol": {
          "tier": "frontier",
          "tools": true,
          "vision": true,
          "contextTokens": 1000000,
        },
        "openai/gpt-5": null,
      },
    },
  },
}
```

## Subscription downshift (Task 72, shadow only)

Moving easy work to a cheaper model is not only an API decision. On the
Claude plan itself, a simple session could run on Haiku and a moderate one on
Sonnet instead of Opus or Fable. Each shadow decision records that move as
`downshift`, and `aipp savings` prices those sessions at both models. If
`aipp window-burn` shows the window is cost-weighted, the ratio is the share
of window use they would keep.

```jsonc
{
  "routing": {
    "dynamic": {
      "downshift": {
        "mode": "shadow", // or "off"
        "from": ["claude-opus-*", "claude-fable-*"],
        "simple": "claude-haiku-5-5",
        "moderate": "claude-sonnet-5-5",
      },
    },
  },
}
```

Complex sessions, API-key sessions and models outside `from` never move.
Downshift stays shadow only: rewriting the model of subscription traffic on
your own token is a downgrade, which
[D-012](architecture/decisions/D-012-subscription-passthrough.md) rules out.
Its 2026-12-16 amendment covers only overflow onto aipp's keys at session
start ([Live mode](#live-mode-overflow-task-73)).

## Shadow mode

With `routing.dynamic.mode` set to `shadow`, the gateway appends one line per
session and model asked for to `dynamic-shadow.jsonl` in the aipp home (before
Task 146 one per session, for its first request; `aipp savings` says how many of
those are in its figures). Claude Code's probes are left out, as in live mode. A
line holds the difficulty, the
requested model, the choice, the window pressure, the reason and the cheapest
options it priced. Records older than `logs.retentionDays` (default 90) are
removed by the running gateway. Prices come from the Tokemetry snapshot, which the gateway
loads whenever dynamic routing is on (it needs
`integrations.tokemetry.baseUrl` and a credential).

`aipp savings` then adds a section:

```text
Dynamic routing (shadow): 42 decision(s), one per session and model asked for; 9 would move.
  -> openai/gpt-6-luna: 7
  -> google/gemini-2.5-pro: 2
  off the subscription: 1830000 token(s) of window use freed ($9.4100 at list price) for $0.8200 of API spend
```

The figures are naive in the same way as the rest of `aipp savings`: the
chosen model is assumed to finish the same work with the same tokens. The
point of shadow mode is to check, on your own traffic, which sessions would
move and whether that is acceptable before any of them do.

## Live mode: overflow (Task 73)

With `routing.dynamic.mode` set to `live`, a new subscription session can
**overflow**: move, at its start, to the model dynamic routing chooses, on
aipp's own API key. This is the owner's Decision 3 (by difficulty, a monthly
cap) under the go-live gate of Decision 7, allowed by the
[D-012 amendment](architecture/decisions/D-012-subscription-passthrough.md#amendment-2026-12-16-overflow-at-session-start)
of 2026-12-16. Shadow logging continues, so `aipp savings` keeps working.

How a session is decided:

1. Only Messages requests on the Claude subscription are considered. A
   request on an API key, a request without a session id, and Claude Code's
   probes (`max_tokens` below 256) are left alone.
2. The session's first real turn decides it, once, per requested model; the
   decision is kept in `dynamic-live.jsonl` in the aipp home for 7 days, so
   neither a later turn nor a gateway restart moves it again. A session is
   never moved mid-way.
3. A stable hash of the session id puts it in or out of the canary
   (`canaryPercent`, 10 by default). Outside it, the session stays on the
   subscription (`control`).
4. In the canary, the same decision shadow mode records is made: the
   difficulty sets a quality floor, and the subscription, priced by its
   window pressure, competes with every rated model that has a price, a key,
   an allowed data region and a `no-training` record. While the window has
   room the subscription is the cheapest and the session stays (`stayed`).
5. If another model wins, the session moves (`moved`), unless that model
   cannot carry the conversation's provider-bound state, such as the
   thinking blocks of a resumed session (`guard`), or the overflow cap is
   reached (`cap`). Either way it then stays on the subscription.

How a moved session runs:

- Every request of the session goes to the chosen model, marked
  `fallbackTrigger: overflow` in the routing log. That hop is never the
  primary, so the credential policy strips the subscription token and uses
  the configured key, even when the chosen model is another Anthropic one.
  The token never leaves Anthropic.
- Responses carry `x-aipp-overflow: <provider>/<model>` and
  `x-aipp-original-model: <requested model>`.
- A failure is returned as is: a pinned subscription route has no fallbacks,
  and returning to the subscription would be a mid-session move.
- The spend counts against `budget.monthlyUsd` like any API spend, and
  against the overflow cap.

### The overflow cap

`routing.dynamic.overflowMonthlyUsd` (60 by default, the owner's cap) limits
what overflow may spend in a UTC calendar month. Only overflow attempts
count, kept in `overflow-spend.json`.

An overflow hop reserves its estimated worst-case cost against the cap
before it is sent, and the reservation is replaced by the real cost when
the attempt ends (Task 102). The cap is compared with booked spend plus the
open reservations, so requests in flight at once cannot pass it together.
Like the budget ceilings it is a soft limit: the hop that crosses the cap
is still sent, the next one is not. Reservations are held in memory, belong
to the running process and are dropped after 30 minutes if an attempt never
reports back. At the cap:

- a new session stays on the subscription (`cap`);
- a session already moved is refused with `429 rate_limit_error`:
  "Overflow budget reached: $60.12 of the $60.00 monthly overflow cap
  (routing.dynamic.overflowMonthlyUsd). This session was moved off the
  subscription to google/gemini-3.8-flash and cannot move back mid-session;
  start a new session to use the subscription."

The global `budget.monthlyUsd` still caps all API spend, overflow included;
whichever is reached first applies. An event the pricing snapshot cannot
price is not counted, so the overflow count can run below the real spend
when prices are missing.

### Reviewing the canary

`aipp overflow` (or `--json`) reads the decision log, the spend file and the
routing log without writing to them:

```text
Live overflow (Task 73): mode live, canary 10%
Spend 2026-12: $4.50 of $60.00 overflow cap (8%)

Sessions (kept decisions):
  moved 3, stayed 1, at cap 0, guard 1 (of 5 in the canary); control 41
  moved to google/gemini-3.8-flash: 2
  moved to openai/gpt-6.2-sol: 1
  moved by difficulty: complex 1, moderate 1, simple 1

Requests 2026-12: 40 served by overflow, 39 succeeded (98%), 1 failed; 0 refused at the cap
  google/gemini-3.8-flash: 31 requests, 100% succeeded
  openai/gpt-6.2-sol: 9 requests, 89% succeeded
```

The example figures are illustrative. Going from the canary to every session
(`canaryPercent: 100`) needs the owner's sign-off (Decision 7).

### Switching it on

```jsonc
"routing": {
  "dynamic": {
    "mode": "live",
    "canaryPercent": 10,
    "overflowMonthlyUsd": 60
  }
}
```

Then restart the gateway. To stop, set `mode` back to `shadow` and restart.
Decisions are read only in live mode, so sessions already moved return to
the subscription on their next request: switching off is the one case where
a session moves mid-way. Starting a new session avoids it.
