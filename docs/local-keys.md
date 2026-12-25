# Local keys

A local key gives one client of the gateway an identity: Claude Code,
Codex, a script, a project. A request that presents a key

- is recorded under the key's **label**, in the history log, the dashboard
  data and Tokemetry,
- may only ask for the **models** the key allows,
- is refused once the key has spent its **budget**.

A request without a key is served as before, unless you make keys
required.

## What a key is and is not

The gateway has one owner, and every key is the owner's own. A key says
which tool a request came from and holds that tool to limits you chose. It
is a guard against a runaway script or a tool using a model you did not
intend, not a wall between people:

- The key file is in your state directory. A program that runs as you can
  read and change it, as it can the rest of the configuration.
- There are no users, roles or TLS here.

Who may reach the gateway at all is decided elsewhere: the loopback bind,
the `Host` and `Origin` checks, and off loopback the gateway access token
(see [operator.md](operator.md)).

## Making and using a key

```
aipp key create codex --models "gpt-*,glm-5.2" --daily-usd 5 --monthly-usd 40
```

```
created the key "codex" (id 3f9a1c20)

  aippk_...

This is the only time the key is shown; aipp keeps its hash. ...
```

The key is shown once. aipp stores its SHA-256 in `local-keys.json`
(owner-only, checked by `aipp doctor`); a lost key cannot be recovered,
only revoked and replaced.

| Option            | Meaning                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `LABEL`           | What the key's requests are recorded under. Lower-case letters, digits, `.`, `_`, `-`; at most 48 characters. One valid key per label. |
| `--models A,B`    | The models the key may ask for. `*` stands for any run of characters. Without it: every model.                                         |
| `--daily-usd N`   | Most API spend per UTC day. Without it: no daily limit.                                                                                |
| `--monthly-usd N` | Most API spend per UTC calendar month. Without it: no monthly limit.                                                                   |

A client presents the key in the `x-aipp-key` header:

| Client                                         | How                                                                                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                                    | `ANTHROPIC_CUSTOM_HEADERS="x-aipp-key: KEY"` in its environment (or the `env` block of its settings).                                                      |
| Claude Code through the aipp proxy             | `proxy.clientKey` in the aipp configuration: the proxy adds the key to every request that has none. A project that sends its own key keeps it.             |
| Codex                                          | `env_http_headers = { "x-aipp-key" = "AIPP_KEY" }` in the provider's entry of `~/.codex/config.toml`, with the key in the `AIPP_KEY` environment variable. |
| curl, scripts, SDKs                            | The header `x-aipp-key: KEY`.                                                                                                                              |
| `aipp replay-eval` and the other eval commands | The `AIPP_KEY` environment variable.                                                                                                                       |

`aipp connect` does not write a key into a client's settings yet
(Task 135); add the line by hand.

The key never leaves the gateway: the header is taken off before a
request goes to a provider, and the proxy and the Codex pass-through drop
every `x-aipp-*` header as well.

## Listing and revoking

```
aipp key list
```

```
LABEL    ID        STATE    MODELS  TODAY          THIS MONTH       REQUESTS (MONTH)
codex    3f9a1c20  valid    gpt-*   $0.50 / $5.00  $12.40 / $40.00  311 (40 on a subscription)
scripts  91c0aa07  revoked  all     $0.00          $4.00            12
```

`--json` prints the same as data. Neither shows a key or its hash.

```
aipp key revoke codex        # by label or id
```

A key made or revoked while the gateway runs takes effect within a
second: the gateway looks at the key file again when it has changed. A
revoked key's record stays, so its past usage keeps its label; the label
itself can be used for a new key.

## What the gateway does with a key

`server.localKeys.mode` (changing it needs a restart):

| Mode                 | No key           | Valid key                   | Unknown or revoked key |
| -------------------- | ---------------- | --------------------------- | ---------------------- |
| `optional` (default) | served as before | recorded and held to limits | `401`                  |
| `required`           | `401`            | recorded and held to limits | `401`                  |
| `off`                | served           | ignored                     | ignored                |

The key is read on the routes that spend provider credentials: `POST
/v1/...`, `GET /v1/models`, `POST /api/council` and
`POST /api/conformance/run` (the `aipp` commands send the key in `AIPP_KEY`).
`/health` and the dashboard do not ask for one.

Roll-out without breaking running clients: leave the mode at `optional`,
give each client its key, watch `aipp key list` until nothing arrives
without a label (the dashboard's totals against the per-key numbers), then
set `required`.

Refusals, each in the error envelope of the surface the request came in
on:

| Case                        | Status | Error type             | Message                                                                     |
| --------------------------- | ------ | ---------------------- | --------------------------------------------------------------------------- |
| Unknown key                 | 401    | `authentication_error` | `the key in the x-aipp-key header is not a key of this gateway`             |
| Revoked key                 | 401    | `authentication_error` | `the key "codex" in the x-aipp-key header was revoked`                      |
| No key, mode `required`     | 401    | `authentication_error` | `this gateway requires a local key ...`                                     |
| Model not on the key's list | 403    | `permission_error`     | `the key "codex" may not use the model "claude-opus-5-5"; it allows: gpt-*` |
| Budget reached              | 429    | `rate_limit_error`     | `the key "codex" has reached its daily budget: $5.02 of $5.00`              |

### The model list

The list is checked against the model the request asks for, and against
a model override (`x-aipp-model`, see
[routing-control.md](routing-control.md)) when one is in force. It is not
checked against where routing then sends the request: a fallback or a
cascade step is the gateway's choice, not the client's. A policy rule that a
client's own header selects (`x-aipp-agent`, `x-aipp-agent-fingerprint`,
`x-aipp-task-type`) is the client's choice, so such a rule cannot lead to a
model that is not on the list (Task 142).

The list applies on `/v1/messages`, `/v1/messages/count_tokens`,
`/v1/chat/completions` and `/v1/responses`. It does not apply to the Codex pass-through
(`/backend-api/codex/...`), which relays the client's own ChatGPT
credential byte for byte and is not parsed.

### The budget

A key's spend is what its finished requests cost, priced as the budget
prices them (see [budget.md](budget.md)):

- Requests billed to a subscription are counted, not spent.
- A request that ended without usage (the client left, the stream broke) is
  booked at its estimated worst case, as it was probably billed (Task 143).
- A request whose model has no price is counted as "without a price" and adds
  nothing to the spend. It is never booked as $0 silently: `aipp key list`
  shows the count.
- The limit is checked before a request is sent, against the requests that have
  finished and the estimated cost of those that are running (Task 143). Like the
  gateway's budget it is a soft limit: the request that crosses it is sent, the
  next one is not. That goes for a retry too: after a dropped connection, which is
  booked at its estimate, there may be no room left for it.
- A request on the client's own plan costs nothing, so a budget never stops it
  (Task 145). When such a client asks for a model that is paid for, the budget
  counts. Counting tokens is free as well.
- When running requests leave no room, the message says what is spent and what is
  only reserved for them.
- A key with a budget needs prices. When aipp has none at all, the key is
  refused with a message that says so, instead of spending without a limit. That
  happens when the first such key is made while the gateway runs: restart it.

Spend is kept per label and UTC day in `local-key-spend.json` for 62
days, and written at most five seconds after it changes and when the
gateway stops. A label that is revoked and made again continues the
label's spend for the day and month.

## Where the label shows up

| Place                  | Field                                    |
| ---------------------- | ---------------------------------------- |
| `history.jsonl`        | `clientKey`                              |
| Dashboard summary data | `byClientKey` (requests and cost)        |
| Tokemetry              | `extra.gateway.client_key`               |
| Usage events (sinks)   | `clientKey`                              |
| `aipp key list`        | requests and spend, today and this month |

A council run (`POST /api/council`) is recorded under the caller's key,
and so is each request the council makes for it.

## A routing preset per key

```sh
aipp key create nightly-script --preset small
aipp policy explain claude-opus-5-5 --key nightly-script   # how it is routed
```

The key's requests are routed with that [preset](routing-control.md#routing-presets)
instead of the one in force for the gateway. Other clients are not affected.

- It sets `mode`, `complexity`, `classifier`, `cascade`,
  `crossProviderCascade` and `downgrade`. A preset's `retry` and
  `cooldown`, and the cascade's `triggerStatuses`, stay the gateway's:
  they steer the circuit breakers, which all clients share.
- The rules for data and money are never part of a preset.
- An override header of the request still goes first.
- A key whose preset is no longer in the configuration is refused (403).
  Routing it by the general settings could send it to a dearer model.
- The preset is fixed when the key is made. To change it, revoke the key and
  make another with the same label.

## A tool policy per key

With [tool authorization](configuration.md) on, `tools.clients` gives a key
its own policy by label:

```json
{
  "server": { "localKeys": { "mode": "required" } },
  "tools": {
    "enabled": true,
    "activePacks": ["code"],
    "clients": { "nightly-script": { "packs": ["read-only"] } }
  }
}
```

The entry goes before the one for the client surface, field by field: a key
with only `packs` keeps the surface's `agent`. For a key with an entry the
gateway reads no `X-Task-Type` or `X-Agent-Id` header, even with
`tools.trustClientHeaders` on.

Set the mode to `required`. Otherwise a client can leave its key out and gets
the policy of its surface; `aipp doctor` warns about that.

## Configuration

| Key                     | Default      | Meaning                                                                                                                           |
| ----------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `server.localKeys.mode` | `"optional"` | `off`, `optional` or `required`; see above. Needs a restart.                                                                      |
| `proxy.clientKey`       | `null`       | The key the proxy presents for requests without one. Inline or a credential reference (`{"type":"env","name":"AIPP_PROXY_KEY"}`). |

## Why connect does not write the key

`aipp connect claude` does not put a local key into Claude Code's settings
(decided 2026-12-23): the file is plain text, and aipp does not write its
gateway token there either. Through the aipp proxy, set `proxy.clientKey`
instead. `aipp connect codex --key-env NAME` writes only the variable's name.
