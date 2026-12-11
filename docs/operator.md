# Operator commands

Task 41 (PRD s16) adds three read-only commands. They read the local config
and data directory (`AIPP_HOME`), send nothing upstream, and never print a
secret. Each one states what aipp does not guarantee.

## `aipp doctor`

Checks the installation and exits 1 when something needs attention. A
default install passes: prices are needed only for budgets and cost anomaly
detection, so a missing price snapshot is a warning only when one of those
is on (Task 54.9). It reports:

| Section      | What it reports                                                                                                       | Warns when                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Network      | Listen address; whether an access token is set                                                                        | The host is not loopback and no `server.accessToken` is set                       |
| Durability   | `storage.sqlite` settings                                                                                             | `synchronous=normal`: the last commits can be lost on power failure               |
| Egress guard | The socket-level SSRF guard                                                                                           | Any `allowPrivateNetwork` opt-in, `alerts.webhookAllowPrivateNetwork` included    |
| Providers    | Enabled or disabled; key source (variable name or credentialRef, never the value); credential mode; base URL override | A credentialRef that resolves to nothing, or a file it cannot read                |
| Spend        | Guarantee scope; budget limits; price snapshot age                                                                    | No snapshot or an expired one, while budgets or cost anomaly detection use prices |
| Routing      | Mode and session pinning; provider-bound-state policy; eligibility records; policy file                               | Policy enforcement is on but no valid file exists                                 |

## `aipp quota status`

Shows the budget windows from the spend ledger:

- **Booked spend** per window.
- **Open liability** per window.
- **Headroom**: the limit minus booked spend minus open liability.
- **In-flight reservations.**

Uncertain calls are listed first, under **UNRESOLVED**. These may or may not
have been billed, and their liability counts against the budget until you
release it. The command exits 1 while any are unresolved:

```bash
aipp quota status
aipp budget release <id> --reason "provider console shows \$0.02" --actual 0.02
```

Below the budget it shows the subscription plan's own windows (5-hour and
7-day utilization and when each resets), as last read from a subscription
response. They are informational and do not change the exit code. See
[subscription-windows.md](subscription-windows.md).

## `aipp savings`

```bash
aipp savings [--days <n>] [--top <n>] [--json]
```

Prices the history log's successful requests of the last `n` days (default 30) at the served model and at the model the client asked for, and prints
the naive routing saving overall and for the top sessions (default 10).
Subscription-served requests are counted but left out of the money totals.
It reads `history.jsonl` and `pricing-snapshot.json` only, and exits 1 when
there is no price snapshot. See [savings.md](savings.md) for what the number
does and does not mean.

## `aipp policy explain`

```bash
aipp policy explain <model> [--surface messages|responses|chat] \
  [--prompt <text>] [--body <file.json>] [--header <name>=<value>]...
```

Runs the gateway's own routing code on one request without dispatching it.
It prints every candidate hop in order, each with:

- whether it is native or translated, and which credential class it would
  use;
- its eligibility, continuation-guard and cooldown exclusions;
- what it would transform, as `x-aipp-transform` would declare it, including
  adapter rewrites such as Bedrock's `store`;
- the admission math: the hop's estimated liability against the per-request
  ceiling and the current windows.

Use `--body` to explain a real request, for example one carrying signed
thinking, and `--header` for headers that routing policies read
(`x-aipp-agent`, `x-aipp-task-type`). If no candidate can be dispatched, the
report says the request would be refused and the command exits 1.

Session pins are not applied, because the CLI has no session. The explanation
shows how a session's first turn would be routed.

It plans the route with the request path's own code (Task 58):

- A subscription token (`--header "authorization=Bearer sk-ant-oat..."`) on
  the Messages surface pins the route to the requested Anthropic model, as a
  real request does. The output says `pinned:` and lists no fallbacks.
- A budget downgrade is applied to the Messages primary and shown as
  `downgrade: <from> -> <to> (<reason>)`. It is decided from the ledger's
  current totals, read without creating `budget.db`: the daily percent for
  `routing.downgrade`, and a reached ceiling when `budget.onBreach` is
  `downgrade`.

## Troubleshooting: upstream connections that hang for 10 seconds

Some requests fail as `provider_connection_error` after about 10 seconds,
while others to the same provider succeed. This was seen on 2026-12-10 against
OpenAI from a machine without working IPv6: Node tries the provider's IPv6
address first, and plain Node `fetch` without aipp failed the same way (2 of 5
requests). Preferring IPv4 fixed every request:

```bash
NODE_OPTIONS=--dns-result-order=ipv4first aipp start
```

Check first with `curl -6 https://api.openai.com/v1/models`: an immediate
failure there, while `curl -4` connects, means IPv6 is not routed. The same
setting helps every Node program on that machine, Claude Code included.
