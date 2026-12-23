# Subscription windows

A Claude subscription (Pro or Max) is limited by rolling windows, not by
spend: a 5-hour window and a 7-day window. Anthropic reports how full each
one is on every response to a subscription request, in
`anthropic-ratelimit-unified-*` headers. aipp reads those headers as the
responses pass through, so you can see the windows and be warned before one
runs out (Task 67).

Nothing is sent anywhere for this: the readings come from responses Claude
Code receives anyway.

## What is read

| Header (after `anthropic-ratelimit-unified-`) | Meaning                                              |
| --------------------------------------------- | ---------------------------------------------------- |
| `<window>-utilization`                        | Fraction of the window used, 0 to 1                  |
| `<window>-reset`                              | When the window resets, epoch seconds                |
| `<window>-status`                             | `allowed`, or `rejected` once the window is full     |
| `<window>-pace`                               | Whether usage runs ahead of an even pace (`7d` only) |
| `status`                                      | Overall status                                       |
| `representative-claim`                        | The window that binds right now, e.g. `five_hour`    |
| `overage-status`                              | Whether usage past the plan is allowed               |

Windows are found by name, so a window Anthropic adds later (for example a
per-model 7-day window) is picked up without a change. A refused request
(HTTP 429) carries the readings too, and they are recorded.

Readings are kept per subscription account, under a one-way fingerprint.
Anthropic names the organization in every response
(`anthropic-organization-id`), and when it does, the fingerprint is of that
id. Claude Code refreshes its OAuth token, so a token fingerprint would start
a new account, and alert all over again, after every refresh. Without the
header, the fingerprint is of the token. Neither the token nor the
organization id is stored. The file also maps each token fingerprint to its
organization's, so a request with a refreshed token finds its readings once
one response has named the organization. The latest readings are in
`subscription-windows.json` in the aipp home.

### Codex (ChatGPT plan)

A ChatGPT-login Codex connected through the pass-through (Task 47,
[integrations/codex.md](integrations/codex.md)) is tracked the same way, as
provider `openai`. ChatGPT reports its windows in `x-codex-*` headers:

| Header                            | Meaning                                   |
| --------------------------------- | ----------------------------------------- |
| `x-codex-primary-used-percent`    | Percent of the first window used          |
| `x-codex-primary-window-minutes`  | Its length: 300 is recorded as `5h`       |
| `x-codex-primary-reset-at`        | When it resets, epoch seconds             |
| `x-codex-secondary-*`             | The same for the second window (`7d`)     |
| `x-codex-active-limit`            | The limit in force, e.g. `premium`        |
| `x-codex-rate-limit-reached-type` | Present once a window is full: `rejected` |

The account fingerprint is of `chatgpt-account-id`, which is stable across
token refreshes. `subscriptions.codex.alertThresholds` sets this plan's
alert thresholds ([provider-limits.md](provider-limits.md)). Dynamic
routing's window pressure uses only the Claude readings.

## Seeing them

```bash
aipp quota status
```

```text
Subscription windows:
  account 3f9a1c2e  status allowed  binding five_hour  (read 2 min ago)
    5h    40%  resets in 3h 12m
    7d    82%  resets in 4d 6h  pace fast  <-- high
```

The local dashboard shows the same windows, and `GET /api/subscription-windows`
returns them as JSON (behind the same authorization as the rest of the
dashboard API).

## Warnings

When a window crosses a threshold, the gateway prints a line to its error
log (`gateway.err.log` under `aipp service install`), and, with
`alerts.enabled`, records an alert of type `subscription` (critical at 95% and
above, a warning from 80%) that goes to your alert webhook if one is set.
Each window, threshold and reset alerts once; the next window alerts again.
A restart does not repeat an alert.

```jsonc
{
  "subscriptionWindows": { "enabled": true, "thresholds": [80, 95] },
  "alerts": { "enabled": true },
}
```

`subscriptions.claude.alertThresholds` overrides `thresholds` for the Claude
subscription ([provider-limits.md](provider-limits.md)).

`subscriptionWindows` is on by default. Turning it off stops the readings,
the warnings and the quota section.

## Window burn (Task 72)

Does a window fill by what a turn would cost at list price, by tokens, or by
turns? The answer decides whether moving easy turns to Haiku or Sonnet on the
same plan stretches it. To measure it, the gateway appends one line to
`window-burn.jsonl` in the aipp home each time a window's utilization or reset
changes (whole percent steps, so a few hundred lines a day at most). Lines
older than `logs.retentionDays` (default 90) are removed by the running
gateway; see [configuration.md](configuration.md#logs).

```
aipp window-burn
```

For every rise of a window instance between two readings, it adds up the
subscription requests in between from `history.jsonl`, at list price.
Intervals where one model carried at least 90% of that cost give that model's
dollars and tokens per 1% of the window; mixed and empty intervals are
counted, not attributed. The last lines give the verdict once a window
has two priced models to compare: dollars per 1% within 1.5x of each other
(`COST_WEIGHTED_SPREAD`) means the window is cost-weighted, a larger spread
means it is not. With one model only, it says the answer is not known yet
(on 2026-12-17 only Opus had single-model intervals). It assumes one subscription, since history records
the credential class but not the account. It needs days of normal use before
the medians mean much.

## What it does not do

It does not move traffic. The readings feed dynamic routing's shadow price
for the subscription ([dynamic-routing.md](dynamic-routing.md)), which
records where sessions would go as the windows fill. Tokemetry
keeps its own window history from the collector, which reads Anthropic's
usage endpoint for all of your devices; aipp's readings cover only the
traffic through this gateway. With
`integrations.tokemetry.limits.enabled`, aipp also pushes its readings to
Tokemetry as gateway-sourced limit snapshots
([integrations/tokemetry.md](integrations/tokemetry.md)).
