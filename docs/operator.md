# Operator commands

Task 41 (PRD s16) adds three read-only commands. They read the local config
and data directory (`AIPP_HOME`), send nothing upstream, and never print a
secret. Each one states what aipp does not guarantee. The one exception is
`aipp doctor --check-providers`, which you ask for and which is described
below.

## `aipp doctor`

Checks the installation and exits 1 when something needs attention. A
default install passes: prices are needed only for budgets and cost anomaly
detection, so a missing price snapshot is a warning only when one of those
is on (Task 54.9). It reports:

| Section      | What it reports                                                                                                            | Warns when                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Network      | Listen address; whether an access token is set                                                                             | The host is not loopback and no `server.accessToken` is set                                     |
| Durability   | `storage.sqlite` settings                                                                                                  | `synchronous=normal`: the last commits can be lost on power failure                             |
| State files  | Whether the private files in the home directory are readable by you only                                                   | A private file other users can read, or one whose permissions could not be checked              |
| Egress guard | The socket-level SSRF guard                                                                                                | Any `allowPrivateNetwork` opt-in, `alerts.webhookAllowPrivateNetwork` included                  |
| Providers    | Enabled or disabled; key source (variable name or credentialRef, never the value); credential mode; base URL override      | A credentialRef that resolves to nothing, or a file it cannot read                              |
| Spend        | Guarantee scope; budget limits; price snapshot age                                                                         | No snapshot or an expired one, while budgets or cost anomaly detection use prices               |
| Models       | Size and age of the model catalogue; names the routing tables use that it lacks ([model-catalogue.md](model-catalogue.md)) | The facts are older than `models.catalogue.maxAgeDays`, or the refreshed file failed its checks |
| Routing      | Mode and session pinning; provider-bound-state policy; eligibility records; policy file                                    | Policy enforcement is on but no valid file exists                                               |

It also reports (Task 115):

- **Node.js**: warns when the running Node.js is older than the version in
  `engines.node` of the package.
- **Configuration**: the file that was read and that it is valid. Warnings
  from the file (an unknown key, for example) are printed above the report
  and mentioned here; they do not change the exit code. A file that is not
  valid ends the command with the error and exit code 1.
- **Claude Code proxy** (when `proxy.enabled`): how many days the authority
  certificate is still valid. Warns when it has ended, when it ends within
  `server.readiness.certificateWarnDays`, or when the file is not a
  certificate. Before the gateway's first start there is no certificate
  yet, which is not a warning. Only the certificate is read, never its key.
- **Spend**: the age of the price snapshot, and a warning that names the
  models in the newest 2000 history entries that the snapshot has no price
  for.
- **Tokemetry** (when an outbox exists): events waiting and dead-lettered.
  Warns on any dead-lettered event and on a backlog over
  `server.readiness.outboxPendingWarn`.

### `aipp doctor --check-providers`

A plain `aipp doctor` only says where each key comes from. It does not try
the keys. With `--check-providers` it asks each enabled provider one
question that costs nothing:

```bash
aipp doctor --check-providers
aipp doctor --check-providers --timeout 20
```

- For most providers this is a request for the model list, sent with the
  gateway's own key for that provider.
- A provider the gateway has no key of its own for is not asked, and the
  report says so. In particular, a subscription that clients bring
  themselves is never tried: aipp does not hold that credential.
- For Bedrock and Vertex nothing is sent. No free request exists there, so
  the check says whether credentials are configured on this machine.
- A provider that does not answer within `--timeout` seconds (default 10)
  counts as failed. Every failure is a warning and makes the exit code 1.

The requests go through the same egress guard as the gateway's own.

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
response, with a forecast of where each window is heading (Task 116). They are informational and do not change the exit code. See
[subscription-windows.md](subscription-windows.md).

Below the windows it lists the sessions active lately with the share of
their prompt read from the prompt cache, and marks a session whose cache
is not being reused (Task 118). See [cache-health.md](cache-health.md).

## `aipp statusline`

One line with the subscription windows, the model of the newest request
and the month's overflow spend, for a tool's status line. Read-only, local
and fast; always one line and exit code 0. Setup for Claude Code and the
meaning of each part:
[integrations/claude-code.md](integrations/claude-code.md#status-line-task-116).

```bash
aipp statusline
aipp statusline --provider openai
```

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

## `aipp policy secrets`

```bash
aipp policy secrets [--days N]
```

Summarises what the outbound secret scan found (Task 120): per provider
and rule, the number of requests and matches, and what was done. Counts
only; the log holds no secret. See [secret-scan.md](secret-scan.md).

## `aipp policy classes`

```bash
aipp policy classes [--days N]
```

Summarises the session-class shadow log (Task 119): per class, in how
many sessions it was seen and what a route per class would have done.
Nothing is moved by session classes. See
[routing-control.md](routing-control.md#session-classes-shadow-mode).

## `aipp preset`

```bash
aipp preset list | show <name> | use <name> | clear
```

Lists the named routing presets of `routing.presets`, puts one in force,
or goes back to the routing settings as written (Task 119). A running
gateway follows without a restart. See
[routing-control.md](routing-control.md#routing-presets).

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

## `aipp policy replay`

```bash
aipp policy replay [--policy <file>] [--log <file>]
```

Simulates a routing policy over the routing-log v2 records and reports which
routed models it would have changed. It reads only local files, makes no
network calls and writes nothing. `--policy` defaults to the policy file in
the home directory (`<home>/policy.yaml`) and `--log` to the routing log in
the data directory. It exits 1 when there is no routing log or the policy
file cannot be applied, and prints each reason.

### The policy file

`<home>/policy.yaml`, applied to live requests when
`routing.policy.enforce` is on:

```yaml
version: 1
tasks:
  review:
    preferred: anthropic/claude-opus-4-6
    neverDowngrade: true
agents:
  claude-code:
    fingerprint: <optional agent fingerprint>
    preferred: anthropic/claude-sonnet-4-6
    escalateTo: anthropic/claude-opus-4-6
    escalateOn: [complexity_high]
    tasks:
      docs:
        preferred: anthropic/claude-haiku-4-5
```

The file is applied whole or not at all. It is not applied when it is not
valid YAML, when `version` is not `1`, when it has a key that is not
shown above (a misspelt `preferred` would otherwise switch a rule off
without a word), when `escalateOn` holds an unknown value, or when
`escalateOn` is set without `escalateTo`. The gateway then starts without
a policy and writes the reasons to its log; `aipp doctor` and
`aipp policy replay` show them too.

`complexity_high` is the one `escalateOn` value that is acted on. Older
files may carry `rate_limit` and `error` there, and `fallback` and
`budgetPerDay` on an agent: they are accepted, have never had an effect,
and are named in a warning. Rate limits and errors are handled by the
fallback chain (`routing.fallback`), and spending by `budget`.

## `aipp classifier-eval`

Runs both modes of the difficulty classifier over the requests in the
content log and shows where their verdicts differ. It reads local files,
calls no model and prints no request text. Use it before changing
`routing.classifier.mode`. `--history <file>` reads another log.

```
Classifier modes compared on ~/.aipp/history.jsonl (in effect: keywords)
Session starts: 212
  keywords \ structural   simple  moderate  complex
  simple                     140        31        2
  moderate                     4        18        6
  complex                      0         1       10
  rated differently: 44 (21%); higher in structural: 39, lower: 5
    simple -> moderate: 31 request(s); medians: 1200 conversation tokens, 0 tool result(s), 24 tool(s) offered
```

The numbers above are an illustration of the layout, not a measurement.
See `docs/classifier.md`.

## `aipp service template`

```bash
aipp service template [--platform systemd|launchd|windows]
```

Prints a service definition for a manual run-at-boot install, with the paths
of the current Node binary and CLI filled in. Without `--platform`, or with a
value that is not one of the three, the platform is detected. The install
hint is printed to stderr. `aipp service install` and `uninstall` do the
install for you; see [connect.md](connect.md).

## Stopping and restarting the gateway

A stop is orderly when it is asked for with `aipp stop`, or when the
process receives a stop signal: `Ctrl+C` (SIGINT) in its terminal on any
platform, SIGTERM from `systemctl stop`, `launchctl` or `kill`,
`Ctrl+Break` on Windows, or its terminal closing. The gateway then:

1. Stops accepting connections, on the gateway port and on the Claude Code
   proxy port. A request that still arrives on a kept-alive connection is
   answered `503` with `connection: close` and `retry-after: 1`.
2. Waits for the requests that are running, up to
   `server.shutdownGraceSeconds` (30 by default). It logs
   `shutdown: waiting up to 30 s for N running request(s)`.
3. Cuts the requests that are still running after that time
   (`shutdown: cutting N request(s) that did not finish in time`). A cut
   stream is recorded like one whose client left: outcome
   `client_cancelled`, with the output estimated from what was relayed.
4. Only then writes out the remaining usage events, sends a last batch to
   Tokemetry and closes its databases.

A second stop signal during step 2 ends the wait and goes to step 3; it does
not skip step 4. With `shutdownGraceSeconds: 0` running requests are cut at
once.

### `aipp stop`

```
aipp stop [--force] [--timeout SECONDS]
```

Stops the running gateway from any terminal, on every platform, and
returns when it has stopped. It does what one stop signal does;
`--force` does what a second signal does (running requests are cut at
once, step 4 still runs). The command prints what the gateway is waiting
for:

```
stopping the gateway (pid 18244, port 4100): waiting for 2 running request(s), up to 30 s
stopped
```

It waits for the grace period plus 20 seconds, or for `--timeout`
seconds, and exits 1 if the gateway is still there by then. Exit code 0
means the process has written everything and closed its files.

A gateway that is already stopping has closed its port, so it cannot be
asked anything more: a second `aipp stop`, with or without `--force`,
only waits for it. Decide on `--force` with the first call.

How it works: when the gateway starts listening it writes
`gateway-control.token` into the state directory, readable by the owner
only (`aipp doctor` checks it with the other private files). The file
holds the port, the process id and a random token made for that run.
`aipp stop` sends the token to `POST /api/shutdown` on the gateway's
port; the gateway refuses the route without it, so a web page or another
user of the machine cannot stop the gateway. Off loopback the route needs
the gateway access token as well. The file is removed as the last step of
the stop. After a kill it stays behind; `aipp stop` then reports that
the gateway of the file is not running, and the next start replaces it.
`aipp stop` looks in the state directory of its own environment
(`AIPP_HOME`), so it stops the gateway that uses the same one.

What happens after the stop depends on how the gateway was started:

| Started by                                | After `aipp stop`                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `aipp start` in a terminal                | Stays stopped.                                                            |
| `aipp service install` on Windows         | The supervisor starts it again within a minute: this is the restart.      |
| `aipp service install` on macOS (launchd) | launchd starts it again (`KeepAlive`): this is the restart.               |
| `aipp service install` on Linux (systemd) | Stays stopped (`Restart=on-failure`); `systemctl --user restart` instead. |

To stop a Windows install for good, run `aipp service uninstall` first
(the supervisor ends within a minute of it) and then `aipp stop`.

One gateway runs per state directory (Task 143). `aipp start` waits
for one that is stopping, up to its grace period and three minutes, and gives up
at once when the other gateway is at work (Task 145). The Windows
supervisor keeps the output of the run before as `gateway.log.previous` and
`gateway.err.log.previous`, and probes the port the running gateway wrote down.

To replace an installed supervisor by a newer one, run `aipp service install`
again. The running one sees at its next look, once a minute, that its script changed, and ends;
the new one waits for that. The gateway keeps running meanwhile. A supervisor
from before Task 147 does not look: for that one run `aipp service uninstall`,
wait until `supervisor.log` says that it has ended, and then install.

A spend file that cannot be read is kept as `<name>.damaged-<time>` and
reported; its cap starts from $0. Old rows of the sessions, traces and mesh
episode databases are removed after `logs.retentionDays`.

What a stream that is cut, or a request that arrives during the restart,
looks like to the client:

- **A request that finished inside the grace period** is complete and fully
  recorded. Nothing is visible to the client.
- **A stream cut at the end of the grace period** ends without its final
  event and the connection closes. Claude Code and Codex show this as an
  interrupted response; what was generated up to then was billed by the
  provider and is recorded as an estimate.
- **A new request while the gateway is stopping or down.** Through the
  Claude Code proxy, the request gets `502` (`the aipp gateway is not answering`) or `503` while the old process is still draining, and a refused
  connection between the old process exiting and the new one listening. A
  client that talks to the gateway port directly gets a refused connection
  in both cases. Claude Code retries failed requests by itself; whether its
  retries outlast the restart depends on how long the restart takes, which
  has not been measured.

So the smooth way to restart with a Claude Code session open is to do it
between turns: an idle session has no request running and loses nothing.

**Kills are not stops.** `kill -9`, `taskkill /F`, PowerShell's
`Stop-Process`, and ending the Windows Scheduled Task all terminate the
process without a signal: nothing above runs. Events already recorded are
safe, because each is committed to the outbox database before it is
exported. What is lost is the final usage event of every stream running at
that moment; its budget reservation stays open and is counted at its
reserved amount. On Windows use `aipp stop` instead of these; it is the
only orderly stop there besides `Ctrl+C` in the gateway's own terminal.

The service definitions that `aipp service template` prints give the
gateway 60 seconds to stop before it is killed (`TimeoutStopSec` for
systemd, `ExitTimeOut` for launchd; launchd's own default of 20 seconds
would be too short). Raise that value in the installed file when you raise
`server.shutdownGraceSeconds` above about 45. Docker waits 10 seconds by
default: run it with `--stop-timeout` or lower the grace period.

## `aipp tokemetry status|dlq|backfill`

```bash
aipp tokemetry status
aipp tokemetry dlq
aipp tokemetry redrive [--apply]
aipp tokemetry backfill [--since ISO] [--until ISO] [--history PATH] [--apply]
```

`status` prints the Tokemetry exporter's health. `dlq` prints the number of
dead-lettered events and, for the first 50, each event id and its last error.
Both read the local outbox (`<home>/tokemetry-outbox.db`) and send nothing.

`redrive` (Task 103) prints the dead-lettered events per error. With
`--apply` it puts all of them back in the queue, with a fresh retry age, and
the running gateway's exporter sends them. Use it after an outage longer
than `integrations.tokemetry.retry.maxAgeDays`, or after fixing whatever the
server rejected. An event the server still rejects is dead-lettered again.

`backfill` (Task 91) finds requests in `history.jsonl` that Tokemetry never
received, for example ones made while export was off, and prints them per
model. With `--apply` it queues them in the outbox, and the running gateway's
exporter sends them. It skips subscription traffic (the Claude Code collector
reports it), any request already in the outbox, and entries outside
`--since`/`--until`; a rerun queues nothing new.
See [integrations/tokemetry.md](integrations/tokemetry.md).

## HTTP routes

### Health and readiness

Two questions, two routes.

`GET /health` asks whether the process answers. It is always 200 while the
gateway runs, and it checks nothing.

`GET /readyz` asks whether the gateway can do its work. It runs these
checks, none of which uses the network:

| Check              | Passes when                                                                                                                                                                      | Otherwise                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `store:<name>`     | The local database answers a query. One check for each store in use: `sessions`, `traces`, and `budget`, `alerts`, `cache`, `mesh`, `tokemetry-outbox` when their feature is on. | fail                                                                                             |
| `price-snapshot`   | A price snapshot is present and not past its expiry. Only when Tokemetry pricing is configured.                                                                                  | warn: costs are recorded as unknown or at old prices                                             |
| `proxy`            | The Claude Code proxy listens and its authority certificate is valid for more than `server.readiness.certificateWarnDays`. Only when `proxy.enabled` is on.                      | fail when it does not listen or the certificate has expired; warn when the certificate ends soon |
| `tokemetry-outbox` | No dead-lettered events, and no more than `server.readiness.outboxPendingWarn` waiting.                                                                                          | warn                                                                                             |

The answer is `ready` when every check passes, `degraded` when one warns
and `not_ready` when one fails. Only `not_ready` is HTTP 503: a warning
means the gateway works with a known defect, and a script that waits for
200 should not be held up by it.

The shape of the answer, here with a price snapshot that has expired
(other checks left out):

```json
{
  "status": "degraded",
  "checks": [
    { "name": "store:sessions", "status": "pass", "detail": "answers" },
    {
      "name": "price-snapshot",
      "status": "warn",
      "detail": "fetched 72.0 h ago, past its expiry"
    }
  ]
}
```

The list of checks names local stores and certificate dates, so it is
given under the same rule as the dashboard: to every caller of a
loopback-bound gateway, and off loopback only with the access token.
Anyone else gets `{"status":"..."}` alone. Unlike `/health`, `/readyz` is
subject to the `Host` and `Origin` checks, so address it as `127.0.0.1`
or `localhost` (or a name in `server.allowedHosts`).

### Metrics

`GET /metrics` gives counters, histograms and gauges for this process in
the Prometheus text format (version 0.0.4), so any collector that reads
that format can scrape it, and `curl` shows it as plain text. The gateway
only answers the request: it sends metrics nowhere. They are kept in
memory and start from zero with each start of the gateway.

The route follows the same rule as the dashboard: open to every caller of
a loopback-bound gateway, and off loopback only with the access token.

| Metric                                         | Type      | Labels                                            | Meaning                                                                                                                                                                   |
| ---------------------------------------------- | --------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aipp_requests_total`                          | counter   | `surface`, `outcome`                              | Client requests. Errors by category are the outcomes other than `success` (`budget_exceeded`, `policy_rejected`, `client_cancelled`, ...).                                |
| `aipp_request_duration_seconds`                | histogram | `surface`                                         | Duration of a client request: the durations of its attempts added up. Waiting between attempts is not included.                                                           |
| `aipp_attempts_total`                          | counter   | `provider`, `outcome`                             | Attempts. A request has one for each upstream call it made; a request refused before any call has one too, with the refusal as its outcome.                               |
| `aipp_attempt_duration_seconds`                | histogram | `provider`                                        | Duration of one attempt.                                                                                                                                                  |
| `aipp_time_to_first_token_seconds`             | histogram | `provider`                                        | Time from the start of an attempt to its first token, where it was measured.                                                                                              |
| `aipp_tokens_total`                            | counter   | `provider`, `kind`                                | Tokens the providers reported: `input` (without cached tokens, for every provider), `output`, `cache_read`, `cache_write_short`, `cache_write_long`; together all tokens. |
| `aipp_active_requests`                         | gauge     |                                                   | Client requests being handled now.                                                                                                                                        |
| `aipp_cooldowns_open`                          | gauge     |                                                   | Circuit breakers open now.                                                                                                                                                |
| `aipp_cooldown_retry_seconds`                  | gauge     | `provider`, `model`, `account`, `scope`, `reason` | Seconds until an open breaker lets a probe through. Present only while a breaker is open.                                                                                 |
| `aipp_sink_queue_depth`                        | gauge     | `sink`                                            | Usage events waiting to be written by each local tracker.                                                                                                                 |
| `aipp_sink_dropped_events`, `aipp_sink_errors` | gauge     | `sink`                                            | Events a tracker dropped, and its write errors, since start.                                                                                                              |
| `aipp_outbox_events`                           | gauge     | `state`                                           | Events in the Tokemetry outbox, `pending` and `dead`. Only when the Tokemetry export is on.                                                                               |
| `aipp_build_info`                              | gauge     | `version`                                         | Always 1; the label carries the running version.                                                                                                                          |

`surface` is `anthropic_messages`, `openai_responses` or `openai_chat`.
Model names, sessions, projects and anything from a request's content are
never labels: every distinct label value is kept in memory until the
gateway stops. As a backstop, a metric that reaches `metrics.maxSeries`
label combinations counts further ones under `other`.

The buckets of the histograms are settings
(`metrics.durationBucketsSeconds`, `metrics.firstTokenBucketsSeconds`).

### All routes

Every route the gateway serves. The gateway listens on `server.host` and
`server.port` (default `127.0.0.1:4100`).

Authorization depends on where the gateway is bound. On a loopback host every
caller is local and no token is needed. On any other host the gateway access
token is required on every route below except `/health` and `/healthz`. A
client presents the token in the `x-aipp-token` header, as
`Authorization: Bearer <token>`, or in `x-api-key`. The gateway removes its
own token before anything is forwarded upstream.

`/readyz` is open in the same way, but without authorization it gives
only its one-word answer.

How an unauthorized request is refused differs by route:

- Inference routes (`POST /v1/*`, `GET /v1/models`, `POST /api/council`):
  401 `authentication_error`, in the error shape of the surface.
- The Codex pass-through: 401.
- The dashboard, `/api/*`, `/metrics` and the mesh and memory routes: 403.

| Method | Path                        | Returns                                                                                                                                                                                                                                                                                                       | Auth off loopback |
| ------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| GET    | `/health`, `/healthz`       | `{"status":"ok","service":"aiproviderproxy"}`. `/healthz` is an alias.                                                                                                                                                                                                                                        | None              |
| GET    | `/readyz`                   | Readiness: `{"status":"ready"}`, `"degraded"` or `"not_ready"`. 200 unless a check failed, then 503. With authorization the answer also lists each check. See [Health and readiness](#health-and-readiness).                                                                                                  |
| GET    | `/metrics`                  | The process's metrics in the Prometheus text format. 404 when `metrics.enabled` is off. See [Metrics](#metrics).                                                                                                                                                                                              |
| POST   | `/v1/messages`              | Anthropic Messages request.                                                                                                                                                                                                                                                                                   | Token             |
| POST   | `/v1/messages/count_tokens` | Token count for an Anthropic Messages body; the body must be JSON with a string `model`.                                                                                                                                                                                                                      | Token             |
| POST   | `/v1/responses`             | OpenAI Responses request.                                                                                                                                                                                                                                                                                     | Token             |
| POST   | `/v1/chat/completions`      | OpenAI Chat Completions request.                                                                                                                                                                                                                                                                              | Token             |
| GET    | `/v1/models`                | The model list.                                                                                                                                                                                                                                                                                               | Token             |
| POST   | `/v1/estimate`              | Cost estimate for a Chat-shaped body (JSON with a string `model`). Priced from the Tokemetry snapshot when it has the model, otherwise unpriced. Limited to 60 requests per minute per client (429 `rate_limited` beyond). 400 for an unknown model.                                                          | Token             |
| POST   | `/api/council`              | Runs the council on one question. 403 when `council.enabled` is false. Spends API money, so it is gated like inference. See [council.md](council.md).                                                                                                                                                         | Token             |
| GET    | `/`, `/dashboard`           | The local dashboard (HTML). See [dashboard.md](dashboard.md).                                                                                                                                                                                                                                                 |
| GET    | `/api/summary`              | Summary of every entry in the history log. The first request after startup scans the log once; later requests read only what was appended.                                                                                                                                                                    | Token (403)       |
| GET    | `/api/runs`                 | List of recorded runs, newest first: 100 by default, `?limit=N` up to 500, `?since=MS` (ms since the epoch) for only those from that time on. Never with request or response content: one run has it.                                                                                                         |
| GET    | `/api/runs/:id`             | One run by id, or 404 `run not found`. Content is included only when `contentLog.enabled` is true and the caller sends the content key (`x-aipp-content-key`, printed by `aipp content-log key`) or, off loopback, the access token; otherwise the run says `"contentLocked": true`.                          | Token (403)       |
| GET    | `/api/runs/:id/route`       | The attempts the request made, in order, from the routing log: `{"id", "attempts": [...]}`. An empty list when the log has no record of it. Never content.                                                                                                                                                    |
| GET    | `/api/sessions`             | The sessions among the newest 5,000 requests, most recently active first (at most 50). Never content.                                                                                                                                                                                                         |
| GET    | `/api/sessions/:id`         | One session's requests, oldest first (at most 500): `{"sessionId", "runs": [...]}`. Never content.                                                                                                                                                                                                            |
| GET    | `/api/exporter`             | Tokemetry exporter health: `pending`, `oldestPendingAgeMs` (when anything is pending), `exported`, `dead`, `expired`, `healthy`. Without an outbox: zeros and `healthy: true`.                                                                                                                                | Token (403)       |
| GET    | `/api/exporter/dead`        | The outbox's dead letters: `total`, `byError` and the oldest 50 `rows`, without payloads.                                                                                                                                                                                                                     |
| POST   | `/api/exporter/redrive`     | Puts every dead letter back in the queue, like `aipp tokemetry redrive`; answers `{"revived": N}`. 404 when the export is off.                                                                                                                                                                                |
| GET    | `/api/subscription-windows` | `enabled`, `thresholds` and the latest window snapshots. See [subscription-windows.md](subscription-windows.md).                                                                                                                                                                                              | Token (403)       |
| GET    | `/api/budget`               | Budget status, or `{"enabled":false}` when budgets are not wired. See [budget.md](budget.md).                                                                                                                                                                                                                 | Token (403)       |
| GET    | `/api/overflow`             | The overflow mode, the monthly cap, and what this month has booked and reserved of it.                                                                                                                                                                                                                        |
| GET    | `/api/conformance`          | The last conformance probe and what changed. See [conformance-probe.md](conformance-probe.md).                                                                                                                                                                                                                |
| POST   | `/api/conformance/run`      | Without `approveUsd` in the body: the plan and its estimate, nothing sent. With it: runs the probe if the estimate is within that amount, else 409. Spends API money, so it is gated like inference. 501 without a target.                                                                                    |
| GET    | `/api/cache-health`         | Prompt-cache reuse per session. See [cache-health.md](cache-health.md).                                                                                                                                                                                                                                       |
| POST   | `/api/shutdown`             | Starts an orderly stop; needs the control token of this run. Used by `aipp stop`. See [Stopping and restarting the gateway](#stopping-and-restarting-the-gateway).                                                                                                                                            |
| GET    | `/v1/mesh/stats`            | Mesh store statistics. 404 `mesh is disabled` unless `mesh.enabled` is true.                                                                                                                                                                                                                                  | Token (403)       |
| GET    | `/v1/memory/semantic`       | `{"atoms": [...]}` from the semantic memory. Same 404 rule as mesh stats.                                                                                                                                                                                                                                     | Token (403)       |
| GET    | `/v1/memory/episodic`       | `{"events": [...]}` from the episodic memory; optional `?session=<id>` filter. Same 404 rule as mesh stats.                                                                                                                                                                                                   | Token (403)       |
| any    | `/backend-api/codex/*`      | The ChatGPT-login Codex pass-through: the request is forwarded unchanged to `chatgpt.com/backend-api/codex`, and the answer is streamed back. 403 when `providers.openai.subscriptionPassthrough` is false; 400 if the path leaves `/backend-api/codex/`. See [integrations/codex.md](integrations/codex.md). | Token (401)       |

Any other `GET /api/...` path answers 404 (`no dashboard route`) after the
token check. Any other path or method answers 404 `not_found_error` and is not
token-checked. POST bodies are limited in size and JSON depth before they are
parsed; an oversized body is rejected.

A request whose handler fails answers 500 with an `api_error` body, and the
gateway writes `[gateway] <METHOD> <path> failed: <reason>` (query string left
out) to its error log. A failure after the response has started closes the
connection instead, so a client never waits for a response that will not come.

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
