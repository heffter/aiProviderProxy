# Operator commands

Task 41 (PRD s16) adds three read-only commands. They read the local config
and data directory (`AIPP_HOME`), send nothing upstream, and never print a
secret. Each one states what aipp does not guarantee.

## `aipp doctor`

Checks the installation and exits 1 when something needs attention. It
reports:

| Section      | What it reports                                                                                                       | Warns when                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Network      | Listen address; whether an access token is set                                                                        | The host is not loopback and no `server.accessToken` is set         |
| Durability   | `storage.sqlite` settings                                                                                             | `synchronous=normal`: the last commits can be lost on power failure |
| Egress guard | The socket-level SSRF guard                                                                                           | Any `allowPrivateNetwork` opt-in                                    |
| Providers    | Enabled or disabled; key source (variable name or credentialRef, never the value); credential mode; base URL override | A credentialRef that resolves to nothing                            |
| Spend        | Guarantee scope; budget limits; price snapshot age                                                                    | No snapshot (every model unpriced) or an expired snapshot           |
| Routing      | Mode and session pinning; provider-bound-state policy; eligibility records; policy file                               | Policy enforcement is on but no valid file exists                   |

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
