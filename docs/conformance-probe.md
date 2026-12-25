# The live conformance probe

Providers change their APIs. The probe sends a few minimal requests to
each model you list and checks that the answers still have the shape a
client relies on, so a change is noticed before a working session hits it.

It is off by default and has no targets by default, because every run
spends a little API money.

## Configuration

```json
{
  "conformance": {
    "enabled": false,
    "intervalHours": 168,
    "targets": [{ "model": "gpt-6-luna" }],
    "maxUsdPerRun": 0.05,
    "maxTokens": 512,
    "timeoutSeconds": 60
  }
}
```

| Setting          | Default | Meaning                                                                                   |
| ---------------- | ------- | ----------------------------------------------------------------------------------------- |
| `enabled`        | `false` | The schedule. Switching it on approves scheduled runs of up to `maxUsdPerRun` each.       |
| `intervalHours`  | `168`   | Time between scheduled runs, counted from the last run of either kind.                    |
| `targets`        | `[]`    | The models to probe, as a client names them. `project` is optional, for data-region rules. |
| `maxUsdPerRun`   | `0.05`  | A scheduled run whose estimate is above this does not start.                              |
| `maxTokens`      | `512`   | Output limit of each request. Models that think first need room.                                                             |
| `timeoutSeconds` | `60`    | Longest one request may take.                                                             |

Changes need a gateway restart.

## What is checked

Four requests per model, on the Chat Completions surface:

| Check         | Passes when                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------- |
| `completion`  | HTTP 200 with text.                                                                          |
| `usage`       | That same answer counts both prompt and completion tokens.                                   |
| `streaming`   | Chunks with text and a finish reason. A missing closing `[DONE]` is noted.                                  |
| `tool_call`   | A forced tool call names the tool and has a JSON object as arguments. Not asked of a model the catalogue lists without tools. For OpenAI models that take tools through the Responses API only, it is sent as a Messages request, the route their tool traffic takes.                        |
| `error_shape` | A temperature of -1 is refused with a 4xx that says what was wrong.     |

The prompt is fixed; no session content is sent. The response cache and
fallback models are switched off for these requests.

## Cost and credentials

- A run is priced before it starts, from the price snapshot. A model
  without a price is skipped, because its cost cannot be bounded.
- The estimate assumes every request uses its full output limit. The input
  side is a token estimate, so treat the amount as close, not exact.
- The probe sends no credential, so the gateway uses the provider's
  configured key. A subscription login is never used.
- Its requests are recorded like any others, under the client label
  `conformance-probe`.

## Running and reading it

```sh
aipp conformance run                     # the plan and its estimate; sends nothing
aipp conformance run --approve-usd 0.01  # run, if the estimate is within $0.01
# where local keys are required, the command sends the one in AIPP_KEY (Task 142)
aipp conformance status                  # the last run; reads a local file
```

Both exit with 1 when a check failed. `run` needs a running gateway.

The last run is also in `aipp doctor` (a warning per failing check), on
the [dashboard](dashboard.md) and at `GET /api/conformance`. The newest 20
runs are kept in `conformance.json` in the state directory.

A check that passed before and fails now, or fails the first time it is
seen, is logged and raised as a `conformance` alert when alerts are on. A
check that keeps failing is not raised again.

## Limits

- The probe goes through the gateway, so a failure can come from the
  provider or from the gateway's own translation.
- Only the Chat Completions surface is probed, except for the tool check of
  such OpenAI models.
