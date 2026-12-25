# aiproviderproxy

A local, multi-protocol AI gateway. It sits between your AI agents and the model
providers, speaking three client protocols at once and routing each request to
the right upstream — with observability, budgets, caching, and routing policy,
all running **locally, for free**. No cloud account, no telemetry phone-home, no
Docker: just Node.js.

The CLI is `aipp`.

## Features

- **Three client surfaces on one listener** — Anthropic Messages
  (`/v1/messages`), OpenAI Responses (`/v1/responses`, for Codex), and OpenAI
  Chat Completions (`/v1/chat/completions`). Point Claude Code, Codex, Cursor,
  or any OpenAI/Anthropic SDK client at the gateway.
- **Many providers** — Anthropic, OpenAI, Google (Gemini), Ollama, Z.ai (GLM),
  and OpenAI-compatible providers (xAI, OpenRouter, DeepSeek, Groq, Mistral,
  Together, Fireworks, Perplexity). Cross-protocol translation where needed.
  Name any of them as `<provider>/<model>`, for example
  `together/meta-llama/Llama-3.2-3B-Instruct-Turbo`: everything after the
  first slash is the provider's own model id.
- **Routing** — passthrough, complexity-based, cost/standard, and cascade modes;
  capability-preserving fallback; pre-stream retry with backoff; provider
  cooldowns; and an optional agent-routing policy.
- **Local operations** — a dashboard, unified budget enforcement, alerts and
  anomaly detection, an exact-match response cache (off by default), and a
  local-only mesh/memory store. Every subsystem is a non-blocking consumer of the request lifecycle.
- **Optional Tokemetry export** — content-free usage metadata to a single
  configured endpoint, with a durable commit-before-export outbox. Off by
  default. See [docs/integrations/tokemetry.md](docs/integrations/tokemetry.md).
- **Council** — an MCP tool (`aipp mcp`) that answers a hard question with
  several model answers, ranked by judges of another family and synthesized,
  under a hard cost cap. Off by default. See [docs/council.md](docs/council.md).
- **Private by default** — binds to `127.0.0.1`; prompts and responses never
  leave your machine; no first-party phone-home (proven by an egress test).

## Quick start

aipp is a private package and is not published to npm. Install it from a
checkout (Node.js 20.19.0 or later):

```bash
git clone https://github.com/heffter/aiProviderProxy && cd aiProviderProxy
npm ci && npm run build
npm link                         # provides the `aipp` binary
aipp start                       # gateway listens on http://127.0.0.1:4100
```

Point a client at it:

```bash
# Claude Code (Anthropic Messages)
ANTHROPIC_BASE_URL=http://127.0.0.1:4100 claude

# An OpenAI-SDK client (Chat Completions)
OPENAI_BASE_URL=http://127.0.0.1:4100/v1 openai api chat.completions.create -m gpt-4o -g user "hi"
```

Provider credentials come from the environment (`ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `ZAI_API_KEY`, ...), from a `providers.<id>.credential`
reference in the config, or are passed through from the client.

## CLI

```
aipp start                     Start the gateway
aipp stop [--force]            Stop the running gateway in an orderly way
aipp key create|list|revoke    Local keys: an identity and limits per client
aipp config show               Print the effective config (secrets redacted)
aipp content-log on|off|status Toggle local request-content logging (+ disclosure)
aipp content-log key           Print the key that opens logged prompts on the dashboard
aipp tokemetry status|dlq|backfill  Exporter health / dead letters / history backfill
aipp policy replay             Simulate a routing policy over the routing log
aipp policy explain <model>    Explain one route: candidates, exclusions, admission
aipp alerts recent|counts      Recent alerts or counts by type
aipp cache stats|clear         Response-cache stats / clear
aipp budget status|release     Spend, open reservations; release an uncertain one
aipp quota status              Budget headroom, liability, subscription windows
aipp balance                   Money left on each provider account (live or estimated)
aipp window-burn               Subscription window use per 1%, by model
aipp statusline                One line for a status line: windows, model, overflow
aipp doctor                    Check exposure, durability, credentials, guarantees
aipp doctor --check-providers  Also ask each provider whether its key works
aipp models status|refresh     The model catalogue: what is known, or fetch it anew
aipp mesh status|on|off        Toggle the local mesh learning store
aipp savings [--days n]        Naive routing savings, overall and per session
aipp connect claude|codex      Point Claude Code (via the aipp proxy) or Codex at aipp
aipp disconnect claude|codex   Put back what the tool used before
aipp proxy init|status         The Claude Code proxy's authority and token
aipp mcp                       Serve the council tool over MCP stdio
aipp replay-eval               Replay real turns against candidate models
aipp classifier-eval           Compare the two difficulty classifier modes on the content log
aipp service install|uninstall Start the gateway at logon (no elevation)
aipp service template          Print a run-at-boot service definition
aipp migrate-from-relayplane   Import an existing ~/.relayplane install
aipp version                   Print the version
aipp help                      Show the command list
```

See [docs/operator.md](docs/operator.md) for `doctor`, `quota`, `policy explain`,
`policy replay`, `service template`, `tokemetry dlq` and the HTTP routes.

## Configuration

Config lives at `~/.aiproviderproxy/config.json` (override with `$AIPP_HOME` or
`$AIPP_CONFIG_PATH`). Every field has a default, so an empty file is valid. Key
sections:

```jsonc
{
  "server": { "port": 4100, "host": "127.0.0.1", "accessToken": null },
  "providers": {
    "ollama": {
      "baseUrl": "http://127.0.0.1:11434",
      "allowPrivateNetwork": true,
    },
  },
  "routing": {
    "mode": "standard",
    "cooldown": { "enabled": true },
    // Off by default. "shadow" logs where each session would go; moves nothing.
    "dynamic": { "mode": "off" },
  },
  "budget": { "enabled": false, "dailyUsd": 50, "onBreach": "downgrade" },
  // Read the subscription's 5h/7d window use from responses; warn at these %.
  "subscriptionWindows": { "enabled": true, "thresholds": [80, 95] },
  // Off by default. When on, only requests with an explicit temperature of 0
  // are cached, keyed on the whole body, the credential, the
  // anthropic-beta/version headers and the tool-policy decision.
  "cache": { "enabled": false },
  "contentLog": { "enabled": true, "retentionDays": 7 },
  "integrations": { "tokemetry": { "enabled": false } },
}
```

`aipp config show` prints the resolved config with secrets redacted. The full
reference for every field is [docs/configuration.md](docs/configuration.md).

On native routes aipp forwards the client's request bytes unchanged unless it
has to rewrite something, and says so in `x-aipp-transform`; see
[docs/native-relay.md](docs/native-relay.md).

Eligibility records decide which provider, account and credential
combinations may be used at all; see [docs/eligibility.md](docs/eligibility.md).

Budgets and cost alerts price requests from a local snapshot of Tokemetry's
rate cards; see [docs/budget.md](docs/budget.md). `aipp balance` shows the money left on each provider account ([docs/balance.md](docs/balance.md)).

In the model-switching routing modes a session keeps its first model, and
provider-bound conversation state (signed thinking, encrypted reasoning) is
never replayed on another provider or account; see
[docs/sessions.md](docs/sessions.md).

Each `providers.<id>` entry accepts:

- `credential`: where the API key comes from, as `{ "type": "env", "name":
"MY_KEY" }`, `{ "type": "file", "path": "/path/to/key" }` or one entry of a
  dotenv file, `{ "type": "dotenv", "path": "/home/me/.aiproviderproxy/secrets.env",
"name": "ZAI_API_KEY" }`. The dotenv form keeps every key in one user-only
  file (`KEY=value` lines, `#` comments). Inline keys are not accepted.
  Without it the provider's own variable (`OPENAI_API_KEY`, ...) is used. A
  client `Authorization` header still takes precedence where the provider
  allows passthrough. An env or file reference that resolves to nothing stops
  startup with the config path in the error. An empty dotenv entry is a key
  not filled in yet: startup logs a warning and the provider falls back to its own variable.
- `baseUrl`: send this provider's traffic to another endpoint (an Azure or
  company proxy, a self-hosted server). It must be `https` unless
  `allowPrivateNetwork` is set, and every connection is still checked by the
  egress guard.
- `credentialMode`: `client-passthrough` (default) forwards a client's own
  credential on a native, primary route to the provider it belongs to;
  `configured` always uses the configured key. Anthropic's
  `subscriptionPassthrough` controls Claude subscription logins. See
  [docs/subscription-credentials.md](docs/subscription-credentials.md).
- `limits`: a budget per period, requests and tokens per minute and the
  allowed models; a provider over a limit is skipped in routing. See
  [docs/provider-limits.md](docs/provider-limits.md), which also covers
  `subscriptions.<name>` and the JSON Schema for editors
  (`assets/config.schema.json`, `aipp config schema`).
- `enabled: false`: turn the provider off. Requests for its models are
  answered with an error that names the setting, and it is never used as a
  fallback.

An entry for a provider id that has no adapter is ignored with a startup
warning.

## Security model

- **Local by default.** Bound to loopback; binding to a non-loopback host
  requires `server.accessToken` (preferably a credential reference such as
  `{"type":"env","name":"AIPP_ACCESS_TOKEN"}`), and every inference, model-list,
  management, dashboard and memory endpoint then requires that token (compared
  in constant time; only `/health` and `/healthz` stay open). Clients send it in the `x-aipp-token` header or as their API key; the
  gateway strips it before anything is forwarded upstream.
- **Closed to web pages.** A page in your browser cannot use a loopback
  gateway: requests with a foreign `Host` (DNS rebinding) or `Origin`
  (cross-site) are refused, and POST bodies must be sent as
  `application/json`. See `server.allowedHosts`, `server.allowedOrigins` and
  `server.requireJsonContentType` in
  [docs/configuration.md](docs/configuration.md).
- **SSRF-safe.** Provider base URLs, the Tokemetry endpoint and the alert
  webhook must be https public hosts; private, loopback, or metadata addresses
  require an explicit opt-in. The check is repeated at connect time on the
  resolved address (DNS rebinding), and redirects are never followed.
- **Header allowlists** in both directions; **redaction** on every diagnostic
  path; **owner-only** permissions on local state files; **request size and JSON
  depth limits** against DoS.
- **No egress** beyond the configured provider endpoints and the optional
  Tokemetry endpoint — enforced by a test.

See [docs/architecture/threat-model.md](docs/architecture/threat-model.md).

## Content logging (privacy)

When content logging is **on** (the default), full prompt and response content
is written to a local `history.jsonl` (owner-only, pruned to a retention
window). The dashboard shows it only with the key `aipp content-log key` prints.
It never leaves your machine. Turn it off with `aipp content-log off`.
When the gateway binds a non-loopback host with content logging on, startup
prints a warning: the log then holds content from every client on the network
(decision D-015). See [docs/content-logging.md](docs/content-logging.md).

## Run at boot

`aipp service install` starts the gateway at logon and starts it now: a
Startup-folder supervisor on Windows (no elevation), a systemd user unit on
Linux, a launchd agent on macOS. `aipp connect claude` (or `codex`) then points
the tool at it, and `aipp disconnect` puts the old setting back. See
[docs/connect.md](docs/connect.md).

Claude Code is connected through a local HTTPS proxy that aipp runs next to
the gateway (`127.0.0.1:4101`), not through `ANTHROPIC_BASE_URL`, so its
Remote Control keeps working while aipp routes and records its model
requests. The proxy opens only `api.anthropic.com`, needs a token, and its
certificate authority is name-constrained to that one host. See
[docs/remote-control.md](docs/remote-control.md). `aipp service template` still prints a
definition for a manual install.

## Documentation

- Integrations: [Claude Code](docs/integrations/claude-code.md),
  [Codex](docs/integrations/codex.md), [OpenAI](docs/integrations/openai.md), [Z.ai / GLM](docs/integrations/zai.md),
  [Amazon Bedrock / Ergo](docs/integrations/bedrock.md),
  [Tokemetry](docs/integrations/tokemetry.md)
- [Translation rules](docs/translation-rules.md) and the measured
  [translation matrix](docs/translation-matrix.md)
- [API providers](docs/providers.md): keys, model names, content use, proof
- [Configuration reference](docs/configuration.md),
  [operator commands and HTTP routes](docs/operator.md),
  [release acceptance](docs/release-acceptance.md)
- [Dynamic routing](docs/dynamic-routing.md),
  [routing control per request and session](docs/routing-control.md),
  [outbound secret scan](docs/secret-scan.md),
  [local keys per client](docs/local-keys.md),
  [several ChatGPT logins for Codex](docs/connect.md#aipp-codex-several-chatgpt-logins),
  [the local dashboard](docs/dashboard.md),
  [the live conformance probe](docs/conformance-probe.md),
  [subscription windows](docs/subscription-windows.md),
  [prompt-cache health](docs/cache-health.md),
  [balance](docs/balance.md),
  [Remote Control through the proxy](docs/remote-control.md)
- [The council](docs/council.md), [replay evaluation](docs/replay.md)
- [Migration from RelayPlane](docs/migration.md)
- Architecture: [threat model](docs/architecture/threat-model.md),
  [performance baseline](docs/architecture/performance-baseline.md),
  [parity sign-off](docs/architecture/parity-signoff.md),
  [Tokemetry dedup](docs/architecture/tokemetry-dedup.md),
  [streaming](docs/architecture/streaming.md),
  [storage durability](docs/architecture/storage-durability.md),
  [feature matrix v2.3](docs/architecture/feature-matrix-v2.3.md),
  [PRD v2.3 errata](docs/architecture/prd-v2.3-errata.md),
  [decision records](docs/architecture/decisions/README.md)

## License

MIT.
