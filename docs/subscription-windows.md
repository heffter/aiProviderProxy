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
    5h    40%  resets in 3h 12m  about 66% at reset
    7d    82%  resets in 4d 6h  runs out in about 1d 12h at this pace  pace fast  <-- high
  Forecasts are estimates from the use so far in each window.
```

The local dashboard shows the same windows, and `GET /api/subscription-windows`
returns them as JSON (behind the same authorization as the rest of the
dashboard API).

A plan does not always report every window. Anthropic has sent only the
7-day window since 2026-12-12; the report then says
`5h      -  not in the provider's last response` instead of leaving the
line out, so a missing window is not read as an empty one.

## Forecast (Task 116)

After each reading the report says where the window is heading:

| Text                                   | Meaning                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `about 66% at reset`                   | The window is projected to reset before it is used up.                                    |
| `runs out in about 1d 12h at this pace` | The window is projected to be used up before it resets, in about that long.               |
| `used up`                              | The window is at 100%, or the provider refuses requests on it.                            |
| `has reset since this reading`         | The reset time has passed and no response has arrived since; the percentage is history.   |
| nothing                                | The length of the window or its reset time is not known, so nothing is projected.         |

The dashboard cards show the same, and each snapshot in
`GET /api/subscription-windows` has a `forecast` list with one entry per
window, in the order of `windows`:

```jsonc
{
  "window": "7d",
  "state": "runs-out", // exhausted | runs-out | holds | reset | unknown
  "utilization": 0.82,
  "resetsAt": 1798045200000,
  "elapsedShare": 0.39, // share of the window that had passed at the reading
  "projectedAtReset": 1.32, // 1 is 100%
  "exhaustsAt": 1797810000000, // only for runs-out
  "pace": 2.1, // use against an even pace; 1 is even
}
```

### How it is calculated

Only the reading is used: the share of the window that is used, and the
share of its time that has passed. The rate so far is trusted in proportion
to the time that has passed:

```text
projected at reset = used * (2 - elapsed share)
```

So early in a window a burst at most doubles the reading, and late in a
window the projection comes close to the reading. A window "runs out" when
this reaches 100%; the time given is how long the rest of the allowance
lasts at the rate the projection assumes (`used / window length`). This is
the same projection the overflow routing uses
([dynamic-routing.md](dynamic-routing.md)).

### How good the forecast is

It is an estimate from one number, and use comes in bursts. To see how far
it has been from what happened on your own account:

```bash
aipp window-burn --forecast-check
```

For every reading in the first three quarters of a window, this projects
the use at the reset with three methods and compares each with the last
reading before the reset: `hold` (the reading stays as it is), `linear`
(the rate so far continues) and `damped` (the one aipp uses). Only windows
with a reading in their last fifth count.

On the log this was built with (2026-12-12 to 2026-12-23, 367 readings):

| Window | Finished windows | `hold` mean error | `linear` mean error | `damped` mean error |
| ------ | ---------------- | ----------------- | ------------------- | ------------------- |
| 5h     | 2                | 11.1 points       | 21.4 points         | 8.2 points          |
| 7d     | 2                | 23.1 points       | 213.0 points        | 33.4 points         |

A point is one percent of the window: a forecast of 60% where 70% happened
is 10 points off. What this shows, and what it does not:

- A straight-line projection is far off (it read a busy first day as
  several windows' worth), which is why it is not used.
- For the 5-hour window the damped projection was the closest of the three.
- For the 7-day window it was 33 points off on average, and worse than
  assuming no further use. Treat the 7-day forecast as a rough warning,
  not a prediction.
- Two finished windows of each kind are too few to call any of this an
  accuracy. Run the check again after a few weeks.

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

### On the desktop (Task 116)

The same crossing can be shown as a notification on the desktop of the
machine the gateway runs on. It is off by default:

```jsonc
{
  "subscriptionWindows": {
    "desktopNotifications": { "enabled": true },
  },
}
```

```text
aipp: Claude 7d window at 91%
Past the 80% mark. Resets in 3d 0h. At this pace it runs out in about 16h 37m.
```

- It is shown once per window, threshold and reset, like the other
  warnings, and uses the same thresholds.
- Nothing leaves the machine. The gateway starts a program of the
  operating system: Windows PowerShell 5.1 with the system's toast
  notifications on Windows, `osascript` on macOS, `notify-send` elsewhere
  (when it is installed).
- The text is handed to that program as data (an environment variable or
  a separate argument), never as part of a command.
- On Windows the notification is filed under "Windows PowerShell", whose
  app id every installation has. If notifications are turned off for it
  in the Windows settings, or Focus is on, nothing is shown.
- A gateway that runs as a service in another session than your desktop
  cannot reach your desktop; the notification then does not appear.
- When the program is missing or fails, the gateway says so once in its
  log and carries on. Requests are never affected.
- The setting takes effect at the next start of the gateway.

Tried on Windows 11 only: the system accepted the notification. macOS and
Linux use the documented commands and are covered by tests of the command
that is built, not by a run on those systems.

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
