# Configuration reference

aipp reads one file, `~/.aiproviderproxy/config.json`. Set `$AIPP_HOME` to move
the whole home directory, or `$AIPP_CONFIG_PATH` to point at a different config
file (the file defaults to `<home>/config.json`).

Commands that change a setting (`preset use`, `preset clear`, `content-log on|off`,
`mesh on|off`) change that one in the file and keep the version before as
`config.json.bak`. Values from `AIPP_PORT`, `AIPP_HOST` and `AIPP_ROUTING_MODE` hold
for the running command only and are never written (Task 147).

Every field has a default, so `{}` is a valid config. Unknown keys are kept
rather than dropped; the loader reports them as warnings.

A file that is not valid JSON stops every command with an error that gives
the line and column (it never quotes the file, which may hold a token). aipp
does not fall back to defaults: that would run the gateway with budgets off
and no providers, and the next command that saves the config would write those
defaults over your file. Fix the file or restore `config.json.bak`.

The home directory and the private files in it (config, keys, tokens, logs,
databases and their `-wal`/`-shm` sidecars, evaluation reports) are
restricted to your user at every gateway start: mode 0700/0600 on Linux and
macOS; on Windows the access-control list is replaced with one inheritable
grant to you, so files created later are covered too. A home directory that is
a drive root or your user profile folder is left alone, and only the files are
restricted. `aipp doctor` lists any private file other users can read.

- `aipp config show` prints the effective config (your file merged with the
  defaults) with secrets redacted.
- `aipp config schema` prints the JSON Schema of the file, for editor
  completion. The same schema is shipped as `assets/config.schema.json`.

## Changing settings without a restart

A running gateway watches its configuration file. When you save a change,
the gateway reads the file again, checks it exactly as at start, and takes
over the settings that can change under a running process. A restart
interrupts every client that is talking through the gateway, so this is
the way to change routing or a budget while you work.

Applied at once:

| Settings                                                                                                         | Notes                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `models.overrides`                                                                                               |                                                                                                               |
| `routing.mode`, `routing.cascade`, `routing.complexity`, `routing.classifier`, `routing.crossProviderCascade`    |                                                                                                               |
| `routing.eligibility`, `routing.contentUse`, `routing.dataRegion`                                                |                                                                                                               |
| `routing.retry`, `routing.downgrade`, `routing.continuation`, `routing.cooldown`                                 | Circuit breakers that are open stay open.                                                                     |
| `routing.requestOverrides`                                                                                       | Overrides already kept for a session stay kept.                                                               |
| `routing.secretScan`                                                                                             | Applies to the next request.                                                                                  |
| `routing.preset`, `routing.presets`                                                                              | A preset sets only routing settings of this list. Sessions pinned under other routing settings are re-routed. |
| `protocols.openaiResponses`, `protocols.chatStreamUsage`, `protocols.chatDefaultMaxTokens`                       |                                                                                                               |
| `budget.*` except `enabled`, `useTokemetryPricing`, `pricingTtlMinutes`, `unpriced`, `admission`                 | Limits, thresholds, what happens on a breach.                                                                 |
| `alerts.*` except `enabled`, `webhookUrl`, `webhookAllowPrivateNetwork`, `desktopNotifications`, `retentionDays` |                                                                                                               |
| `anomaly.*` and `cache.*` except `enabled`                                                                       |                                                                                                               |

Everything else waits for the next restart, and the gateway keeps the
value it started with: the address and port, the access token, providers
with their keys and base URLs, the proxy, Tokemetry, storage, the
overflow settings under `routing.dynamic`, the policy file, tool
authorization, metrics and logs. These are bound when the gateway starts
(a port, an open database, an adapter with its key, the list of addresses
the gateway may connect to), and half of such a change applied would be
worse than none.

The gateway says what it did in its log, one line each:

```text
config: reloaded C:\Users\you\.aiproviderproxy\config.json; applied: routing.mode
config: these settings differ from ...config.json and take effect at the next restart of the gateway: server.port
config: ...config.json was not applied, and the gateway keeps running with the configuration it has: <reason>
```

A file that is not valid JSON, or does not pass the checks, changes
nothing: the gateway keeps running with the last configuration that was
valid, and says why once for that version of the file. Correct the file
and it is read again.

Details:

- The file is checked every `server.configReload.pollSeconds` (default 5)
  by its modification time and size, and read once it looks the same on
  two checks in a row, so a save takes up to about 10 seconds to apply.
- A request that is already running when the change arrives uses the new
  values from its next step on. Nothing is restarted or cut.
- The log names the settings that changed. It never shows their values.
- `server.configReload.enabled: false` turns the watching off. That
  setting itself needs a restart.
- The policy file (`policy.yaml`) is not watched.

## Credential references

Secrets are never written into the config. A field that takes a credential
(`providers.<id>.credential`, `integrations.tokemetry.credential`,
`integrations.tokemetry.limits.credential`, `server.accessToken`) takes one of
these references:

| Form                                                    | Meaning                                                                                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `{ "type": "env", "name": "MY_KEY" }`                   | Read the secret from an environment variable.                                                                                                                                                                |
| `{ "type": "file", "path": "/path/to/key" }`            | Read the secret from a file.                                                                                                                                                                                 |
| `{ "type": "dotenv", "path": "<file>", "name": "KEY" }` | Read one entry of a dotenv file, so several keys share one user-only file such as `~/.aiproviderproxy/secrets.env`. An empty or absent entry means no key yet. `name` must match `[A-Za-z_][A-Za-z0-9_.-]*`. |

`server.accessToken` also accepts an inline string, which is deprecated.

## `version`

| Field     | Default | Meaning                                   |
| --------- | ------- | ----------------------------------------- |
| `version` | `1`     | Config schema version. Only `1` is valid. |

## `server`

The gateway's listen address and access token. Binding to a non-loopback host
requires a token; see [operator.md](operator.md) for which routes the token
protects.

| Field                                  | Default       | Meaning                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.port`                          | `4100`        | Listen port (1-65535).                                                                                                                                                                                                                                                                       |
| `server.host`                          | `"127.0.0.1"` | Listen host.                                                                                                                                                                                                                                                                                 |
| `server.accessToken`                   | `null`        | Gateway access token: a credential reference (preferred) or an inline string (deprecated). `null` means no token.                                                                                                                                                                            |
| `server.allowedHosts`                  | `[]`          | Extra names accepted in the `Host` header of a loopback-bound gateway, besides `127.0.0.1`, `localhost` and `::1`. Any other name is refused with 403 (DNS-rebinding defence).                                                                                                               |
| `server.localKeys.mode`                | `"optional"`  | Local keys, an identity per client (`x-aipp-key`, `aipp key create`): `optional` serves a request without a key as before and refuses an unknown or revoked key; `required` makes inference need a valid key; `off` ignores the header. Needs a restart. See [local-keys.md](local-keys.md). |
| `server.allowedOrigins`                | `[]`          | Browser origins (`scheme://host[:port]`) allowed to call the gateway. A request carrying any other `Origin` than the gateway's own is refused with 403.                                                                                                                                      |
| `server.requireJsonContentType`        | `true`        | POST requests must send `content-type: application/json`; anything else is refused with 415.                                                                                                                                                                                                 |
| `server.shutdownGraceSeconds`          | `30`          | How long a stopping gateway waits for running requests before it cuts them (0-3600). `0` cuts at once. A second stop signal ends the wait. See [operator.md](operator.md#stopping-and-restarting-the-gateway).                                                                               |
| `server.maxConnections`                | `1000`        | Connections open at once (1-100000); a further one is closed.                                                                                                                                                                                                                                |
| `server.configReload.enabled`          | `true`        | Watch the configuration file and apply valid changes while the gateway runs. See [Changing settings without a restart](#changing-settings-without-a-restart).                                                                                                                                |
| `server.configReload.pollSeconds`      | `5`           | Seconds between checks of the file (1-3600).                                                                                                                                                                                                                                                 |
| `server.readiness.certificateWarnDays` | `14`          | `/readyz` warns when the Claude Code proxy's certificate ends within this many days (0-3650). An expired certificate makes the gateway not ready. See [operator.md](operator.md#health-and-readiness).                                                                                       |
| `server.readiness.outboxPendingWarn`   | `10000`       | `/readyz` warns when more events than this wait in the Tokemetry outbox. Dead-lettered events warn at any count.                                                                                                                                                                             |

See [operator.md](operator.md#http-routes).

## `proxy`

The Claude Code HTTPS proxy (Task 82, D-022), which Claude Code uses instead of
`ANTHROPIC_BASE_URL` so Remote Control stays available while aipp routes its
requests. On by default: the gateway starts it and, on its first start,
creates its authority and token, which nothing trusts until `aipp connect
claude` names them in Claude Code's settings. Loopback only: a non-loopback
host is refused at startup. Unknown keys are rejected in this section.

| Field             | Default       | Meaning                                                                                                                                                                            |
| ----------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `proxy.enabled`   | `true`        | Start the proxy.                                                                                                                                                                   |
| `proxy.host`      | `"127.0.0.1"` | Proxy listen host.                                                                                                                                                                 |
| `proxy.port`      | `4101`        | Proxy listen port (1-65535).                                                                                                                                                       |
| `proxy.clientKey` | `null`        | The local key the proxy presents for requests that bring none, so Claude Code in proxy mode has an identity. Inline or a credential reference. See [local-keys.md](local-keys.md). |

See [remote-control.md](remote-control.md) and
[architecture/decisions/D-022-claude-proxy.md](architecture/decisions/D-022-claude-proxy.md).

## `protocols`

Which client surfaces the gateway accepts.

| Field                                          | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocols.anthropicMessages`                  | `true`  | Anthropic Messages surface.                                                                                                                                                                                                                                                                                                                                             |
| `protocols.openaiChat`                         | `true`  | OpenAI Chat Completions surface.                                                                                                                                                                                                                                                                                                                                        |
| `protocols.chatDefaultMaxTokens`               | `4096`  | The output cap sent to Anthropic for a Chat Completions request that names neither `max_completion_tokens` nor `max_tokens` (Anthropic requires a cap). When it is applied, the response carries `max_tokens(default)` in `x-aipp-transform`. Raise it if long answers end with `finish_reason: length`; a larger cap also enlarges the budget reservation per request. |
| `protocols.chatStreamUsage`                    | `true`  | On a streamed Chat Completions request relayed to a chat provider as it is, add `stream_options.include_usage` so the provider reports token usage, and take the extra usage chunk out of the stream when the client did not ask for it. Declared as `stream_options(usage)` in `x-aipp-transform`. Turn off for a provider that rejects `stream_options`.              |
| `protocols.openaiResponses.enabled`            | `true`  | OpenAI Responses surface.                                                                                                                                                                                                                                                                                                                                               |
| `protocols.openaiResponses.allowedHostedTools` | `[]`    | Hosted-tool types (`web_search`, `file_search`, ...) allowed to pass through to a direct OpenAI upstream that executes them. Empty means every hosted tool is rejected with a capability error; the gateway never emulates them.                                                                                                                                        |

See [integrations/openai.md](integrations/openai.md).

## `providers`

A map from provider id to its settings. The built-in ids with their own entry
type are `anthropic`, `openai`, `zai`, `google`, `ollama` and `bedrock`. Any
other id is validated as a generic provider entry (for an OpenAI-compatible
custom provider). An entry for a provider id that has no adapter is ignored
with a startup warning. Unknown keys inside an entry are kept.

Fields common to every `providers.<id>` entry:

| Field                                        | Default                          | Meaning                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers.<id>.enabled`                     | `true`                           | `false` turns the provider off. Requests for its models are answered with an error that names the setting, and it is never used as a fallback.                                                                                                                              |
| `providers.<id>.baseUrl`                     | unset                            | Send this provider's traffic to another endpoint. Must be `https` unless `allowPrivateNetwork` is set; every connection is still checked by the egress guard.                                                                                                               |
| `providers.<id>.credential`                  | unset                            | Where the API key comes from (a credential reference). Without it the provider's own variable (`OPENAI_API_KEY`, ...) is used.                                                                                                                                              |
| `providers.<id>.accounts.<label>.credential` | unset                            | A further API key of the provider, as a credential reference. Tried when the ones before it are rate limited or refused. See [providers.md](providers.md#several-keys-for-one-provider).                                                                                    |
| `providers.<id>.allowPrivateNetwork`         | `false`                          | Opt in to a private, loopback or plain-http base URL for this provider. Otherwise SSRF validation rejects private destinations.                                                                                                                                             |
| `providers.<id>.credentialMode`              | unset (`client-passthrough`)     | `client-passthrough` forwards a client's own credential, but only on a native, primary route to the provider it belongs to. `configured` always uses the configured key and ignores client credentials.                                                                     |
| `providers.<id>.kind`                        | unset                            | `openai-compatible` defines a provider that has no adapter of its own: `providers.<id>` then speaks Chat Completions at `baseUrl` (required) and its models are named `<id>/<model>`. Ignored on a built-in provider. See [providers](providers.md#a-provider-of-your-own). |
| `providers.<id>.displayName`                 | the id                           | Name shown for a provider defined with `kind`.                                                                                                                                                                                                                              |
| `providers.<id>.capabilities`                | streaming and tools              | For a provider defined with `kind`: `streaming`, `tools`, `vision`, `promptCaching`, `reasoning`, each `true` or `false`.                                                                                                                                                   |
| `providers.<id>.limits.budgetUsd`            | unset                            | USD per `period`; reaching it skips the provider until the period ends.                                                                                                                                                                                                     |
| `providers.<id>.limits.period`               | `"1mo"`                          | One of `1d`, `7d`, `30d`, `1mo`. `1d` and `1mo` are UTC calendar periods; `7d` and `30d` roll by UTC day.                                                                                                                                                                   |
| `providers.<id>.limits.rpm`                  | unset                            | Requests per minute.                                                                                                                                                                                                                                                        |
| `providers.<id>.limits.tpm`                  | unset                            | Tokens per minute, input (cached included) plus output.                                                                                                                                                                                                                     |
| `providers.<id>.limits.models`               | unset (all)                      | Allowed models; a trailing `*` matches a prefix.                                                                                                                                                                                                                            |
| `providers.<id>.limits.alertThresholds`      | `[50, 80, 95]`                   | Percent-of-budget thresholds that alert once per period.                                                                                                                                                                                                                    |
| `providers.<id>.prepaid.amountUsd`           | unset                            | Money put on this provider's prepaid account, in USD.                                                                                                                                                                                                                       |
| `providers.<id>.prepaid.asOf`                | unset                            | The date (or datetime with offset) `amountUsd` was true. `aipp balance` subtracts aipp's recorded spend since then to estimate what is left, for providers without a balance API.                                                                                           |
| `providers.<id>.timeouts.connectMs`          | `10000`                          | Longest wait, in ms, for the connection to the provider to open. A request that times out here was never sent and is retried.                                                                                                                                               |
| `providers.<id>.timeouts.firstByteMs`        | `300000` (`ollama`: `600000`)    | Streamed requests: longest wait for the response headers.                                                                                                                                                                                                                   |
| `providers.<id>.timeouts.requestMs`          | `600000`                         | Requests that are not streamed: longest wait for the complete answer.                                                                                                                                                                                                       |
| `providers.<id>.timeouts.streamIdleMs`       | `300000` (`anthropic`: `120000`) | Streamed requests: longest silence between two chunks. Past it the stream ends with an error event.                                                                                                                                                                         |

A provider over a limit is skipped in routing; only API spend counts, never
subscription use. `limits`, `prepaid` and `timeouts` reject unknown keys.

Each `timeouts` value overrides the provider adapter's default; unset values
keep it. A request that times out after it was sent (`firstByteMs`,
`requestMs`, `streamIdleMs`) is not retried and does not fall back to another
model, because the provider may still be producing, and billing, the answer.
Timeouts fire up to a second late. Raise `firstByteMs` for a model that
thinks for minutes before its first token; see
[streaming](architecture/streaming.md#timeouts).

Fields specific to one provider:

| Field                                         | Default              | Meaning                                                                                                                                                          |
| --------------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers.anthropic.subscriptionPassthrough` | unset (`true`)       | Forward a Claude subscription OAuth token sent by the client, on the native Anthropic route only. When `false` such a request is refused with an explanation.    |
| `providers.openai.subscriptionPassthrough`    | unset (`true`)       | Forward a ChatGPT-login Codex's own traffic, unchanged, to `chatgpt.com/backend-api/codex`. `false` refuses it.                                                  |
| `providers.openai.responsesModels`            | unset (`["gpt-6*"]`) | Models whose Messages requests are sent to OpenAI's Responses API instead of Chat Completions; a trailing `*` matches any rest.                                  |
| `providers.zai.codingPlan.enabled`            | `false`              | Z.ai Coding Plan gate. There is no implementation behind it and startup validation rejects enabling it.                                                          |
| `providers.bedrock.region`                    | unset                | The AWS Region (for example `us-east-1`) whose Bedrock Runtime endpoint is used.                                                                                 |
| `providers.bedrock.profile`                   | unset                | Profile of the shared AWS credentials file to sign with when no key is in the environment. A name, never a key. Default: `AWS_PROFILE`, else `default`.          |
| `providers.bedrock.inferenceProfile`          | `us`                 | Cross-Region inference profile Claude models are called through (`us`, `eu`, `jp`, `au`, `apac`, `ca`, `us-gov`, `global`). Decides where the data is processed. |
| `providers.bedrock.models`                    | `{}`                 | Anthropic model id to Bedrock model id, where the naming rule does not fit. See [integrations/claude-platforms.md](integrations/claude-platforms.md).            |
| `providers.bedrock.dropBetas`                 | built-in list        | Beta-flag prefixes not forwarded to Bedrock; replaces the built-in list.                                                                                         |
| `providers.vertex.project`                    | unset                | Google Cloud project id. Default: `ANTHROPIC_VERTEX_PROJECT_ID`, `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT`, else the credentials file.                            |
| `providers.vertex.location`                   | `global`             | `global`, `us`, `eu` or a region. Default: `CLOUD_ML_REGION`, else `global`.                                                                                     |
| `providers.vertex.credentialsFile`            | unset                | Path of a Google credentials file. Default: `GOOGLE_APPLICATION_CREDENTIALS`, else gcloud's own file.                                                            |
| `providers.vertex.models`                     | `{}`                 | Anthropic model id to Vertex model id, where the naming rule does not fit.                                                                                       |
| `providers.vertex.dropBetas`                  | built-in list        | Beta-flag prefixes not forwarded to Vertex; replaces the built-in list.                                                                                          |

See [subscription-credentials.md](subscription-credentials.md),
[provider-limits.md](provider-limits.md), [balance.md](balance.md),
[integrations/openai.md](integrations/openai.md),
[integrations/codex.md](integrations/codex.md),
[integrations/zai.md](integrations/zai.md) and
[integrations/bedrock.md](integrations/bedrock.md).

## `models`

| Field                         | Default                       | Meaning                                                                                                                                |
| ----------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `models.overrides`            | `{}`                          | Map from a requested model name to the model name to use instead (string to string). The response declares it in `x-aipp-model-alias`. |
| `models.catalogue.refreshUrl` | `https://models.dev/api.json` | The one address `aipp models refresh` contacts. Nothing is fetched unless that command runs.                                           |
| `models.catalogue.format`     | `models-dev`                  | Format of the download: `models-dev` or `aipp`.                                                                                        |
| `models.catalogue.sha256`     | unset                         | SHA-256 of the only download a refresh accepts.                                                                                        |
| `models.catalogue.maxAgeDays` | `60`                          | `aipp doctor` warns when the catalogue's facts are older than this.                                                                    |
| `models.catalogue.overrides`  | `[]`                          | Your own model records (provider, id, limits, capabilities); each wins over the catalogue field by field.                              |

The catalogue decides which models routing may move a request to. See
[model-catalogue.md](model-catalogue.md).

## `routing`

How a request picks its provider and model, and what happens when a hop fails.
`routing.mode` selects the strategy; the nested sections tune it.

| Field                                                  | Default                                     | Meaning                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routing.mode`                                         | `"standard"`                                | One of `standard`, `cascade`, `auto`, `passthrough`, `complexity`.                                                                                                                                                                                                                                |
| `routing.complexity.simple` / `.moderate` / `.complex` | unset                                       | In `complexity` and `auto` modes, the model (id or alias) for prompts classified into that tier. An unset tier keeps the requested model.                                                                                                                                                         |
| `routing.classifier.*`                                 | see `docs/classifier.md`                    | How a request is rated `simple`, `moderate` or `complex`: the mode (`keywords` or `structural`), the thresholds, the word groups and the size steps. The defaults rate as before Task 111.                                                                                                        |
| `routing.cascade.models`                               | unset                                       | In `cascade` mode, the escalation chain: the first model is tried first, the rest are fallbacks in order. Unset keeps the requested model.                                                                                                                                                        |
| `routing.crossProviderCascade.enabled`                 | `false`                                     | Enable the cross-provider cascade.                                                                                                                                                                                                                                                                |
| `routing.crossProviderCascade.triggerStatuses`         | `[429, 529, 503]`                           | Upstream HTTP statuses that trigger a move to the next provider.                                                                                                                                                                                                                                  |
| `routing.crossProviderCascade.providers`               | `[]`                                        | Ordered provider ids to try; the primary first, the rest are fallbacks.                                                                                                                                                                                                                           |
| `routing.crossProviderCascade.modelMapping`            | `{}`                                        | Custom `[from][to][model]` mappings overlaid on the built-in ones.                                                                                                                                                                                                                                |
| `routing.cooldown.enabled`                             | `true`                                      | Per-provider cooldown circuit breaker.                                                                                                                                                                                                                                                            |
| `routing.cooldown.allowedFails`                        | `3`                                         | Failures allowed inside the window (minimum 1).                                                                                                                                                                                                                                                   |
| `routing.cooldown.windowSeconds`                       | `60`                                        | Length of the failure-counting window, in seconds (minimum 1).                                                                                                                                                                                                                                    |
| `routing.cooldown.cooldownSeconds`                     | `120`                                       | Cooldown length, in seconds (minimum 1).                                                                                                                                                                                                                                                          |
| `routing.cooldown.rateLimitSeconds`                    | `60`                                        | How long a rate-limited account and model is skipped when the provider's 429 names no time (minimum 1).                                                                                                                                                                                           |
| `routing.cooldown.maxRetryAfterSeconds`                | `3600`                                      | Longest provider `retry-after` that is believed, in seconds (minimum 1).                                                                                                                                                                                                                          |
| `routing.cooldown.minFailureRatio`                     | `0.5`                                       | Share of calls in the window that must have failed before the count opens the breaker (0 to 1). See [provider-health.md](provider-health.md).                                                                                                                                                     |
| `routing.downgrade.enabled`                            | `false`                                     | Budget-driven auto-downgrade to a cheaper model.                                                                                                                                                                                                                                                  |
| `routing.downgrade.thresholdPercent`                   | `80`                                        | Percent threshold (minimum 0) at which the downgrade applies.                                                                                                                                                                                                                                     |
| `routing.downgrade.mapping`                            | `{}`                                        | Map from a model to the cheaper model to use (string to string).                                                                                                                                                                                                                                  |
| `routing.retry.maxRetries`                             | `2`                                         | Pre-stream same-model retries (minimum 0).                                                                                                                                                                                                                                                        |
| `routing.retry.baseDelayMs`                            | `250`                                       | Base backoff delay, in ms (minimum 0).                                                                                                                                                                                                                                                            |
| `routing.retry.maxDelayMs`                             | `4000`                                      | Maximum backoff delay, in ms (minimum 0).                                                                                                                                                                                                                                                         |
| `routing.retry.jitter`                                 | `true`                                      | Add jitter to the backoff.                                                                                                                                                                                                                                                                        |
| `routing.policy.enforce`                               | `false`                                     | Apply the agent-routing policy file (`<home>/policy.yaml`) to live requests. A file that is missing, unreadable, of another version or with an unknown key is not applied, and startup and `aipp doctor` say why (see [operator.md](operator.md#the-policy-file)).                                |
| `routing.session.ttlMinutes`                           | `120`                                       | In `complexity`, `auto` and `cascade` modes a session keeps the model its first turn was routed to; this is how long a pin lasts. Sessions are identified by `x-aipp-session-id` or `x-claude-code-session-id`.                                                                                   |
| `routing.session.maxSessions`                          | `2000`                                      | Maximum pinned sessions.                                                                                                                                                                                                                                                                          |
| `routing.session.breakOnCompaction`                    | `false`                                     | Re-route a pinned session after a context compaction.                                                                                                                                                                                                                                             |
| `routing.continuation.onBoundState`                    | `"reject"`                                  | Provider-bound conversation state (signed thinking, encrypted reasoning) is refused on a hop that would drop or replay it elsewhere (`reject`), or dropped with a declared transform (`transform`).                                                                                               |
| `routing.requestOverrides.enabled`                     | `true`                                      | Honour the request override headers (`x-aipp-model`, `x-aipp-cache`, `x-aipp-fallback`, `x-aipp-dynamic`). See [routing-control.md](routing-control.md).                                                                                                                                          |
| `routing.requestOverrides.allow`                       | `["model", "cache", "fallback", "dynamic"]` | The kinds of override that are honoured; the others are ignored and named in the response.                                                                                                                                                                                                        |
| `routing.presets`                                      | `{}`                                        | Named sets of routing settings (Task 119). See [routing-control.md](routing-control.md#routing-presets).                                                                                                                                                                                          |
| `routing.preset`                                       | unset                                       | The preset in force; switch with `aipp preset use NAME`.                                                                                                                                                                                                                                          |
| `routing.sessionClasses.mode`                          | `off`                                       | `shadow` records, per session, the class of its requests (background, subagent, long context) and where a route per class would send them (Task 119). Nothing is moved. See [routing-control.md](routing-control.md#session-classes-shadow-mode) for the other `routing.sessionClasses` settings. |
| `routing.secretScan.enabled`                           | `true`                                      | Look for key-shaped text in a request before it goes to a provider other than the one it named (Task 120). Never for a request on a subscription. See [secret-scan.md](secret-scan.md).                                                                                                           |
| `routing.secretScan.action`                            | `log`                                       | What happens then: `log` (send, record rule and count), `redact` (send with markers) or `refuse` (skip that provider).                                                                                                                                                                            |
| `routing.secretScan.providers`                         | `{}`                                        | The action per provider id; also `allow` for no scan.                                                                                                                                                                                                                                             |
| `routing.secretScan.generic`                           | off                                         | A rule for `name = long random value`. Many false positives; see the measurements in secret-scan.md.                                                                                                                                                                                              |
| `routing.eligibility`                                  | `[]`                                        | Eligibility records; see below.                                                                                                                                                                                                                                                                   |
| `routing.dataRegion.default`                           | `["us", "eu", "global", "local"]`           | Regions allowed for a project with no entry in `projects`. China-hosted (`cn`) is not in the default list.                                                                                                                                                                                        |
| `routing.dataRegion.projects`                          | `{}`                                        | Map from a project name to its allowed regions (list of strings).                                                                                                                                                                                                                                 |
| `routing.dataRegion.providers`                         | `{}`                                        | Map from a provider id to its region (string).                                                                                                                                                                                                                                                    |
| `routing.dataRegion.models`                            | `[]`                                        | Per-model region overrides; each entry is `{ provider, modelPrefix, region }`. Needed for an OpenRouter vendor aipp does not know, and for `openrouter/auto`: their region is unknown, so they are refused.                                                                                       |

`routing.mode` is the only switch for complexity and cascade routing.
`routing.complexity.enabled` and `routing.cascade.enabled`, which earlier
versions wrote, were never read. A file that still has them loads with a
warning that they can be removed (Task 83).

A hop is sent only when its provider's region is allowed for the request's
project (`x-aipp-project`, written by `aipp connect --project`).

### `routing.eligibility[]`

Hard filters on the (provider, account, credential) tuple of every hop,
fallbacks included. `unknown` and `disallowed` are never dispatched. Built-in
records allow the configured key, the client's own key on its native primary
route and an Anthropic subscription; entries here override them. Unknown keys
are rejected.

| Field         | Default  | Meaning                                   |
| ------------- | -------- | ----------------------------------------- |
| `provider`    | required | Provider id.                              |
| `account`     | unset    | Account name.                             |
| `credential`  | required | `subscription`, `client` or `configured`. |
| `status`      | required | `allowed`, `disallowed` or `unknown`.     |
| `evidence`    | unset    | Free text.                                |
| `reviewer`    | unset    | Free text.                                |
| `date`        | unset    | Free text.                                |
| `billingPool` | unset    | Free text.                                |

### `routing.contentUse[]`

What each provider does with session content sent with aipp's configured key
(Task 80). Only `no-training` is dispatched; `training` and `unknown` are
refused, and a provider without a record is `unknown`. Built-in records mark
Anthropic, OpenAI and Bedrock `no-training` and Google `training`. See
[eligibility.md](eligibility.md#content-use-task-80). Unknown keys are
rejected.

| Field      | Default  | Meaning                                               |
| ---------- | -------- | ----------------------------------------------------- |
| `provider` | required | Provider id, or `*`.                                  |
| `account`  | unset    | Account name, or `*`; unset means `default`.          |
| `use`      | required | `no-training`, `training` or `unknown`.               |
| `evidence` | unset    | Free text: the terms page, billing state or contract. |
| `reviewer` | unset    | Free text.                                            |
| `date`     | unset    | Free text.                                            |

### `routing.dynamic`

Dynamic cheapest-adequate routing (Task 68). `shadow` records, once per session and model
asked for, where it would route without moving traffic; `live` also moves a
canary share of new subscription sessions onto aipp's keys (Task 73, see
[dynamic-routing.md](dynamic-routing.md#live-mode-overflow-task-73)). Prices come from the
Tokemetry snapshot. `softLimit` must be below `hardLimit`.

| Field                                  | Default                               | Meaning                                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routing.dynamic.mode`                 | `"off"`                               | `off`, `shadow` or `live`.                                                                                                                                                                        |
| `routing.dynamic.canaryPercent`        | `10`                                  | Live mode: percent of sessions (stable hash of the session id) overflow may move.                                                                                                                 |
| `routing.dynamic.overflowMonthlyUsd`   | `60`                                  | Live mode: USD overflow may spend per UTC month; overflow spend only. At the cap new sessions stay and moved ones are refused.                                                                    |
| `routing.dynamic.softLimit`            | `0.8`                                 | Projected end-of-window use (0..1) where the shadow price starts.                                                                                                                                 |
| `routing.dynamic.hardLimit`            | `1`                                   | Projected use (above 0, up to 1) where the subscription costs its full list price.                                                                                                                |
| `routing.dynamic.expectedOutputTokens` | `1000`                                | Output tokens assumed per request when estimating cost.                                                                                                                                           |
| `routing.dynamic.preferSameModel`      | `true`                                | A session that leaves the subscription goes to the same Claude model on Bedrock or Vertex, when one is set up and beats staying, before a cheaper different model.                                |
| `routing.dynamic.cachedShare`          | `0.95`                                | Share of input a warm model reads from its prompt cache (0..1).                                                                                                                                   |
| `routing.dynamic.sessionTurns`         | `14`                                  | Expected turns per session, over which a switch's one-time cache rewrite is spread.                                                                                                               |
| `routing.dynamic.downshift.mode`       | `"shadow"`                            | `off` or `shadow`. Subscription downshift is shadow only: a live move rewrites subscription traffic on your own token, which D-012 forbids (its amendment covers only overflow onto aipp's keys). |
| `routing.dynamic.downshift.from`       | `["claude-opus-*", "claude-fable-*"]` | Requested models that may move; a trailing `*` is a prefix.                                                                                                                                       |
| `routing.dynamic.downshift.simple`     | `"claude-haiku-5-5"`                  | Model an easy session would move to.                                                                                                                                                              |
| `routing.dynamic.downshift.moderate`   | `"claude-sonnet-5-5"`                 | Model a moderate session would move to.                                                                                                                                                           |
| `routing.dynamic.qualityTiers`         | `{}`                                  | Owner ratings keyed `provider/model`, overlaid on the built-in ones; `null` removes a built-in rating. Entry fields below.                                                                        |

Each `routing.dynamic.qualityTiers.<provider/model>` entry:

| Field           | Default  | Meaning                                    |
| --------------- | -------- | ------------------------------------------ |
| `tier`          | required | `fast`, `strong` or `frontier`.            |
| `tools`         | `true`   | The model supports tools.                  |
| `vision`        | `false`  | The model supports images.                 |
| `contextTokens` | required | Context size in tokens (positive integer). |
| `score`         | unset    | A number.                                  |
| `source`        | unset    | Free text.                                 |
| `asOf`          | unset    | Free text.                                 |

See [dynamic-routing.md](dynamic-routing.md), [eligibility.md](eligibility.md),
[sessions.md](sessions.md) and [subscription-windows.md](subscription-windows.md).

## `budget`

Unified spend enforcement: one hourly, daily, monthly and per-request ceiling
with a breach action.

| Field                                     | Default               | Meaning                                                                                                                                                                                                                                                        |
| ----------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `budget.enabled`                          | `false`               | Enforce budgets.                                                                                                                                                                                                                                               |
| `budget.dailyUsd`                         | `50`                  | Daily ceiling, USD.                                                                                                                                                                                                                                            |
| `budget.hourlyUsd`                        | `10`                  | Hourly ceiling, USD.                                                                                                                                                                                                                                           |
| `budget.perRequestUsd`                    | `2`                   | Per-request ceiling, USD.                                                                                                                                                                                                                                      |
| `budget.monthlyUsd`                       | `0`                   | Ceiling for the UTC calendar month; `0` means no monthly ceiling.                                                                                                                                                                                              |
| `budget.onBreach`                         | `"block"`             | What a breach does: `block`, `warn`, `downgrade` or `alert`.                                                                                                                                                                                                   |
| `budget.downgradeTo`                      | `"claude-sonnet-4-6"` | Model used for the `downgrade` action.                                                                                                                                                                                                                         |
| `budget.alertThresholds`                  | `[50, 80, 95]`        | Percent thresholds for budget alerts, of the daily and of the monthly ceiling.                                                                                                                                                                                 |
| `budget.retentionDays`                    | `90`                  | Ledger rows older than this are compacted (at least 31 days are kept, for the monthly ceiling): spend is rolled up per hour, closed reservations are deleted, stale uncertain ones are written off with an audit row.                                          |
| `budget.useTokemetryPricing`              | `true`                | Price events from a local snapshot of Tokemetry's rate cards. Needs `integrations.tokemetry.baseUrl` and a credential with the `query:read` scope. There is no built-in price table: without a snapshot every event is unpriced (counted, never booked as $0). |
| `budget.pricingTtlMinutes`                | `60`                  | How long a fetched price snapshot is used before it is refreshed.                                                                                                                                                                                              |
| `budget.admission.charsPerToken`          | `3`                   | Soft admission: characters per token when estimating a hop's worst-case cost before it is sent.                                                                                                                                                                |
| `budget.admission.defaultMaxOutputTokens` | `4096`                | Soft admission: output tokens assumed when the request sets no maximum.                                                                                                                                                                                        |
| `budget.admission.imageTokens`            | `1600`                | Soft admission: tokens counted per image.                                                                                                                                                                                                                      |

| `budget.unpriced.action` | `"fallback"` | What happens to a hop whose model has no price in the snapshot: `fallback` sends it and books it at a fallback price, `refuse` does not send it while budgets are enabled. |
| `budget.unpriced.inputUsdPerMTok` | unset | Fallback input price, USD per 1M tokens. Used only together with `outputUsdPerMTok`; without both, the highest prices known for the same provider are used. |
| `budget.unpriced.outputUsdPerMTok` | unset | Fallback output price, USD per 1M tokens. |
| `budget.unpriced.freeProviders` | `["ollama"]` | Providers whose usage costs nothing (local runtimes). |
| `budget.unpriced.cacheReadMultiplier` | `1` | Price of a cache read as a multiple of the input price, when the snapshot has no cache-read price. |
| `budget.unpriced.cacheWriteShortMultiplier` | `1.25` | The same for a 5-minute cache write. |
| `budget.unpriced.cacheWriteLongMultiplier` | `2` | The same for a 1-hour cache write. |

`budget.admission` and `budget.unpriced` reject unknown keys.

See [budget.md](budget.md).

## `cache`

Response cache: exact-match, gated on determinism. Off by default, because
coding-agent turns almost never repeat exactly while a wrong replay is costly.
It applies to `/v1/messages`, to `/v1/chat/completions` and to
`/v1/responses` requests that are not streamed (Task 108). An answer is
never shared between surfaces, credentials or tool-policy decisions.

| Field                                   | Default | Meaning                                                 |
| --------------------------------------- | ------- | ------------------------------------------------------- |
| `cache.enabled`                         | `false` | Enable the cache.                                       |
| `cache.maxSizeMb`                       | `100`   | Maximum cache size, in MB.                              |
| `cache.defaultTtlSeconds`               | `3600`  | Entry lifetime, in seconds.                             |
| `cache.onlyWhenDeterministic`           | `true`  | Cache only deterministic requests.                      |
| `cache.unsetTemperatureIsDeterministic` | `false` | Treat a request with no `temperature` as deterministic. |

See the Configuration section of the [README](../README.md).

## `alerts`

Threshold, anomaly and breach alerts, with an opt-in webhook.

| Field                                        | Default  | Meaning                                                                                                                                                                                    |
| -------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `alerts.enabled`                             | `false`  | Enable alerts.                                                                                                                                                                             |
| `alerts.webhookUrl`                          | unset    | Opt-in user webhook; the only egress of the alert system. Unset means no delivery.                                                                                                         |
| `alerts.webhookAllowPrivateNetwork`          | `false`  | Opt in to a webhook on a private or loopback host.                                                                                                                                         |
| `alerts.cooldownMs`                          | `300000` | Per-key dedup cooldown, in ms.                                                                                                                                                             |
| `alerts.maxHistory`                          | `500`    | Maximum retained alerts.                                                                                                                                                                   |
| `alerts.retentionDays`                       | `7`      | Days an alert is kept in the local alert store; older ones are removed at start.                                                                                                           |
| `alerts.desktopNotifications.enabled`        | `false`  | Also show each alert as a notification on this machine. Nothing is sent anywhere. Plan limits and the prompt cache are left to `subscriptionWindows.desktopNotifications` when that is on. |
| `alerts.desktopNotifications.timeoutSeconds` | `15`     | Seconds the notification program may run before it is stopped.                                                                                                                             |

See [budget.md](budget.md).

## `subscriptionWindows`

Subscription-window awareness (Task 67): read the plan's rolling-window
utilization from subscription responses and alert at these percentages.

| Field                                                     | Default    | Meaning                                                                                                                                                                      |
| --------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscriptionWindows.enabled`                             | `true`     | Track window utilization.                                                                                                                                                    |
| `subscriptionWindows.thresholds`                          | `[80, 95]` | Percentages (above 0, up to 100; at least one) at which to alert.                                                                                                            |
| `subscriptionWindows.writeIntervalMs`                     | `60000`    | The least time between two writes of unchanged readings, in ms. A change in a window is written without waiting for it.                                                      |
| `subscriptionWindows.desktopNotifications.enabled`        | `false`    | Show a notification on this machine's desktop when a window crosses a threshold. Local only; see [subscription-windows.md](subscription-windows.md#on-the-desktop-task-116). |
| `subscriptionWindows.desktopNotifications.timeoutSeconds` | `15`       | Seconds the notification program may run before it is stopped (1-120).                                                                                                       |

See [subscription-windows.md](subscription-windows.md).

## `subscriptions`

Per-subscription settings (Task 77), keyed by subscription: `claude` (the
Claude plan through OAuth passthrough) and `codex`. Each field overrides the
global default it names. Unknown keys are rejected.

| Field                                  | Default | Meaning                                                             |
| -------------------------------------- | ------- | ------------------------------------------------------------------- |
| `subscriptions.<name>.softLimit`       | unset   | Overrides `routing.dynamic.softLimit` for this subscription (0..1). |
| `subscriptions.<name>.hardLimit`       | unset   | Overrides `routing.dynamic.hardLimit` for this subscription (0..1). |
| `subscriptions.<name>.alertThresholds` | unset   | Overrides `subscriptionWindows.thresholds` for this subscription.   |

`<name>` is `claude` or `codex`.

See [provider-limits.md](provider-limits.md) and
[subscription-windows.md](subscription-windows.md).

## `cacheHealth`

Prompt-cache health per session (Task 118): notices a session whose
prompt cache stopped being reused, from token counts. Unknown keys are
rejected.

| Field                         | Default | Meaning                                                               |
| ----------------------------- | ------- | --------------------------------------------------------------------- |
| `cacheHealth.enabled`         | `true`  | Follow cache health and take request fingerprints.                    |
| `cacheHealth.minPromptTokens` | `20000` | Requests with a smaller prompt are ignored.                           |
| `cacheHealth.windowRequests`  | `6`     | Cached requests the cache-read share is taken over (2-100).           |
| `cacheHealth.minRequests`     | `5`     | Requests needed before a session is judged; at most `windowRequests`. |
| `cacheHealth.minReadShare`    | `0.4`   | Below this share of prompt tokens read from cache, alert.             |
| `cacheHealth.activeMinutes`   | `120`   | Sessions quiet for longer are left out of reports.                    |

See [cache-health.md](cache-health.md).

## `anomaly`

Anomaly detection: sliding-window heuristics for velocity spikes, repetition
(a likely loop) and cost.

| Field                         | Default  | Meaning                                                                                                                                                 |
| ----------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anomaly.enabled`             | `false`  | Enable detection.                                                                                                                                       |
| `anomaly.velocityThreshold`   | `50`     | Requests in the window before a velocity spike is considered.                                                                                           |
| `anomaly.tokenExplosionUsd`   | `5`      | Single-request cost (USD) that flags a token explosion. Requests on a subscription cost nothing here.                                                   |
| `anomaly.repetitionThreshold` | `20`     | Same model-and-token pattern count in the window before a repetition flag.                                                                              |
| `anomaly.windowMs`            | `300000` | Analysis window, in ms.                                                                                                                                 |
| `anomaly.maxBufferSize`       | `100`    | Requests the detector remembers. It keeps at least as many as the larger of the two count thresholds, since fewer would mean that check can never fire. |

Two requests count as the same pattern when they use the same model and
their token totals fall in the same bucket of 100. The total includes the
prompt tokens read from or written to the provider's cache: a conversation
on a cached prompt grows with every turn, while a loop resends the same
size.

See [budget.md](budget.md).

## `conformance`

The live conformance probe (Task 124). Every run spends a little API money.
See [conformance-probe.md](conformance-probe.md).

| Key                          | Default | Meaning                                                                       |
| ---------------------------- | ------- | ----------------------------------------------------------------------------- |
| `conformance.enabled`        | `false` | Run on a schedule; approves runs of up to `maxUsdPerRun` each.                |
| `conformance.intervalHours`  | `168`   | Hours between scheduled runs.                                                 |
| `conformance.targets`        | `[]`    | Models to probe: `{"model": "...", "project": "..."}`; `project` is optional. |
| `conformance.maxUsdPerRun`   | `0.05`  | A scheduled run estimated above this does not start.                          |
| `conformance.maxTokens`      | `512`   | Output limit of each probe request. Models that think first need room.        |
| `conformance.timeoutSeconds` | `60`    | Longest one probe request may take.                                           |

## `council`

The council (Task 74): several answers to one hard question, ranked by judges
of another family, synthesized by a chairman. Off by default because every
call spends API money. The defaults are Self-MoA: one strong model sampled
three times. Unknown keys are rejected.

| Field                        | Default                                                     | Meaning                                                                 |
| ---------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| `council.enabled`            | `false`                                                     | Enable the council.                                                     |
| `council.proposers`          | `["claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5"]` | Proposer models (1 to 26 entries).                                      |
| `council.judges`             | `["gpt-6.2-sol"]`                                           | Judge models (at least one).                                            |
| `council.chairman`           | `"claude-opus-5-5"`                                         | Chairman model.                                                         |
| `council.maxCostUsd`         | `1`                                                         | Hard cap per council call, USD; a stage that could pass it is skipped.  |
| `council.maxRounds`          | `2`                                                         | Answer rounds (1 to 3); 2 allows one revision when the judges disagree. |
| `council.agreementThreshold` | `0.6`                                                       | Kendall's W (0..1) at or above which the judges agree.                  |
| `council.maxTokens`          | `4096`                                                      | Token limit (positive integer).                                         |

See [council.md](council.md).

## `contentLog`

Local logging of request and response content to `history.jsonl`. On by
default; it never leaves the machine.

| Field                             | Default               | Meaning                                                                                                                   |
| --------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `contentLog.enabled`              | `true`                | Log content. `aipp content-log on\|off` toggles it.                                                                       |
| `contentLog.retentionDays`        | `7`                   | Retention window, in days.                                                                                                |
| `contentLog.maxEntries`           | `10000`               | Maximum entries.                                                                                                          |
| `contentLog.maxBytes`             | `524288000` (500 MiB) | Maximum size of `history.jsonl`. Past it, the content of the oldest entries is dropped and their metadata kept (Task 85). |
| `contentLog.pruneIntervalMinutes` | `60`                  | How often the running gateway prunes the log, at most `35791` (Node timer limit); it also prunes when it starts serving.  |

See [content-logging.md](content-logging.md).

## `logs`

The local JSON-lines logs other than the history log: `routing-log.jsonl`,
`window-burn.jsonl` and `dynamic-shadow.jsonl`. The history log has its own,
shorter retention in `contentLog`, because it can hold prompts.

| Field                  | Default     | Meaning                                                                                                                                                              |
| ---------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `logs.retentionDays`   | `90`        | Days an entry is kept. The running gateway removes older entries when it starts serving and then every `contentLog.pruneIntervalMinutes`.                            |
| `logs.maxBytes`        | `268435456` | Maximum size of each log (256 MiB). Past it the oldest entries are removed, **also inside `retentionDays`**. Raise it if you need the full window on a busy gateway. |
| `logs.flushIntervalMs` | `250`       | Time a log line waits in memory before it is written, at most `60000`. Applies to the history log and the saved subscription-window readings too.                    |

The gateway says in its log how many entries a prune removed and under
which settings. Nothing is removed by `aipp` commands that only read the
logs, and nothing is removed while the gateway is not serving.

Log lines are written together, a moment after the request, instead of one
synchronous write per request. A normal stop writes what is waiting. If the
process is killed, the lines of the last `flushIntervalMs` are lost; usage
sent to Tokemetry does not depend on these files. A command that reads a log
while the gateway runs (`aipp savings`, `aipp policy replay`) can be that
much behind.

## `metrics`

Local metrics, served on `GET /metrics` in the Prometheus text format.
Kept in memory, sent nowhere. See
[operator.md](operator.md#metrics) for the list of metrics.

| Field                              | Default                                             | Meaning                                                                                           |
| ---------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `metrics.enabled`                  | `true`                                              | Collect metrics and serve them. `false`: nothing is collected and the route answers 404.          |
| `metrics.durationBucketsSeconds`   | `[0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600]` | Histogram buckets for request and attempt durations, in seconds, ascending. At most 40.           |
| `metrics.firstTokenBucketsSeconds` | `[0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]`           | Histogram buckets for the time to the first token, in seconds, ascending. At most 40.             |
| `metrics.maxSeries`                | `1000`                                              | The most label combinations one metric keeps (10-100000). Further ones are counted under `other`. |

## `mesh`

The local mesh learning store. Mesh is local-only in v1: no remote URL is
accepted.

| Field          | Default | Meaning                                           |
| -------------- | ------- | ------------------------------------------------- |
| `mesh.enabled` | `false` | Enable the store. `aipp mesh on\|off` toggles it. |

See [operator.md](operator.md#http-routes) for the read-only mesh and memory
routes.

## `tools`

Tool authorization. **Experimental.** It limits which tools a request may
offer the model. It is not a sandbox: it does not see what a tool does, and
it knows a client only by the surface it uses (`/v1/messages`,
`/v1/responses`, `/v1/chat/completions`) until per-tool local keys exist.

Deny-by-default when enabled. Order of precedence, highest last: deny all;
the active packs (a tool a pack names gets that entry's policy; a tool no
active pack names is allowed only when an active pack has
`defaultPolicy: allow`); the agent entry's tool overrides; the explicit deny
list, which always wins.

The gateway's configuration chooses the policy, not the request:
`tools.activePacks` and `tools.agent` apply to every request, and
`tools.surfaces.<surface>` replaces them for one surface. With enforcement
on and no pack active, a request that offers tools is refused with
`403`; `aipp doctor` and the startup log say so, and name a selected pack
or agent entry that does not exist.

Tool names are compared without regard to case, and an entry (in a pack, in
`toolOverrides` or in `denyList`) may end in `*`: `mcp__github__*`.

Built-in packs:

| Pack        | Allows                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code`      | Claude Code's `Bash`, `Read`, `Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `Glob`, `Grep`, `TodoWrite`; Codex's `shell`, `apply_patch`, `update_plan`; the older `bash`, `str_replace_editor`, `read_file`, `write_file`, `list_directory`. |
| `read-only` | `Read`, `Glob`, `Grep`, `read_file`, `list_directory`.                                                                                                                                                                                       |
| `search`    | `WebSearch`, `WebFetch`, `web_search`, `web_fetch`.                                                                                                                                                                                          |
| `file-ops`  | `read_file`, `write_file`, `list_directory`; names `delete_file` as denied.                                                                                                                                                                  |

Every tool gets a name the policy is asked about (Task 142): its own name, also
for custom tools and the older `functions` field, and every name when it carries
more than one, including a type that does not go with the name; `mcp:<server>` for an MCP
server the provider connects to; else its type, such as `local_shell`. The tools
OpenAI hosts are ruled by `protocols.openaiResponses.allowedHostedTools`.

A client's other tools (an MCP server's, a subagent tool, a newer client's)
are not in any built-in pack: add a custom pack for them, or the request
loses them. Check what a client sends before turning enforcement on.

| Field                             | Default | Meaning                                                                                                                                                                                                                                     |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.enabled`                   | `false` | Enable tool authorization.                                                                                                                                                                                                                  |
| `tools.activePacks`               | `[]`    | Packs active for every request (built-in or custom).                                                                                                                                                                                        |
| `tools.agent`                     | unset   | The `tools.agents` entry applied to every request.                                                                                                                                                                                          |
| `tools.surfaces.<surface>`        | `{}`    | `{ packs, agent }` for `anthropic_messages`, `openai_responses` or `openai_chat`; a field given here replaces the general one for that surface.                                                                                             |
| `tools.clients.<label>`           | `{}`    | `{ packs, agent }` for requests with the local key of that label. Goes before the surface's entry, field by field, and the client's own headers are not read. Set `server.localKeys.mode` to `required`, or a client can leave its key out. |
| `tools.trustClientHeaders`        | `false` | Also read `X-Task-Type` (a pack to add) and `X-Agent-Id` (an agent entry) from the request. This lets the client choose its own policy; leave it off unless every client is yours.                                                          |
| `tools.packs`                     | `[]`    | Custom packs; overlay (and may override) the built-in packs by name. Entry fields below.                                                                                                                                                    |
| `tools.agents`                    | `{}`    | Map from agent id to its auth config.                                                                                                                                                                                                       |
| `tools.agents.<id>.allowPacks`    | `[]`    | Packs added for this agent.                                                                                                                                                                                                                 |
| `tools.agents.<id>.denyPacks`     | `[]`    | Packs removed for this agent.                                                                                                                                                                                                               |
| `tools.agents.<id>.toolOverrides` | `{}`    | Map from a tool name to `allow` or `deny`.                                                                                                                                                                                                  |
| `tools.denyList`                  | `[]`    | Global explicit deny list; always wins over pack and agent policy.                                                                                                                                                                          |

Each `tools.packs[]` entry:

| Field           | Default   | Meaning                                                                                                                                                                                                |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`          | required  | Pack name.                                                                                                                                                                                             |
| `description`   | `""`      | Free text.                                                                                                                                                                                             |
| `tools`         | `[]`      | Tool entries: `{ name, policy, requiresConfirmation }`. `policy` is `allow`, `deny` or `inherit` (default `inherit`, which defers to the pack default); `requiresConfirmation` is an optional boolean. |
| `defaultPolicy` | `"deny"`  | Policy for tools not listed in the pack: `allow` or `deny`.                                                                                                                                            |
| `version`       | `"1.0.0"` | Pack version string.                                                                                                                                                                                   |

See [native-relay.md](native-relay.md), which lists `tools(policy)` among the
transforms the gateway declares in `x-aipp-transform`.

## `integrations`

### `integrations.tokemetry`

Export of usage events to Tokemetry, and the pricing source for budgets.

| Field                                           | Default    | Meaning                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integrations.tokemetry.enabled`                | `false`    | Export usage events.                                                                                                                                                                                                                                                                                                |
| `integrations.tokemetry.baseUrl`                | unset      | The Tokemetry endpoint: the ingest destination, and the pricing source when budgets use it.                                                                                                                                                                                                                         |
| `integrations.tokemetry.allowPrivateNetwork`    | `false`    | Opt in to an endpoint on a private or loopback host.                                                                                                                                                                                                                                                                |
| `integrations.tokemetry.credential`             | unset      | Credential reference for the token.                                                                                                                                                                                                                                                                                 |
| `integrations.tokemetry.machine`                | unset      | The machine identity reported with each event.                                                                                                                                                                                                                                                                      |
| `integrations.tokemetry.project.mode`           | `"hash"`   | How the project dimension is reported: `raw`, `alias`, `hash` or `omit`.                                                                                                                                                                                                                                            |
| `integrations.tokemetry.project.value`          | unset      | A fixed project value used in place of the event's project.                                                                                                                                                                                                                                                         |
| `integrations.tokemetry.queuePath`              | unset      | Path of the export outbox database; when unset, `<home>/tokemetry-outbox.db`.                                                                                                                                                                                                                                       |
| `integrations.tokemetry.batchMaxEvents`         | `100`      | Maximum events per batch.                                                                                                                                                                                                                                                                                           |
| `integrations.tokemetry.batchMaxBytes`          | `1000000`  | Largest export request body, in bytes. The events of one flush are sent in as many requests as this needs; an event larger than the limit on its own is sent alone.                                                                                                                                                 |
| `integrations.tokemetry.queueMaxBytes`          | `50000000` | Largest outbox, in bytes of database pages in use. At the limit exported rows are removed early; if that is not enough, new events are refused and counted (`aipp tokemetry status`). Pending and dead rows are never removed to make room. See [integrations/tokemetry.md](integrations/tokemetry.md#size-limits). |
| `integrations.tokemetry.retry.maxAgeDays`       | `7`        | How long a failing event is retried before it is dead-lettered. Only the answers 400, 413 and 422 condemn an event at once.                                                                                                                                                                                         |
| `integrations.tokemetry.retry.baseBackoffMs`    | `1000`     | Delay before the first retry; doubles with each attempt.                                                                                                                                                                                                                                                            |
| `integrations.tokemetry.retry.maxBackoffMs`     | `300000`   | The longest delay between two attempts.                                                                                                                                                                                                                                                                             |
| `integrations.tokemetry.retention.exportedDays` | `7`        | Exported rows older than this are removed from the outbox; `0` keeps them.                                                                                                                                                                                                                                          |
| `integrations.tokemetry.retention.deadDays`     | `90`       | Dead-lettered rows older than this are removed, undelivered; `0` keeps them.                                                                                                                                                                                                                                        |
| `integrations.tokemetry.claimLeaseSeconds`      | `120`      | How long rows claimed for one export are reserved for the claiming process.                                                                                                                                                                                                                                         |
| `integrations.tokemetry.limits.enabled`         | `false`    | Push subscription-window readings as limit snapshots. Uses `baseUrl`. Independent of `enabled`, which exports usage events.                                                                                                                                                                                         |
| `integrations.tokemetry.limits.credential`      | unset      | Token for limit snapshots; should have only the `ingest:limits` scope. Falls back to the integration's credential when unset.                                                                                                                                                                                       |

See [integrations/tokemetry.md](integrations/tokemetry.md).

## `storage`

Local storage settings.

| Field                          | Default  | Meaning                                                                                                                                             |
| ------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage.sqlite.synchronous`   | `"full"` | `full` keeps committed rows on power loss; `normal` is an explicit opt-in trade-off (faster, may lose recent commits on OS crash or power failure). |
| `storage.sqlite.busyTimeoutMs` | `1000`   | How long a write waits for a competing writer, in ms (0 to 60000).                                                                                  |

See [architecture/storage-durability.md](architecture/storage-durability.md).
