# Changelog

## 2.2.0 (unreleased)

Work that landed after the `v2.1.0` tag.

### Added

- `aipp codex` (Task 140): several ChatGPT logins for Codex, each in its own
  Codex home. It shows how full each plan is and starts the login you name.
  `aipp connect --status` no longer calls a connected ChatGPT login "direct".
- Several API keys per provider (Task 129): `providers.<id>.accounts`. When
  one is rate limited or refused, the next is tried before another provider.
  A request on a subscription or on a client's own key never moves to one.
- Anomaly detection counts the cost of paid requests only. Requests on a
  subscription were priced at list price, so ordinary work looked like
  rising cost. They still count for the rate and repetition checks.
- `alerts.desktopNotifications`: every alert (budget, unusual spending,
  provider limits, conformance) can show as a desktop notification.
- The request history records what a request on an API key cost, from the
  budget's price snapshot. It recorded none before, so the dashboard showed
  $0. A subscription request shows as "plan", an unknown cost as "?".
- Dynamic routing offers `openai/gpt-6-luna` for simple requests in place of
  `openai/gpt-5-mini`, which is gone from the public model lists (Task 130).
- Private files on Windows also lose access that names another account
  explicitly. Dropping inheritance alone left such entries in place, for
  example those a sandbox tool adds to the state directory.
- A routing preset per local key (Task 136): `aipp key create LABEL --preset
  NAME` routes that client's requests with its own preset, and
  `aipp policy explain --key LABEL` shows the result.
- `aipp connect codex --key-env NAME` has Codex present a local key read
  from an environment variable; the key itself is not written (Task 135).
- Tool policy per local key (Task 137): `tools.clients.<label>` selects the
  packs and agent entry for one client, before its surface's entry, and
  whatever headers the client sends. See `docs/local-keys.md`.
- An unstreamed Messages answer carries the model's reasoning text from any
  chat provider that reports it, as a streamed one does; it was Z.ai only
  (Task 138).
- Structured output, documents and images at a web address on translated
  routes (Task 125). A JSON schema and an inline PDF now reach Gemini,
  Claude (from Chat clients), OpenAI and OpenRouter, a schema also Ollama,
  Together, Mistral and Fireworks; Gemini fetches images and PDFs at public
  HTTPS addresses. A schema is adapted to Anthropic's rules, and what
  cannot be carried is declared in `x-aipp-transform` as before
  (`(relaxed)` and `remote_image(as_text)` are new). See
  `docs/translation-matrix.md`.
- Live conformance probe (Task 124), off by default: minimal requests to
  the models you list check completion, usage, streaming, tool calls and
  the error shape, on a schedule or with `aipp conformance run`. Every
  run is priced first and held to an approved amount; subscription logins
  are never used. Results are in `aipp conformance status`,
  `aipp doctor`, the dashboard and `GET /api/conformance`, and a new
  failure raises an alert. See `docs/conformance-probe.md`.
- Dashboard, second generation (Task 123): budget and overflow spend,
  requests and cost per local key, sessions with a timeline (the time
  between requests, tokens, the part read from cache), a live tail of
  requests, the route one request took (every attempt, why, and what was
  skipped), its content while content logging is on, and the outbox's dead
  letters with a button that puts them back in the queue. New routes:
  `/api/sessions`, `/api/sessions/:id`, `/api/runs/:id/route`,
  `/api/exporter/dead`, `POST /api/exporter/redrive`, `/api/overflow`;
  `/api/runs` takes `limit` and `since`. The page is still one
  self-contained document under the same Content-Security-Policy, with
  every value escaped. See `docs/dashboard.md`.
- Local keys (Task 122): `aipp key create|list|revoke` gives each client
  (Claude Code, Codex, a script, a project) a key of its own, presented in
  the `x-aipp-key` header. Its requests are recorded under the key's label
  (`clientKey` in `history.jsonl`, `byClientKey` in the dashboard data,
  `extra.gateway.client_key` in Tokemetry), may only ask for the models
  the key allows (403), and are refused once the key has spent its daily
  or monthly budget (429). Keys are stored hashed and take effect on a
  running gateway within a second. `server.localKeys.mode` is `optional`
  by default (a request without a key is served as before); `required`
  makes inference need a key. `proxy.clientKey` lets the Claude Code proxy
  present a key. See `docs/local-keys.md`.
- `aipp stop [--force] [--timeout SECONDS]` (Task 128): stops the running
  gateway from another process in the same orderly way as a stop signal,
  and returns when it has stopped. This is the first orderly stop on
  Windows besides `Ctrl+C` in the gateway's own terminal. The gateway
  writes `gateway-control.token` (owner-only) into the state directory
  when it starts listening; `POST /api/shutdown` refuses a caller without
  the token of that run. See "Stopping and restarting the gateway" in
  `docs/operator.md`.
- Outbound secret scan (Task 120): before a request goes to a provider
  other than the one it named (a fallback, a cascade, an overflow
  route), the gateway looks for key-shaped text: provider API keys,
  cloud and source-host tokens, private key blocks. By default it logs
  the rule and the count, never the text. `routing.secretScan` sets the
  action per provider: `log`, `redact` (the provider gets
  `<redacted:RULE>`, declared as `secret-redaction` in
  `x-aipp-transform`) or `refuse` (that provider is skipped). Never
  applied to a request on a subscription. `aipp policy secrets` reports;
  `aipp policy explain` shows the scan per hop. See docs/secret-scan.md.
- Session classes, shadow mode (Task 119): with
  `routing.sessionClasses.mode: shadow` the gateway recognises probes,
  background calls, subagents and long-context turns on the Messages
  surface and records, once per session and class, where a route per
  class would have sent them. Nothing is moved. `aipp policy classes`
  summarises the log and `aipp policy explain` names the class. Off by
  default. See docs/routing-control.md.
- Routing presets (Task 119): `routing.presets` holds named sets of
  routing settings and `routing.preset` names the one in force.
  `aipp preset list|show|use|clear` switches; a running gateway follows
  without a restart, and `aipp policy explain` names the preset. A
  preset can set the routing mode, cascade, complexity, classifier,
  retry, downgrade and cooldown settings, and none of the rules that
  protect data and money. See docs/routing-control.md.
- Request override headers (Task 119): `x-aipp-model` routes one request
  to a named model, `x-aipp-cache: bypass` leaves the response cache
  out, `x-aipp-fallback: off` tries the first choice only, and
  `x-aipp-dynamic: shadow` keeps dynamic routing to observing.
  `x-aipp-override-scope: session` keeps them for the session. The
  response names what was applied in `x-aipp-overrides`. A subscription
  request cannot be moved to another provider this way. Settings under
  `routing.requestOverrides`. See docs/routing-control.md.
- Prompt-cache health per session (Task 118): aipp notices a session
  whose prompt cache stopped being reused, which drains a subscription
  window several times faster. `aipp quota status` and the dashboard
  show the share of each session's prompt read from cache; a session
  that falls below `cacheHealth.minReadShare` raises one alert (log,
  alert webhook, optional desktop notification) with the likely cause.
  Token counts only. New `cacheHealth` settings, on by default; new
  `GET /api/cache-health`; history entries carry `promptShape`, two
  short hashes of the request's tools and system prompt. See
  docs/cache-health.md.
- `aipp mcp` serves three read-only status tools beside the council
  (Task 117): `quota_status` (budget and subscription windows with their
  forecast), `budget_status` and `route_explain` (where a request for a
  model would go). Each returns what the command of the same name prints.
  They cost nothing, send nothing to a provider and need no running
  gateway.
- Desktop notification when a subscription window crosses a threshold
  (Task 116), with the forecast in its text. Off by default
  (`subscriptionWindows.desktopNotifications.enabled`). Local only: it
  starts a program of the operating system and sends nothing.
- `aipp statusline` (Task 116): one line with the subscription windows
  (use, time to reset, or when a window is projected to run out), the
  model of the newest request and the month's overflow spend, for Claude
  Code's status line setting. Read-only and local; it always prints one
  line. The command is loaded without the rest of the CLI and takes about
  0.3 s where the full CLI takes 1.8 s.
- Subscription window forecast (Task 116). `aipp quota status`, the
  dashboard and `GET /api/subscription-windows` say where each window is
  heading: `about 66% at reset`, or `runs out in about 1d 12h at this pace`.
  The estimate is the damped projection the overflow routing already uses.
  `aipp window-burn --forecast-check` compares it with what the recorded
  windows did; on the first eleven days of data it was 8 points off on
  average for the 5-hour window and 33 for the 7-day one, from two
  finished windows each. A window the provider did not report is named
  instead of left out, and a reading whose window has since reset is shown
  as such. The overflow routing's window pressure now also projects a
  window whose label carries a suffix (`7d_oi`); before, it took that
  window's reading as it was.
- `aipp doctor` checks more (Task 115): the Node.js version against the
  one the package needs, the configuration file's status, the days left on
  the proxy's authority certificate, the age of the price snapshot, models
  used lately that have no price, and events waiting or dead-lettered in
  the Tokemetry outbox.
- `aipp doctor --check-providers` (Task 115) asks each enabled provider
  one free question with the gateway's own key and reports which keys
  work. Opt-in; a plain `aipp doctor` still sends nothing. A provider the
  gateway holds no key for (a client's own subscription) is never tried.
- The running gateway takes changes from its configuration file (Task 115).
  The file is checked every `server.configReload.pollSeconds` (5), fully
  validated, and the settings that can change under a running process are
  applied: model overrides, the routing mode and tables, eligibility,
  content-use and data-region records, retry, downgrade and cooldown
  settings, three protocol settings, and the budget, alert, anomaly and
  cache settings other than their on/off switches. Every other change is
  named in the log and waits for a restart. A file that is not valid
  changes nothing, and the gateway says why. On by default;
  `server.configReload.enabled: false` turns it off.
- `GET /metrics` (Task 115): requests and errors by surface and outcome,
  attempts and tokens by provider, durations and time to first token as
  histograms, active requests, open circuit breakers, tracker queues and
  the Tokemetry outbox, in the Prometheus text format. Behind the
  management-auth rule, kept in memory, sent nowhere. Model names and
  sessions are never labels. New `metrics` settings (`enabled`, the two
  bucket lists, `maxSeries`); on by default.
- `GET /readyz` (Task 115): readiness, apart from `/health`. It checks
  that each local store answers a query, that the price snapshot is
  current, that the Claude Code proxy listens with a valid certificate and
  that the Tokemetry outbox has no dead letters. 503 only when a check
  fails; a warning (`degraded`) stays 200. The list of checks is given
  under the management-auth rule; anyone else gets the one-word answer.
  New settings `server.readiness.certificateWarnDays` (14) and
  `server.readiness.outboxPendingWarn` (10000).
- The CLI source is one module per command group (Task 114):
  `src/cli/cli.ts` went from about 2500 lines to the command list, the
  help text and the dispatch; the commands are in `src/cli/commands/`, and
  `src/cli/args.ts` is the one place options are read, replacing six
  hand-written readers. Each command still picks its own subcommand. No command, option or output changed: the
  declarations were moved by a script and compared with the original, and
  `test/cli/args-behaviour.test.ts` (61 argument lists, written against
  the old loops first) passes unchanged.
- A provider can be defined in the configuration (Task 114):
  `providers.<id>.kind: "openai-compatible"` with a `baseUrl` registers a
  provider that speaks Chat Completions, with optional `displayName`,
  `credential` and `capabilities`. Its models are named `<id>/<model>` on
  every surface, in `models.overrides` and in the routing modes. Before, an
  entry for an id without an adapter was ignored. The routing policy is not
  waived: requests are refused until `routing.contentUse` and
  `routing.dataRegion` have a record for the provider. A client's own
  credential is forwarded to it only when the entry sets
  `credentialMode: "client-passthrough"`, and a private base URL needs
  `allowPrivateNetwork` as for any provider.
- Provider adapters share one header lookup, one SSE frame splitter, one
  JSON body parse and one health probe (`src/providers/shared.ts`,
  Task 114) instead of a copy in each of seven adapters. The three SSE
  readers keep their own naming rules on top of the shared splitter.

- One schema migration mechanism for every SQLite store (Task 114).
  Each store lists its schema as ordered steps and `migrate` in
  `src/ops/sqlite.ts` applies the pending ones in one locked transaction,
  recording the count in SQLite's `user_version`. Two processes that open
  a file together (the gateway and an `aipp` command on the budget
  ledger) no longer race to add the same column. Existing files are
  upgraded in place on first open; nothing in them changes but the version
  number. See `docs/architecture/storage-durability.md`.

- Retention for every local log, and log writes off the request path
  (Task 113). New section `logs`: `retentionDays` (90) and `maxBytes`
  (256 MiB) apply to `routing-log.jsonl`, `window-burn.jsonl` and
  `dynamic-shadow.jsonl`, which grew without limit; the running gateway
  prunes them with the same streamed, atomic rewrite as the history log
  and says how many entries it removed. **Changed behaviour:** entries of
  those three logs older than 90 days are removed the first time the
  gateway starts serving after the upgrade; set `logs.retentionDays`
  before that to keep more. The history, routing, window-burn and shadow
  logs and the saved window readings are now written by a buffered
  asynchronous writer (`logs.flushIntervalMs`, 250 ms) and flushed on a
  normal stop, instead of synchronous file calls on every request. New
  keys `alerts.retentionDays`, `anomaly.maxBufferSize` and
  `subscriptionWindows.writeIntervalMs` replace values that were fixed in
  code.

- Tool authorization is chosen by the configuration and knows real tool
  names (Task 112). It stays off by default and is marked experimental.
  New keys: `tools.activePacks`, `tools.agent`,
  `tools.surfaces.<surface>` and `tools.trustClientHeaders`; a new
  built-in pack `read-only`. The `code` and `search` packs now list the
  names Claude Code and Codex send; names are compared without regard to
  case and an entry may end in `*`. A pack's `defaultPolicy: allow` now
  allows the tools the pack does not list. `aipp doctor` and the startup
  log name a selected pack or agent entry that does not exist, and a
  surface on which every request with tools would be refused.
  **Changed behaviour:** the `X-Task-Type` and `X-Agent-Id` request
  headers no longer choose the policy unless `tools.trustClientHeaders`
  is set. A setup that has `tools.enabled: true` and relied on those
  headers refuses every tool until `tools.activePacks` is set.

- The routing policy file is checked, and says why it is not applied
  (Task 112). A `policy.yaml` that is not valid YAML, has another
  version, an unknown key, an unknown `escalateOn` value, or
  `escalateOn` without `escalateTo` is not applied; the gateway log at
  startup, `aipp doctor` and `aipp policy replay` give each reason.
  Before, such a file switched the policy off silently. `escalateOn`
  values `rate_limit` and `error`, and an agent's `fallback` and
  `budgetPerDay`, were accepted and never acted on: they still load, and
  are now named in a warning. See `docs/operator.md`.

- The difficulty classifier is configurable and has a second mode
  (Task 111). `routing.classifier` holds the thresholds, the word groups
  and the size steps that were fixed in code; the defaults rate every
  request as before. `mode: structural` adds signals that do not depend on
  the language (tools offered, tool results so far, reasoning asked for,
  attachments) and sizes a conversation with its tool calls and results,
  which the default mode does not see. It is off until measured: `aipp
  classifier-eval` compares the two modes on the content log (local, free,
  no text printed), and each record of the dynamic shadow log carries the
  other mode's verdict as `classifierOther`. See `docs/classifier.md`.
  `aipp doctor` and `aipp models status` now state that no shipped model
  is rated `strong`, so a moderate request is routed like a complex one.

- A canonical request model for translation (Task 110, decision D-024).
  A request that has to be rewritten for its upstream is read into aipp's
  own model (`src/protocols/canonical/`) and written from there for the
  upstream, instead of first becoming a Chat Completions body. Each
  protocol has one reader and one writer; a writer returns what it could
  not carry, which is what `x-aipp-transform` reports. Requests the
  upstream understands as sent are relayed as before. Answers and streams
  are not changed (Tasks 131, 132). **Visible changes:**
  - `/v1/messages` and `/v1/responses` to a Gemini or Ollama model no
    longer pass through a chat body. Gemini now receives up to five stop
    strings from a Messages client and Ollama all of them (four before),
    and a cut is reported as `stop_sequences(truncated)`.
  - `/v1/responses` to Gemini reports a dropped effort as
    `reasoning.effort(dropped)`, the name the client used, not
    `reasoning_effort(dropped)`.
  - `/v1/chat/completions` to a Claude model: a content part of a kind
    Claude has no form for is now always reported (`refusal(dropped)` in
    an assistant message, `content_part(dropped)` for a part without a
    type); an image inside a `tool` message is sent on as an image in the
    tool result instead of being left out.
  - Gemini is no longer sent an empty model turn, and Ollama gets
    `system` for a `developer` message.

- A model catalogue (Task 109): capabilities, context window, output limit
  and lifecycle for about 880 models at 14 providers, shipped with the
  program as a snapshot of models.dev (MIT) and refreshable with
  `aipp models refresh`, which contacts the one address in
  `models.catalogue.refreshUrl` and is never run by the gateway itself.
  `aipp models status` and `aipp doctor` show its age and warn after
  `models.catalogue.maxAgeDays` (60). Your own records go in
  `models.catalogue.overrides`. See `docs/model-catalogue.md`.
  **Visible changes:**
  - A model aipp chooses itself (a fallback, a cross-provider equivalent,
    a complexity tier, a cascade step, an overflow candidate) must now be
    shown by the catalogue to support what the request carries: tools, a
    reasoning control, an image, a document, a JSON schema. A model with
    no record, or a record that says nothing about a needed capability, is
    left out. Before, only a recorded `unsupported` excluded a model. The
    model the client asked for is still never replaced on these grounds.
  - Images, documents and JSON schemas are now recognised as requirements,
    on all three surfaces; before, only tools and reasoning were.
  - An overflow candidate must be in the catalogue. `openai/gpt-5-mini`,
    the built-in fast-tier candidate at OpenAI, is in the catalogue no
    longer and is therefore not proposed, in shadow mode either. A
    replacement needs a rating from the owner
    (`docs/plans/2026-12-22-overnight-notes.md`).
  - Responses requests translated to Chat Completions take the reasoning
    control and `parallel_tool_calls` by the model's record instead of a
    provider-wide setting. For Gemini 3 Flash the dropped reasoning effort
    is now declared as `reasoning_effort(dropped)` (it was
    `reasoning.effort(dropped)`).
- `x-aipp-model-alias` on every response whose model name stood for
  another model (Task 109), for example
  `claude-opus-4-5=anthropic/claude-opus-4-6`.
- The response cache and the budget downgrade work on `/v1/chat/completions`
  and `/v1/responses` too (Task 108); before, both existed on `/v1/messages`
  only. A cached chat completion is replayed to a streaming client as chat
  chunks. A streamed Responses request is never answered from the cache. An
  answer is never shared between surfaces. **Visible change** with
  `routing.downgrade.enabled` or `budget.onBreach: downgrade`: Chat and
  Responses requests are now moved to the cheaper model as well, and carry
  `x-aipp-downgraded`.
- Claude on Amazon Bedrock and on Google Vertex AI (Task 107), with the
  Anthropic Messages body and no translation. Ask for a Bedrock inference
  profile id (`us.anthropic.claude-sonnet-5-5`) or `vertex/<model>`. Bedrock
  is authenticated with a Bedrock API key or a SigV4 signature (keys from
  the environment or a shared-credentials profile), Vertex with a Google
  token obtained from a credentials file; no key is held in the config and
  the client's own credential never travels to either. Bedrock's binary
  event stream is converted to Anthropic server-sent events. Errors come
  back in the Anthropic format. New settings: `providers.bedrock.profile`,
  `inferenceProfile`, `models`, `dropBetas`; `providers.vertex.project`,
  `location`, `credentialsFile`, `models`, `dropBetas`. See
  `docs/integrations/claude-platforms.md`. Not run against a live account.
- Overflow prefers the same model on another platform
  (`routing.dynamic.preferSameModel`, default on; owner decision
  2026-12-22): a session that leaves the subscription goes to Claude on
  Bedrock or Vertex when one is set up and costs less than staying, before
  a cheaper different model. Platform hops are priced from the Anthropic
  price, plus 10 percent on a geographic Bedrock profile. Overflow stays in
  shadow mode. **Visible change:** with an AWS or Google credential
  present, shadow records and `aipp savings` name the platform as the
  choice.
- Provider health is tracked per provider, per model and per account, and
  the provider's own rate-limit headers are honoured (Task 106). See
  `docs/provider-health.md`. A 429 now skips that account and model at
  once, for the time named by `retry-after`, `anthropic-ratelimit-*-reset`
  or `x-ratelimit-reset-*` (60 s without one, capped at one hour), and
  another account of the same provider is tried before another provider. An
  overloaded model (529, 503) fails over at once and is skipped after
  repeated failures, without stopping the provider's other models. After
  the wait one request is let through as a probe before the others follow.
  Translated error responses and the gateway's own "cooling down" refusal
  carry a `retry-after` header. New settings
  `routing.cooldown.rateLimitSeconds`, `maxRetryAfterSeconds` and
  `minFailureRatio`. **Visible changes:** a request refused because its
  only upstream is rate limited now gets 429 `rate_limit_error` (was 529
  `overloaded_error`); a single success no longer clears earlier failures,
  so an upstream failing half of its calls is now skipped; a request pinned
  to the client's own subscription is never refused by the gateway for
  cooldown and always receives the provider's own answer.
- Translation conformance suite (Task 101). `test/conformance` sends one
  request per feature down every translated route and checks the provider
  request against that provider's rules, the answer against what the client
  SDK reads, and that every feature is either carried or declared.
  `docs/translation-matrix.md` is generated from the results and the suite
  fails when the file is out of date. The suite found, and this change
  fixes: a Responses function call output sent as a list was passed to the
  model as one JSON string (text and images are now separated, the images
  moved to a user message); chat requests routed to Gemini or Ollama lost
  `response_format`, `stop`, `reasoning_effort`, `tool_choice` and file
  parts without a declaration, and Ollama lost user images. Gemini and
  Ollama now receive `response_format`, `stop` and inline images or files in
  their own form, Gemini also `tool_choice`; what has no equivalent is
  declared in `x-aipp-transform`. Messages requests routed to a chat
  upstream declare `output_config`, `context_management`, `mcp_servers` and
  `container` as dropped, and a `thinking` request the provider has no
  control for as `thinking_control(dropped)`; a Responses `reasoning.effort`
  with no control on the routed model is declared as
  `reasoning.effort(dropped)`. **Visible change:** Claude Code requests
  that overflow to GLM with adaptive thinking or an effort setting now carry
  these entries in `x-aipp-transform`; what is sent upstream is unchanged.
- Two translation failures confirmed by test and fixed (Task 100).
  **Behaviour change:** `/v1/responses` no longer routes to a Claude model.
  The request used to go to Anthropic in Chat Completions form and return an
  empty answer; it is now refused with a 400 that names the surfaces that do
  serve Claude, or served by the next model of a cascade. Thinking blocks
  without a signature (what a Messages client receives when a chat upstream
  reports reasoning) are removed before every hop and declared as
  `unsigned_thinking(dropped)`; before, they were replayed to Anthropic.
- Chat and Responses surface fixes (Task 99). Chat to Anthropic:
  `max_completion_tokens` is honoured (it was ignored, so answers were cut at
  4096 tokens); the default cap is the new `protocols.chatDefaultMaxTokens`;
  images are sent (they were dropped, and an image-only message became an
  empty text block Anthropic rejects); `stop`, `tool_choice: none` and
  `parallel_tool_calls: false` are carried; `usage.prompt_tokens` includes
  cached input. Every request control a translated route cannot carry is
  named in `x-aipp-transform` on all three surfaces. **Behaviour change:**
  `/v1/responses` no longer rejects a reasoning effort, tool type or input
  item type it does not know; a native OpenAI route gets the request as sent,
  and only translated routes refuse it. Unknown routes and oversized bodies on
  OpenAI-style paths answer in the OpenAI error envelope. Chat and Messages
  records take the session id from `x-aipp-session-id` too. A refusal maps to
  `content_filter` on the chat surface.
- Gemini and Ollama adapter fixes (Task 98). Gemini: a tool result is named
  after its function (it was the tool call id) and the results of parallel
  calls share one turn; `thoughtsTokenCount` is counted as output and
  reported as reasoning tokens; data URL images are sent as `inlineData`; a
  blocked prompt or an unusable tool call no longer looks like an empty,
  finished answer. Ollama: streamed tool calls and final token counts are
  kept. Both: errors 502, 504 and 408 are classified by the shared rules, so
  they are retried, fall back and count toward cooldown. A filtered answer
  maps to `refusal` on the non-streaming Messages path too (it was
  `stop_sequence`). The buffered chat stream sets the full SSE headers.
- Tool-call translation fixes (Task 97). On a translated Messages route,
  tool results are now sent before the user text of the same turn (Claude
  Code's usual turn shape got a 400 from chat upstreams), array tool results
  are joined as text instead of JSON, images in a tool result move to the
  following user message (declared as `tool_result_images(moved)`), and
  `is_error` is carried as a `[tool error]` prefix. On a translated
  Responses route, parallel `function_call` items become one assistant
  message. **Behaviour change:** a Messages request with a tool Anthropic
  defines or runs (`web_search_20250305`, `bash_20250124`, ...) is no longer
  sent to a translated route as a schema-less function; such routes are left
  out, and the request fails with a 400 when no Anthropic route remains.
- CI and repository hygiene (Task 96). Every GitHub action is pinned to a
  commit SHA (`trivy-action` was on the mutable `master` ref). CI now also
  runs the production build, `npm audit` and a Windows job, and tests the
  lowest supported Node. ESLint and the strict typecheck cover `src/net`,
  `src/runtime`, `src/council` and `src/proxy`, which were skipped.
  `engines.node` is `>=20.19.0` (it said `>=18`): the build and test tools
  need it, so no older version can be tested.
  Leftovers of the upstream fork are gone from `package.json`, the Vitest
  and TypeScript configs. The transitive `semver` advisory
  (GHSA-rfgr-cjwv-66j6, moderate) is fixed in the lockfile. The README
  installs from a checkout; the package was never on npm.
- Config and state-file safety (Task 95). **Behaviour change:** a
  `config.json` that is not valid JSON now stops every command with the line
  and column, instead of running on defaults; before, a later
  `aipp content-log off` saved those defaults over the file. State files are
  now really private on Windows: the home directory gets one inheritable grant
  to the current user (`chmod` did nothing there), and the list covers
  SQLite sidecars, `secrets.env`, token files, the shadow and window-burn
  logs and evaluation reports. `aipp doctor` reports private files other
  users can read. `aipp connect` replaces Claude Code's and Codex's settings
  files in one step and writes through symbolic links.
- Claude Code proxy fixes (Task 94). Cancelling in Claude Code (Esc) now
  cancels the request at the gateway and at Anthropic; before, generation ran
  to the end. The proxy re-issues its 30-day server certificate 7 days before
  expiry, so a long-running gateway no longer fails TLS after a month. A new
  authority also excludes every IP address (existing ones get this with
  `aipp proxy init --rotate`). The Codex pass-through never forwards the
  gateway token, in whichever header the client sent it.
- Browser-attack guard on the listener (Task 93). A loopback gateway now
  refuses requests whose `Host` is not a loopback name (DNS rebinding, 403),
  requests carrying a foreign `Origin` (cross-site, 403) and POST requests
  not sent as `application/json` (415). New settings `server.allowedHosts`,
  `server.allowedOrigins` and `server.requireJsonContentType`. The dashboard
  escapes every value it shows and is served with a Content-Security-Policy.
  **Behaviour change:** a client that POSTs without
  `content-type: application/json` (for example `curl -d` with no header) is
  now refused; add the header or set `server.requireJsonContentType` to
  `false`. A malformed run id on `/api/runs/<id>` answers 400, not 500.
- Claude Code proxy mode, with Remote Control (Task 82, D-022). aipp runs a
  local HTTPS proxy (`proxy` config, `127.0.0.1:4101`, on by default) and
  `aipp connect claude` now points Claude Code at it with `HTTPS_PROXY`,
  `NODE_EXTRA_CA_CERTS` and `NO_PROXY` instead of `ANTHROPIC_BASE_URL`, so
  Claude Code keeps `api.anthropic.com` as its endpoint and Remote Control
  stays available. The proxy opens only `api.anthropic.com`, sends only
  `POST /v1/messages` and `/v1/messages/count_tokens` to the gateway, relays
  everything else to Anthropic unchanged and tunnels other hosts unread. It
  needs a token (Basic auth, 407 without it), and its certificate authority
  is name-constrained to `api.anthropic.com`; key and token are restricted to
  the user. New: `aipp proxy init [--rotate]`, `aipp proxy status`,
  `aipp connect claude --base-url` for the old mode. Project scope writes
  `.claude/settings.local.json`. No new dependency. See
  `docs/remote-control.md`.

- `aipp balance` shows the money left on each provider account (Task 81):
  live from DeepSeek and OpenRouter, which publish a balance endpoint, and
  estimated elsewhere from `providers.<id>.prepaid` (amount and date) minus
  aipp's recorded spend. See `docs/balance.md`.

- Monthly budget window (Task 75.1): `budget.monthlyUsd` caps spend through
  aipp's own keys per UTC calendar month, checked after the hourly and daily
  ceilings, with the same breach actions and alerts. `0`, the default, means
  no monthly ceiling. `aipp quota status`, `aipp budget status`, `aipp doctor`
  and `aipp policy explain` show it. No database migration: the month is
  summed from the ledger's daily keys.
- Replay evaluation (Task 71): `aipp replay-eval` replays real turns from the
  content log (one per session, seeded) against candidate models through the
  gateway, and scores success, tool-call validity, cost, latency and a blind
  pairwise judge of another family against the original answers. A dry run
  that prices the worst case is the default; a real run needs `--approve-usd`
  and stops before passing it. See `docs/replay.md`.
- The council (Task 74): `council` config, `POST /api/council` and `aipp mcp`,
  a stdio MCP server whose `council` tool Claude Code or Codex can call for a
  hard question. Self-MoA by default (Opus 5.5 sampled three times, a GPT
  judge, an Opus chairman). Judges see only other families' answers,
  anonymized and shuffled; one revision round when judges disagree; a hard
  USD cap checked before every stage; the top-ranked answer if the chairman
  fails. Every stage goes through the gateway, so routing, data regions and
  pricing apply. Off by default. See `docs/council.md`.
- Window readings to Tokemetry (Task 67.3): with
  `integrations.tokemetry.limits.enabled`, the gateway pushes each changed
  subscription window (Claude and Codex) to `POST /api/v2/ingest/limits` as a
  gateway-sourced `LimitSnapshotV2`, using its own `ingest:limits` token and
  the collector's window names. The collector poll stays as a cross-check.
- Codex ChatGPT-login pass-through (Task 47): `aipp connect codex` points a
  ChatGPT-login Codex at `<gateway>/backend-api/codex` (`openai_base_url`),
  and the gateway forwards that traffic to chatgpt.com unchanged, with
  Codex's own credential, reading the plan's 5h and 7d windows into the
  subscription-window tracker. `providers.openai.subscriptionPassthrough:
false` turns it off; `subscriptions.codex.alertThresholds` sets its alert
  thresholds. Before, connect refused a ChatGPT-login Codex.
- Window-burn measurement and subscription downshift in shadow (Task 72): the
  gateway logs each change of a subscription window to `window-burn.jsonl`,
  and `aipp window-burn` reports dollars and tokens per 1% of a window by
  model. Shadow decisions record the in-family move an easy Opus or Fable
  session would make (`routing.dynamic.downshift`), and `aipp savings` prices
  it. There is no live mode: D-012 rules out rewriting subscription traffic.
- Per-provider limits (Task 77): `providers.<id>.limits` sets a budget per
  period (`1d`, `7d`, `30d`, `1mo`), requests and tokens per minute, allowed
  models and alert thresholds; a provider over a limit is skipped in routing.
  `subscriptions.claude` / `codex` override the window soft and hard limits
  and alert thresholds. `assets/config.schema.json` (and
  `aipp config schema`) give editors a JSON Schema of config.json.
- `{type: "dotenv", path, name}` credential references (Task 76): every
  provider key in one user-only `secrets.env`; an empty entry is a warning,
  not a failed startup.
- Dynamic routing go-live gate, parts 1-3 (Task 70): the cost estimate counts
  the prompt cache and a switch's one-time cache rewrite
  (`routing.dynamic.cachedShare`, `sessionTurns`); the window projection is
  damped (`used * (2 - elapsedShare)`); the built-in tier table comes from
  Terminal-Bench 4.1 with score, source and date per entry; candidates respect
  the project's data regions.
- Per-project data-region rule (Task 69): China-hosted providers (DeepSeek,
  Z.ai, Moonshot, MiniMax, DashScope, and their OpenRouter models) are refused
  unless the request's `x-aipp-project` is allowlisted in
  `routing.dataRegion.projects`. `aipp connect claude --project` writes the
  header. See docs/eligibility.md.
- Dynamic cheapest-adequate routing in shadow mode (`routing.dynamic.mode:
"shadow"`): per new session, the request's difficulty sets a quality floor
  and the cheapest rated, keyed and priced model that meets it is chosen; the
  subscription carries a shadow price that rises as its windows fill. Shadow
  mode only logs the decision to `dynamic-shadow.jsonl`, and `aipp savings`
  reports what would have moved (Task 68).
- Subscription-window awareness: the gateway reads the
  `anthropic-ratelimit-unified-*` headers of subscription responses (429s
  included) and keeps the latest 5-hour and 7-day utilization per account.
  `aipp quota status`, the dashboard and `GET /api/subscription-windows` show
  them; crossing `subscriptionWindows.thresholds` (default 80 and 95%) prints a
  warning and, with alerts on, raises a `subscription` alert once per window
  and reset (Task 67).
- `aipp connect claude|codex` and `aipp disconnect`: point Claude Code
  (`env.ANTHROPIC_BASE_URL`) or Codex (an `aipp` model provider) at the local
  gateway and restore the previous setting exactly. Connecting needs a
  loopback bind and a gateway that answers its health check, and refuses a
  ChatGPT-login Codex (Task 66).
- `aipp service install|uninstall|status`: start the gateway at logon without
  elevation (a Startup-folder supervisor on Windows; systemd and launchd user
  units elsewhere) (Task 66).
- `aipp savings`: the naive routing saving over the history log, overall and
  per session, priced at the served and at the requested model from the
  Tokemetry price snapshot. Subscription-served requests are kept out of the
  money totals. History entries now record the 5-minute and 1-hour cache
  writes separately and the serving credential class (Task 65).
- Current Claude models (Fable 5.2, 5.1 and 5, Opus 5.5, 5, 4.8 and 4.7,
  Sonnet 5.5 and 5, Haiku 5.5) in the OpenRouter cross-provider map, and
  built-in downgrade entries for the pairs that accept the same request
  parameters (Task 62). The
  friendly aliases `opus`, `sonnet` and `haiku` still point at the 4.x
  models.
- Ledger retention: `budget.retentionDays` (default 90). Older spend is
  rolled up per hour, closed reservations are deleted and stale uncertain
  ones written off with an audit row (Task 57).
- Current OpenAI models in the catalog: `gpt-5.6-luna`, `gpt-5.6-sol`,
  `gpt-5.6-terra`, `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.4-mini` and
  `gpt-5.4-nano`, as listed by the account's `/v1/models` on 2026-12-11
  (Task 61.2). `gpt-5.5-pro` is Responses-only.
- Claude Code can use Amazon Ergo (`model: "ergo"`) through the Chat
  Completions translation; a thinking budget maps to `reasoning_effort`
  (Task 53).
- Eligibility records (`routing.eligibility`) are hard routing filters on the
  provider, account and credential of every hop, including retries and
  fallbacks. A disallowed or unknown tuple is never dispatched, and the
  reasons are recorded on later attempts, in the Tokemetry export and in the
  routing log. Built-in records keep today's behaviour. See
  `docs/eligibility.md`.
- Native routes forward the client's request body bytes unchanged when
  nothing in the body changes. Unknown fields, key order and whitespace
  survive. Any rewrite (alias, fallback, tool policy, translation) is
  declared in the `x-aipp-transform` response header. See
  `docs/native-relay.md`.
- Native routes relay rate-limit, retry and request-id headers from the
  provider.
- The fixture recorder has a raw-byte mode that stores digests of inbound
  and outbound bodies to prove preservation.
- Spend admission on every surface and every hop. Each dispatched hop holds a
  durable reservation of its estimated cost, admitted in one `BEGIN
IMMEDIATE` transaction and settled from its usage event. Unknown usage
  keeps its liability until it is released with
  `aipp budget release <id> --reason ...`, which writes an audit row. Crash
  recovery marks interrupted reservations uncertain. A locked ledger returns
  an overload response. Spend events are never dropped. See `docs/budget.md`
  (best-effort, not a spend guarantee).
- Session binding. In `complexity`, `auto` and `cascade` modes a session
  (`x-aipp-session-id` or `x-claude-code-session-id`) keeps the model its
  first turn was routed to. Every session sticks to the account that served
  it. Hard policies still win. `routing.session.breakOnCompaction` defaults
  to `false`. See `docs/sessions.md`.
- Continuation-state guard. Signed thinking and encrypted reasoning are never
  dropped or replayed on another provider or account. Such hops are refused
  (the default), or the state is dropped and declared in `x-aipp-transform`
  (`routing.continuation.onBoundState: transform`). A dropped `cache_control`
  is always declared.
- Operator commands `aipp doctor`, `aipp quota status` and
  `aipp policy explain` (see `docs/operator.md`). They are read-only, print no
  secrets, list unresolved liability first and state the guarantee scope.
- Amazon Bedrock provider (`bedrock`) on the OpenAI-compatible Runtime
  endpoint, for Responses and Chat Completions. Auth is a Bedrock API key; the
  Region comes from `providers.bedrock.region`. Every Responses request is
  sent with `store: false`. Client credentials are never forwarded to AWS.
  Amazon Ergo is reachable as `ergo` (US profile) or `ergo-global`. Go
  verdict pending a live run; see `docs/integrations/bedrock.md`.
- `/v1/responses` and `/v1/chat/completions` use the retry, rotation and
  fallback hop loop of `/v1/messages`, with a distinct attempt id and budget
  admission per hop.

### Changed

- **A plan login is not replaced by a paid key** (Task 141). A Claude
  subscription or ChatGPT login on a route that cannot use it is refused with an
  explanation. Set the provider's `credentialMode` to `configured` to allow it.
  When another credential than the client's was used, the response says so in
  `x-aipp-credential`. A retry after a dropped connection keeps the client's key.
- **OpenRouter models of unknown vendors, and `openrouter/auto`, are refused**:
  their data region is not known. Allow one with `routing.dataRegion.models`. A
  chat request with OpenRouter's own `models`, `provider.only` or
  `provider.order` is refused too. Bedrock's
  region follows the AWS Region and the inference profile (Task 142).
- A local key with a budget is refused while aipp has no prices (Task 143).
- `aipp replay-eval` and `council-eval` leave out turns of a project that has
  its own data regions, unless `--project` names it (Task 142).
- `GET /api/runs` never contains request or response content (Task 142).
- Rows of the sessions, traces and mesh episode databases are removed after
  `logs.retentionDays` (Task 143).
- The Codex pass-through no longer forwards `x-aipp-` request headers to
  the provider (Task 119). They are for the gateway.
- The gateway's request loop exists once (Task 108). `/v1/messages`,
  `/v1/responses` and `/v1/chat/completions` each carried a copy of the hop
  loop; now one loop serves all three and each surface supplies only how its
  bodies are built and rendered. The HTTP listener and the management
  endpoints moved out of the `Gateway` class. No behaviour change by itself;
  see `docs/architecture/gateway-structure.md`.
- `providers.anthropic.subscriptionPassthrough: false` now refuses a Claude
  subscription token on `/v1/responses` and `/v1/chat/completions` as well
  (403, code `subscription_passthrough_off`). Before, those surfaces removed
  the token and served the request on the configured API key without saying
  so. With the default (passthrough on) nothing changes.
- `aipp connect claude` uses proxy mode by default (Task 82); `--base-url`
  keeps the previous behaviour. Connecting in one mode undoes the other for
  the same scope, and `aipp connect --status` names the mode and whether
  Remote Control is available. With the proxy, a LAN-bound gateway no longer
  stops `connect`: the proxy adds the gateway token itself.

### Removed

- The unused `tokenPool` option of the Anthropic adapter and
  `anthropicTokenPool` of the provider registry (Task 106). Nothing
  constructed a pool. The `TokenPool` class is deprecated and kept until
  its removal is confirmed.
- `BudgetManager.reset()` and `RESET_ADJUSTMENT_MODEL` (Task 102). Nothing
  called the method, and it lowered the month's total by a day of real
  spend.

- Retired and unavailable models are gone from the built-in tables
  (Task 60.4). OpenAI: `gpt-4.1-nano`, `o3-mini`, `o4-mini`, `o3-pro`,
  `gpt-5.3` (`gpt-5.3-chat`), `o1` and `gpt-4-turbo`, none of which the
  account's `/v1/models` lists. Anthropic: the Claude 3 and 3.5 ids and the
  `claude-*-4-latest` downgrade entries, all retired. Google: `gemini-1.5-*`,
  `gemini-2.0-flash(-lite)`, `gemini-2.5-pro`, `gemini-2.5-flash` and
  `gemini-3-pro-preview`, shut down. Mappings that pointed at them now point
  at live models; notably the default downgrade sent `claude-sonnet-4-6` to
  the retired `claude-3-5-haiku-20241022` and now uses `claude-haiku-4-5`.

### Fixed

- Second review (2026-12-25, Task 147), settings and service:
  - `preset use`, `content-log on|off` and `mesh on|off` change only their own
    setting. They wrote temporary `AIPP_*` values and every default into
    `config.json`.
  - `migrate-from-relayplane` keeps a config, history and budget that exist, also
    with `--force` (`--replace-config` replaces the config, after a copy), does
    not turn the response cache on, puts the mesh data where it is read, and does
    not run beside a gateway or on an unreadable config.
  - `connect`, a change by hand, `connect` again and `disconnect` give back the
    changed value. `connect codex` does not write into a text of several lines.
    `connect claude` changes nothing while no proxy with the current token answers.
    Unusual forms in `config.toml` are refused, and a `#` in a value is kept.
  - The copy of a project's settings is kept in the aipp home, not beside the file.
  - `service install` replaces a running Windows supervisor from this version on (an
    older one must be uninstalled first; it says so), works with accented
    letters in paths, and hands on `AIPP_HOME`; systemd paths are quoted, and an install
    on Linux restarts a running gateway.
  - `config show` hides `proxy.clientKey`, local keys, webhook paths and passwords
    in addresses.
  - A cancelled request no longer fails others that wait for the same Vertex token.
  - The council tool waits longer than five minutes and sends `AIPP_KEY`.
  - `codex remove` takes the login off aipp.
- Second review (2026-12-25, Task 146), figures and decisions:
  - A usage window that has reset since it was read no longer counts as used up.
    Live overflow would have moved sessions to the paid API for it.
  - The council, `replay-eval` and `council-eval` price cached tokens of
    OpenAI-format providers right (they were subtracted twice, so costs came out
    too low), and one-hour cache writes at their own price. The worst case of a
    replay includes cache writes. Costs in reports made before are too low.
  - `aipp savings` prices cache writes as input for a provider without a price
    for them, instead of leaving most Claude requests out. The shadow report
    counts only the requests for the model a decision is about, and shadow mode
    decides when live mode would. Lines logged before are marked in the report.
  - `aipp window-burn` leaves the readings of a ChatGPT plan out.
  - Cache health, the per-minute token limits of providers and the metric
    `aipp_tokens_total` count cached tokens once.
  - `aipp balance` gives no estimate while budgets are off, counts costs entered
    by `budget release --actual`, and uses the UTC month like the budget.
  - `aipp policy replay` names the rules it cannot test; `policy explain` knows
    the monthly ceiling and says when `budget.unpriced` blocks a model.
  - `council-eval` recommends nothing on fewer than 20 judged answers, and books
    a council that failed after it was paid for. A call that timed out or broke
    counts at its estimate against the approved amount.
  - Budget alerts cover the monthly ceiling, each threshold once a month; of several reached at once,
    the highest is sent. The dashboard says how many paid
    requests have no price. A full ChatGPT window no longer marks the other one.
    The status line says when its reading is old.
- Second review (2026-12-25, Task 145):
  - An idle connection to the Claude Code proxy no longer keeps the gateway from
    stopping. The proxy bounds its connections (`server.maxConnections`).
  - An answer that breaks off reaches Claude Code as a broken connection. Through
    the proxy it was not told, and waited.
  - The tool policy rules on every name a tool carries. A second name could hide
    the first since the change of the same day.
  - Mixed tool calls in a stream no longer cost time that grows with the square
    of their length, and text between them no longer cuts them off.
  - A key's budget no longer stops requests on the client's own plan. Fallbacks
    behind a refused plan login are tried. A retry with the client's own key also
    happens when the conversation holds signed thinking.
  - A streamed answer keeps a word that happens to be the key of a local server.
    An empty `error` field is no error.
  - `aipp start` waits long enough for a gateway that is stopping, and not at all
    for one that is at work. It reads the configuration after the wait.
- `aipp service install` wrote a path that does not exist into the startup
  script, so a service installed since the CLI was split up (Task 114) could not
  start the gateway. Install again if you did so in between.
- Review: errors that a provider sends inside a stream or with a success status
  reach the client as errors, are not cached, and can fall back. Before, they
  looked like short or empty answers that had ended well (Task 141).
- Review: a gpt-6 tool call cut off by the token limit is reported as cut off,
  not as a finished call with empty input (Task 141).
- Review: streamed Messages and Responses answers from Ollama are no longer
  empty (Task 141).
- Review: pruning a log beside a queued write could stop that log for good and
  keep the gateway from stopping (Task 141).
- Review: the response cache keeps the answers of different models apart
  (Task 141).
- Review: provider, key and overflow limits count requests in flight, and book
  an answer that ended without usage at its estimated cost (Task 143).
- Review: Claude on Vertex and Bedrock was under-priced when the prompt cache
  was used. An empty price list no longer replaces good prices (Task 143).
- Review: two gateways can no longer share a state directory; a port in use is
  a clean error; a stop waits a bounded time for exports, probes and pruning
  (Task 143).
- Review: Tokemetry events are given up at once only for the answers 400, 413
  and 422, no longer for a 404 (Task 143).
- Review: `aipp disconnect codex` after a reconnect restores the original
  setting, also after a change of login (Task 143).
- Review: a cache, outbox or token-count error no longer fails a request that
  was answered. Damaged spend files are kept aside and reported (Task 143).
- Review: mixed parallel tool calls keep their own arguments; refusals, cut-off
  answers, `null` fields and Claude on Bedrock for chat clients are translated
  correctly. See `docs/translation-rules.md` (Task 144).
- Review: a pinned session sends a turn with an image to a model that can see
  it (Task 144).
- `integrations.tokemetry.batchMaxBytes` and `queueMaxBytes` were
  documented and did nothing (Task 127). Both are enforced now. An
  export is split into requests of at most `batchMaxBytes`. The outbox
  stops growing at `queueMaxBytes`: exported rows are removed early, and
  if that is not enough a new event is refused, counted and reported
  (a warning in the gateway log, `refused` in `aipp tokemetry status`).
  Pending and dead rows are never removed to make room; refused requests
  can be queued again with `aipp tokemetry backfill`.
- `aipp tokemetry status|dlq|redrive|backfill` and `aipp doctor` read the
  outbox at `integrations.tokemetry.queuePath` when it is set (Task
  127). They read the default file whatever the setting said.
- A session pinned to a model kept its pin after the routing settings
  were changed in a running gateway (Task 119; the reload is from Task
  115). A pin is valid only under the routing settings it was taken
  with; that check compared against a version worked out once at start.
  It is now worked out again after every applied change.
- A provider health check called a rejected key healthy (Task 114). The
  probes sent no credential and counted every status below 500 as
  healthy, so a 401 passed. A probe now sends the gateway's own key for
  that provider and only a 2xx answer is healthy; a provider with no
  configured key is reported unhealthy. Bedrock, which has no free call
  on its runtime host, reports whether credentials are configured, as
  Vertex does. Nothing in the gateway calls the probes on the request
  path; this changes what `healthCheck` returns to code that asks.

- The anomaly detector raised a false agent-loop alert on ordinary Claude
  Code sessions (Task 113). It compared requests by input plus output
  tokens, and Anthropic leaves cached prompt tokens out of the input
  count, so every short turn of a long cached conversation looked the
  same. The comparison now includes cache reads and writes. A count
  threshold above 100 could never be reached, because only 100 requests
  were remembered; the detector now remembers at least as many as its
  thresholds need.

- A subscription-window reading was thrown away when its file could not be
  written (Task 113). The reading is now kept in memory and used; the
  failed write is reported.

- Dynamic routing checked a candidate's context window against the input
  alone. It now keeps room for the answer as well: the request's own
  output cap, or `routing.dynamic.expectedOutputTokens` when it names
  none (Task 111). A candidate that fits less than that is not proposed.

- Graceful shutdown (Task 105). On a stop signal the gateway now refuses
  new requests, waits up to `server.shutdownGraceSeconds` (30) for the
  running ones, cuts what is left, and only then drains its sinks, sends the
  last Tokemetry batch and closes its databases. Before, the databases were
  closed while streams were still running: their final usage events were
  lost and their budget reservations stayed open. The Claude Code proxy no
  longer cuts its running requests the moment a stop begins. A second stop
  signal ends the wait instead of killing the process mid-shutdown.
  `Ctrl+Break` and a closing terminal now stop the gateway in the same
  orderly way. The systemd and launchd service definitions allow 60 seconds
  for the stop. **Visible change:** stopping a gateway with a stream running
  now takes up to 30 seconds instead of returning at once.

- Upstream timeouts and failed streams (Task 104).
  - **Timeouts are enforced.** Each provider has four: `connectMs` (10 s),
    `firstByteMs` (300 s; Ollama 600 s), `requestMs` (600 s) and
    `streamIdleMs` (300 s; Anthropic 120 s), each overridable under
    `providers.<id>.timeouts`. The values the adapters declared before were
    never applied; only the HTTP client's own 300 s defaults were.
  - **Visible change:** a request that times out after it was sent is no
    longer retried and no longer falls back to another model. The provider
    may still be generating the answer, so a second call could be billed on
    top of the first. A timeout while connecting is still retried.
  - **Visible change:** a stream that fails midway (connection lost, idle
    timeout, or the upstream closing without finishing) now ends with the
    surface's error event, `event: error` on Messages, an `error` chunk on
    chat, `response.failed` on Responses, and the connection is then cut.
    Before, the body ended normally; on translated routes the gateway even
    wrote a normal finish, so a partial answer looked complete.
  - A streamed request counts as a success, resets the provider's cooldown
    counter and marks its session as served only when the stream has ended
    well. A stream that fails counts against the provider's cooldown. The
    attempt's latency covers the whole stream, and time to first token is
    recorded for streamed requests.
  - A client that disconnects during a retry backoff ends the request at
    once instead of after the backoff.
  - The upstream body is cancelled, not only released, when the client stops
    reading early.
  - The SSE reframer no longer rescans a whole unfinished frame for every
    chunk (a 4 MB frame in 4000 chunks: 5.9 s before), and refuses a frame
    over 32 MiB instead of growing without limit.

- Tokemetry export survives an outage (Task 103). An event was
  dead-lettered after five attempts, about half a minute; it is now retried
  with a capped backoff until it has failed for
  `integrations.tokemetry.retry.maxAgeDays` (7 days). `aipp tokemetry
redrive` puts dead events back in the queue. The outbox no longer only
  grows: exported rows are removed after `retention.exportedDays` (7) and
  dead rows after `retention.deadDays` (90), never a pending one, and the
  request ids of removed rows are kept for the backfill. Rows claimed for an
  export are leased, so two gateways on one outbox do not both send them.
  `aipp tokemetry status` shows the age of the oldest pending event and the
  expired count. An existing outbox file is migrated in place when opened.
- Budget correctness (Task 102).
  - A model without a price reserved $0 and booked nothing, so its traffic
    passed every ceiling. It is now reserved and booked at a fallback price:
    a configured rate, else the highest prices known for its provider.
    `budget.unpriced.action: "refuse"` blocks such hops instead. Local
    providers (`budget.unpriced.freeProviders`, default Ollama) cost
    nothing. A cache category without a price is priced from the input
    price. **Visible change:** spend on such models now counts, so a
    ceiling can be reached that was not reached before; the budget status
    reports `fallbackPricedEvents`.
  - `unpricedEvents` was an in-memory count, lost at restart. Both counts
    are now kept in `budget.db` and reported for the UTC month.
  - A streamed Chat Completions request relayed to a chat provider never
    asked for usage, so it booked nothing and left its reservation open.
    The gateway now adds `stream_options.include_usage`, declares
    `stream_options(usage)`, and removes the usage chunk from the stream
    when the client did not ask for it (`protocols.chatStreamUsage`).
  - The admission estimate prices a request with `cache_control` as a cache
    write (1.25x input, 2x for a 1-hour cache).
  - The overflow cap counted booked spend only, so concurrent requests
    could pass it together. An overflow hop now reserves its estimated cost
    before it is sent.
  - The budget status, `check()` and the breach downgrade saw another
    process's spend only when the hour changed. They now re-read the totals
    whenever another process has written to the ledger.
  - The per-provider limits and the overflow cap use the same fallback
    price as the budget.
- Streamed requests to Gemini now ask for SSE (`?alt=sse`) (Task 75.6).
  Without it Gemini streamed a JSON array the gateway could not read, so
  every streamed Gemini answer reached Claude Code empty.
- Streamed Gemini answers keep their tool calls and usage (Task 75.5).
  Claude Code always streams, and the Google stream parser kept only text,
  so a turn routed to Gemini lost every tool call, ended as `end_turn`, and
  was recorded without tokens or cost. A Messages stream that opened a tool
  block and then stopped normally now ends as `tool_use`.
- Claude Code requests with tools to GPT-6 models no longer fail with 400
  (Task 75.4). In Chat Completions those models refuse function tools at
  every reasoning effort, so Messages requests to models matching
  `providers.openai.responsesModels` (default `gpt-6*`) now go to the
  Responses API with `store: false`, and the reply, JSON or a stream, is
  mapped back. See `docs/integrations/openai.md`.
- Tool-using requests routed to Gemini no longer fail with 400 (Task 75.3).
  A tool's JSON Schema now goes in `parametersJsonSchema`, which takes JSON
  Schema, instead of `parameters`, which takes only an OpenAPI subset and
  rejected `additionalProperties` and `$schema` from Claude Code's tools. The
  top-level `$schema` is dropped.
- The replay judge gets its own output allowance, `--judge-max-tokens`
  (default 4096, was a fixed 1024), and a turn left undecided records why
  (Task 71.6). Amazon Ergo spent 1024 tokens on reasoning before its verdict
  on 4 of 6 real turns.
- `aipp replay-eval` skips Claude Code's probe requests (`max_tokens` below 256) and caps each candidate's `max_tokens` at `--max-tokens` (Task 71.5).
  Before, a 1-token probe could be picked as a turn, and the original
  allowance (up to 32,000) was sent while the spend check assumed
  `--max-tokens`.
- Together, Perplexity, Fireworks and Mistral can be named as
  `<provider>/<model>` (Task 75.2). They were missing from the providers a
  slash name may use, and a slash name kept only its first two parts, so a
  Together id such as `meta-llama/Llama-3.2-3B-Instruct-Turbo` was cut. Both
  returned 400 Unknown model.
- Subscription window readings are filed under the organization
  (`anthropic-organization-id`), not the OAuth token, so a token refresh no
  longer starts a new account, repeats threshold alerts or hides the readings
  from dynamic routing.
- The complexity classifier no longer scores client-injected context: Claude
  Code's `<system-reminder>` blocks (CLAUDE.md, memory) inside the user turn
  made a one-line prompt rate `complex`. A turn holding only injected context
  is skipped like a tool-result turn (Task 68.5).
- The complexity router rated every turn of an agent tool loop as simple when
  no session pin applied: a Messages turn that only returns tool results has
  no text, and that empty turn was scored. The last user message with text is
  scored now. Responses requests were scored as empty too, since their
  `input_text` parts and string `input` were dropped; both are read now
  (Task 65).
- OpenRouter routes to Claude models used hyphenated ids
  (`anthropic/claude-sonnet-4-6`) that OpenRouter does not list, so every such
  fallback failed. They now use OpenRouter's dotted ids
  (`anthropic/claude-sonnet-4.6`), checked against its public model list
  (Task 62).
- `aipp policy explain` now matches the live route: a subscription token
  pins the Messages route, and a budget downgrade is applied to the primary
  and shown (Task 58, review L4). Planning and the downgrade decision are
  shared with the request path.
- Startup recovery no longer clobbers another live process's in-flight
  reservations: each process holds a boot lease with a 30 s heartbeat, and
  only rows of dead boots are recovered, at start and on every heartbeat
  (Task 57).
- A budget ceiling of 0 means no ceiling; it used to block every request
  (Task 60.1).
- `onBreach: "downgrade"` now routes `/v1/messages` to `budget.downgradeTo`
  while a daily or hourly ceiling is reached; it used to admit the request
  unchanged and `downgradeTo` was never read (Task 60.2).
- A hop that never reached the provider (connection refused, DNS failure,
  connect timeout, TLS certificate failure, egress refusal) releases its
  budget reservation instead of holding it as `uncertain` (Task 60.3).
- Every Codex request was recorded as `client_cancelled` with estimated
  usage: Codex hangs up as soon as `response.completed` arrives, before the
  upstream body ends. A stream whose final event reached the client is now a
  success with observed usage, on native and translated routes (Task 54.14).
- `aipp budget status` and `aipp quota status` no longer create the ledger
  database (Task 54.13).
- A failed price refresh backs off (5 s doubling, up to 5 min) instead of
  fetching and warning on every request while Tokemetry is down
  (Task 54.11).
- A budget threshold alert suppressed by the alert cooldown stays due, so a
  threshold crossed just after midnight UTC is still reported (Task 54.12).
- `npm start` pointed at a file the build does not produce (Task 54.7).
- The local history log records cache writes (`cacheWriteTokens`); a cached
  Claude Code prompt looked like a few input tokens there (Task 54.8).
- `aipp doctor` passes on a default install: a missing price snapshot is a
  warning only when budgets or cost anomaly detection use prices. It reports
  an unreadable credential file instead of aborting, and warns about
  `alerts.webhookAllowPrivateNetwork` (Task 54.9).
- `aipp budget release --actual Infinity` is refused (Task 54.9).
- Errors on translated routes now carry the provider's message (redacted),
  for example why OpenAI refused a request from Claude Code. Only
  `Upstream error 404` reached the client before (Task 54.6).
- A client that disconnected mid-stream, or before the first byte, was
  recorded as `provider_stream_error`, because the aborted upstream read
  looked like a provider failure. It is `client_cancelled` again (Task 54.3).
- A failed spend write could end the gateway process: the ledger promise was
  never awaited, and Node exits on an unhandled rejection. The error now
  reaches the event registry, which logs it (Task 54.4).
- A spend write that finds the budget database busy is retried with backoff
  instead of being dropped; the docs no longer claim spend events are never
  lost (Task 54.5).
- Claude Code (or any Anthropic client) through aipp to a current OpenAI
  model failed with `400 Unsupported parameter: 'max_tokens'`. Translated
  requests to OpenAI now send `max_completion_tokens`; other providers keep
  `max_tokens`, and a client's own chat body is unchanged (Task 54.1).
- Translated answers to Anthropic clients (Claude Code on GLM or Ergo) now
  report cached prompt tokens as `cache_read_input_tokens`, with
  `input_tokens` excluding them. Streamed answers counted cached tokens twice,
  and non-streamed ones dropped the cache count.
- Usage exported to Tokemetry for OpenAI, Z.ai, Bedrock, Google and
  OpenAI-compatible providers no longer counts cached input twice:
  `input_tokens` now excludes cache reads, as Tokemetry's pricing expects.
- Budget alerts fire. `budget.alertThresholds` crossings (spend plus open
  liability, once per threshold per day) and admission breaches were computed
  but never sent to the alert manager. The alert manager is now built whenever
  alerts and budgets are on, without needing anomaly detection.
- Budget and anomaly costs come from a local snapshot of Tokemetry's rate
  cards (`GET /api/v2/pricing`), refreshed hourly and saved across restarts.
  The hand-kept price table is removed. It knew only older Claude models, so
  every current model was priced at $0 and budget ceilings never fired. A
  model the snapshot does not price is now counted as unpriced, never booked
  as $0. New `budget.useTokemetryPricing` (default true) and
  `budget.pricingTtlMinutes`. The budget status reports snapshot health,
  unpriced events, and the API-price equivalent of subscription traffic.
  `/v1/estimate` prefers snapshot prices and reports `pricing_source`.
- The `providers.<id>` config block is applied. `credential` (an env or file
  reference), `baseUrl` and `enabled` were validated and then ignored: every
  provider used its default endpoint and its own env var. A disabled provider
  is now rejected with an actionable error and left out of fallbacks, and an
  entry for an unknown provider id logs a startup warning.
- A streamed response that failed upstream mid-way (a thrown error, an
  Anthropic `event: error` frame or a Responses `response.failed` event) is
  recorded as `provider_stream_error` instead of a success, with the same
  abort-estimated or uncertain usage as a cancelled stream.
- Anthropic advisor-tool iterations (`usage.iterations[]`, beta
  `advisor-tool-2026-03-01`) are counted. The top-level usage is the executor's
  only, so each `advisor_message` iteration is now kept per model, priced at
  that model's rate by the budget and anomaly detection, and exported as
  `extra.gateway.sub_inferences`. Executor iterations are not added again.
- A streamed request the client abandoned is recorded as `client_cancelled`,
  not as a success. Its output is estimated from the relayed text (provenance
  `abort-estimated`) when the provider had reported input tokens, and is left
  `uncertain` otherwise. A client that disconnects before the first byte now
  produces a usage event too, and the unread upstream body is released.
- Streamed responses report the same usage categories as buffered ones:
  Anthropic cache writes split by TTL (5m / 1h), and reasoning tokens from
  Chat Completions and Responses streams. Previously a stream kept only input,
  output and cache-read counts, so cache writes were never counted for Claude
  Code traffic.
- Usage the provider did not report is no longer recorded as 0 tokens. The
  event carries null counts and provenance `uncertain` (the provenance values
  are now `observed`, `estimated`, `abort-estimated`, `uncertain` and
  `provider-billed`, replacing `provider_reported` / `local_estimate`). Budget
  and anomaly detection no longer price such events as $0, the dashboard
  counts them separately, and history entries store null. Requests that never
  reached a provider (cache hit, budget or policy rejection, cooldown) record
  an exact 0. The Tokemetry wire is unchanged apart from two new
  `extra.gateway` fields.
- A response-cache hit for a streaming request is replayed as an Anthropic
  event stream, like the miss that filled it. It used to return a JSON body to
  a client expecting `text/event-stream`.
- Request bodies are now read as bytes and decoded once. Concatenating raw
  chunks as strings corrupted any multi-byte UTF-8 character (accented text,
  emoji, CJK) that happened to straddle a TCP chunk boundary, replacing it with
  U+FFFD before the request reached the provider.
- The request size cap is enforced while the body streams in: an oversized body
  gets `413` as soon as the cap is crossed, the rest of the upload is discarded
  rather than buffered, and a still-streaming upload is cut off after one
  second.
- `POST /v1/messages` rejected mid-conversation system messages with
  `400 messages.N.role: must be "user" or "assistant"`. Claude Code places
  operator instructions as `{"role":"system"}` entries inside the `messages`
  array so they do not invalidate the cached prefix; the upstream accepts this
  on models that support it, but the gateway's parser allowed only `user` and
  `assistant`. The error came from the gateway, not the upstream, and made the
  Messages surface unusable for any conversation carrying one. Placement rules
  are deliberately left to the upstream — a proxy stricter than the API it
  fronts produces failures a client cannot work around.

### Security

- **A review of the whole code base** (2026-12-25, Tasks 141 to 144) found the
  points below and those marked "review" under Fixed and Changed.
- A placeholder API key from a client no longer exempts a request from the
  content-use and eligibility rules. The key counts only when it is in the
  header the provider reads and is really sent (Task 141).
- `x-aipp-model` no longer sends a client's key to the vendor of the other
  model. Of two credentials in one request only the matching one is sent. A
  subscription token goes only to Anthropic's own address or to this machine,
  and is refused as a configured key (Task 141).
- A key that a provider repeats in an error is removed whatever its format
  (Task 141).
- The tool policy also rules on MCP servers, custom tools, shell tools and the
  older `functions` field (Task 142).
- A local key's model list holds for `count_tokens`, for a conformance run and
  for policy rules a client selects by a header. A refused session override is
  not kept, and overrides are kept per key (Task 142).
- Logged prompts and answers on the dashboard API need the content key, which
  only the owner can read: `aipp content-log key` (Task 142).
- Other sites cannot load from the gateway (`Sec-Fetch-Site`), malformed `Host`
  values are refused, and off loopback a caller without the access token is
  refused before its body is read (Task 142).
- A body that names a field twice is sent on as it was checked. A long model
  name cannot stall the gateway through a key's pattern. A Google model name
  cannot change the address. Unstreamed answers are limited to 64 MiB, and
  connections to `server.maxConnections` (1000) (Task 142).
- The content log leaves out what the secret scan knows as a key (Task 142).
- A subscription-pinned request whose account is not eligible is refused
  instead of being rotated to another account, where the operator's
  configured key would have served it (Task 59, review L3).
- The continuation guard compares the credential class (client key,
  configured key, subscription) of the turn that issued bound state, so a
  retry on the operator's key no longer replays reasoning encrypted for the
  client's own organization (Task 56, review L1).
- Encrypted reasoning with an unknown origin (no session id, or after a
  restart) is stripped and declared when Bedrock is usable besides OpenAI,
  instead of being forwarded to whichever provider the request was routed
  to (Task 61.1, owner decision).
- The continuation guard recognises Codex's `session_id` header and keeps a
  session's origin across model switches, so a Codex conversation moved
  between OpenAI and Ergo no longer forwards one provider's encrypted
  reasoning to the other (Task 55, review M1).
- Response cache (when enabled): the key covers the whole request body, so
  requests that differ only in `output_format`, `mcp_servers` or similar no
  longer share an answer, and the lookup runs after tool authorization with
  the tool decision in the key, so a cached answer never bypasses a tool
  pack (Task 54.10).
- The egress guard refuses the IPv6 tunnelling and translation ranges
  (6to4, Teredo, local NAT64, IPv4-translated) and deprecated site-local
  addresses (Task 54.9).
- `count_tokens` redacts credentials echoed in an upstream error body, like
  the other native routes (Task 54.9).
- A client's own API key whose vendor cannot be told from its shape is now
  forwarded only to the provider of the model the client named. A routing
  mode, policy rule or model override that moved the request to another
  vendor used to send, for example, an OpenAI key to DeepSeek (Task 54.2).
- Off loopback, `GET /v1/models` now requires the gateway token like every
  other `/v1` endpoint. It returns 401 without it. Only `/health` stays open.
  Loopback setups are unchanged.
- zod upgraded to 4.6.7 (GHSA-mrhx-c7xc-m3w5: memory exhaustion validating
  oversized constrained collections). Config defaults are unchanged (checked
  byte for byte against zod 3). Validation messages keep their paths but use
  zod 4 wording; for example, an invalid enum value is no longer echoed.
  vitest and @vitest/coverage-v8 upgraded to 4.1.12, and the remaining
  dev-toolchain advisories fixed: `npm audit` reports none.
- A client's own upstream credential is forwarded only on a native, primary
  route to the provider it belongs to. Before, every route forwarded it ahead
  of the configured key, so a translated or fallback route could send a Claude
  subscription token or an Anthropic key to OpenAI or another provider. New
  `providers.<id>.credentialMode` (`client-passthrough` by default, or
  `configured`). A Claude subscription request is pinned to the requested
  Anthropic model with no fallback or retry, and can be refused with
  `providers.anthropic.subscriptionPassthrough: false`. Attempts record
  `credential_class`; subscription traffic is not counted as API spend.
- Startup warns when content logging is on and the gateway binds a
  non-loopback host, because the local log then holds prompts and responses
  from every client on the network (D-015).
- Outbound requests (providers, Tokemetry export, alert webhook) are checked at
  connect time, not only at config load: a hostname that resolves to a
  private, loopback, link-local, CGNAT or metadata address is refused, every
  DNS answer is validated (DNS rebinding), literal IPs are refused in any
  spelling including IPv4-mapped IPv6, and redirects are never followed (an
  upstream 3xx becomes a 502). Configured local services stay reachable
  through an exact-origin allowlist. Adds `undici` 7.30.5 (pinned) as a
  dependency.
- `alerts.webhookUrl` and `integrations.tokemetry.baseUrl` are now validated at
  config load. A private or loopback endpoint needs
  `alerts.webhookAllowPrivateNetwork` or
  `integrations.tokemetry.allowPrivateNetwork`. **Upgrade note:** a config
  with a loopback or plain-http Tokemetry endpoint now fails to load until the
  opt-in is set.
- `isPrivateHost` no longer flags public names that start with `fd`, `fc` or
  `fe80` (for example `fdroid.org`), and now catches CGNAT and IPv4-mapped
  IPv6 addresses.
- The local response cache is now **off by default**. When enabled, its key
  includes a fingerprint of the upstream credential and the `anthropic-beta` /
  `anthropic-version` headers, plus the `thinking`, `metadata` and `stream`
  fields, so a response can no longer be replayed to another account or to a
  request with different beta features. Only an explicit `temperature: 0` is
  treated as deterministic; the old "unset counts as deterministic" behaviour is
  available as `cache.unsetTemperatureIsDeterministic`. Provider prompt caching
  is unaffected.
- Every local SQLite database is opened through one helper that sets
  `journal_mode=WAL`, `synchronous=FULL` and a bounded `busy_timeout` on every
  open (configurable under `storage.sqlite`). better-sqlite3 silently reopens
  WAL databases at `synchronous=NORMAL`, so from the second start onward a
  committed Tokemetry outbox row could be lost on power failure despite the
  code claiming it was fsynced. See `docs/architecture/storage-durability.md`.
- Budget `reset()` no longer deletes spend history; it appends offsetting
  `adjustment:reset` rows.
- Inference endpoints (`POST /v1/*`) now require the gateway access token when
  the gateway is bound to a non-loopback host; previously only management
  endpoints did, so any LAN caller could spend the configured provider keys.
  The token is accepted in `x-aipp-token`, as a Bearer value or as `x-api-key`.
- The gateway access token is no longer forwarded to upstream providers. A
  client that presented it as `Authorization: Bearer` (or `x-api-key`) had it
  passed through as the provider credential. It is now stripped before dispatch
  and the configured provider key is used; a client's own provider credential
  (such as a Claude subscription token) still passes through unchanged.
- `server.accessToken` accepts a credential reference
  (`{"type":"env","name":...}` or `{"type":"file","path":...}`). Inline tokens
  still load but log a deprecation warning; a reference that resolves to nothing
  on a non-loopback host refuses to start.
- Upgraded the `vitest` / `@vitest/coverage-v8` dev toolchain from 1.x to 4.x,
  clearing five advisories rooted in `esbuild` (reached through `vite` and
  `vite-node`). All were development-only — the shipped dependency set is
  `better-sqlite3`, `js-yaml`, and `zod` — but no in-range fix existed, since
  the patch lands in `vite` 6.4.3 and the toolchain was pinned to `vite` 5.
  `npm audit` now reports zero findings for the full tree and for production
  alone; `trivy fs` reports no HIGH/CRITICAL.

### Changed

- `docs/integrations/codex.md`: Codex sends the hosted `web_search` tool by
  default, so it needs either `allowedHostedTools: ["web_search"]` or
  `web_search = "disabled"` in Codex; the latter for any non-OpenAI model.
- An upstream error that arrives complete (for example a 429 or 500) is now
  recorded as zero tokens with provenance `estimated` instead of `uncertain`.
  Its budget reservation is released instead of being held until
  `aipp budget release`, and Tokemetry no longer counts it as a call with
  unknown usage. Connection failures and cut-off streams stay `uncertain`.
- When a hop fails upstream and every remaining fallback is excluded by
  eligibility, the client now gets the upstream error (for example 429 with
  `retry-after`) plus an `x-aipp-eligibility-excluded` header, instead of a 403. Clients retry a 429 or 5xx but stop on a 403.
- `POST /v1/estimate` no longer falls back to a built-in price table. For a
  model the Tokemetry snapshot does not price, it returns the token counts
  with `estimated_cost_usd: null` and `pricing_source: "unpriced"`, instead of
  a guessed price labelled `advisory`.
- The output estimate for a stream cut off before its final usage now uses
  `budget.admission.charsPerToken` instead of a separate fixed 3, so one setting
  defines characters per token. The default is still 3, so nothing changes
  unless you tune it.
- A cross-provider fallback no longer silently drops signed thinking. A
  conversation carrying it stays on Anthropic and returns the provider's error
  instead of falling back. Set `routing.continuation.onBoundState` to
  `transform` for the old behaviour, now declared.
- `budget.onBreach` defaults to `block` (was `downgrade`, OD-6). Budgets were
  only enforced on `/v1/messages` and the per-request ceiling never fired.
  Responses and Chat Completions traffic is now budgeted too.
- An upstream error on a native route is relayed with the provider's own
  status and body. For example, an Anthropic 500 is no longer turned into a
  gateway 529 `overloaded_error`. Translated routes keep the gateway
  envelope.
- Reported coverage moved from 95.77% to 91.88% lines. No source or test
  changed: vitest 4's v8 provider remaps coverage more accurately, so the new
  figure is a better measurement rather than a regression. Both sit well above
  the 80% line / 70% branch gate.

## 2.1.0 (2026-08-06)

Work that landed after the `v2.0.0` tag (`1ba4a9e`).

### Changed

- **Incremental client-side streaming** — a `stream: true` request is now served
  incrementally on every surface instead of being buffered. A verbatim upstream
  is forwarded byte for byte as chunks arrive; a translated upstream is decoded
  and re-encoded one frame at a time, so client time-to-first-token tracks
  upstream TTFT rather than upstream completion. Gemini and Ollama chat
  upstreams have no incremental translator and remain buffered. See
  `docs/architecture/streaming.md`.
- A streaming request's usage event is emitted when the stream ends, carrying
  the token counts from the upstream's trailing frames; previously a streamed
  response reported no usage at all.

### Fixed

- `POST /v1/messages` with `stream: true` returned a JSON body rather than an
  event stream. On a native Anthropic upstream it returned the raw SSE text
  JSON-stringified as `application/json`; on a translated upstream it fed
  upstream SSE to the object translator. No Anthropic SSE client could consume
  either.
- `POST /v1/responses` with `stream: true` on a chat upstream requested a
  streaming upstream and then parsed the resulting SSE text as a completed
  `chat.completion`.
- Streamed responses recorded an empty response body in `history.jsonl`.
  Content logging is on by default and most traffic streams, so the response
  side of the history log was effectively empty. The assistant text and tool
  calls are now rebuilt from the deltas and recorded when the stream ends,
  capped at 128 KiB.

### Added

- Cross-source dedup overlap harness (`test/live/tokemetry-overlap.mjs`) and
  gate-runnable coverage that a provider request id reaches the ingest
  `event_id`, which is what makes proxy and transcript-collector reports
  collapse to one row.

## 2.0.0

The greenfield rewrite. aiproviderproxy replaces the legacy RelayPlane proxy: a
local, multi-protocol AI gateway with no cloud account and no phone-home. The
package is renamed to `aiproviderproxy` and the CLI to `aipp`.

### Added

- **Three client surfaces on one listener** — Anthropic Messages, OpenAI
  Responses (Codex), and OpenAI Chat Completions, with cross-protocol
  translation.
- **Providers** — Anthropic, OpenAI, Google (Gemini), Ollama, Z.ai (GLM), and
  eight OpenAI-compatible providers, behind a capability-aware model registry.
- **Routing** — passthrough / standard / complexity / auto / cascade modes,
  capability-preserving fallback, pre-stream retry with backoff, provider
  cooldowns, budget downgrade, account rotation, and an optional agent-routing
  policy with an offline replay tool. Every fallback is a distinct, observable,
  linked lifecycle event.
- **Local subsystems** — dashboard with an exporter-health panel, unified
  budget enforcement, alerts and anomaly detection, an exact-match response
  cache (cache hits excluded from export), a local-only mesh/memory store, and
  content-log governance.
- **Tokemetry export (optional, off by default)** — content-free usage metadata
  to a single endpoint via a durable commit-before-export outbox with
  deduplication.
- **Security** — SSRF base-URL validation, header allowlists, constant-time
  token comparison, owner-only state-file permissions, request size / JSON-depth
  limits, redaction on every diagnostic path, and an egress-allowlist test.
- **Operations** — `aipp` CLI (start, config, content-log, tokemetry, policy,
  alerts, cache, mesh, service, migrate-from-relayplane); run-at-boot service
  templates for systemd, launchd, and Windows Scheduled Tasks.

### Changed

- Two documented parity differences from the legacy proxy (both improvements):
  cache-read tokens are preserved into usage, and Anthropic thinking blocks
  surface a counts-only diagnostics header instead of being dropped.

### Removed

- The legacy standalone proxy, all RelayPlane cloud integration, remote
  mesh/osmosis sync, telemetry pings, and signup/star nudges.
- The RelayPlane-scoped npm dependencies; `better-sqlite3` is now a direct
  dependency.

### Security

- `npm audit` (production) and `trivy fs` report no HIGH/CRITICAL findings.

### Migration

- `aipp migrate-from-relayplane` imports an existing `~/.relayplane` install. The
  old state directory is left untouched for rollback. See `docs/migration.md`.

## v1.9.0 (2026-04-02)

### Features

**Multi-account token pooling** (`packages/proxy`) — transparently pool multiple Anthropic API keys / Claude Max OAT tokens and select the best available one per request.

- **Auto-detect incoming tokens**: tokens sent by Claude Code, Cursor, or any client via `Authorization: Bearer` are registered in the pool automatically (priority 10). Zero config change required for single-account users.
- **Explicit config accounts**: add additional tokens under `providers.anthropic.accounts[]` in `~/.relayplane/config.json` (priority 0 by default = tried first). Perfect for users with 2+ Claude Max subscriptions.
- **Smart selection**: pool skips rate-limited tokens and proactively throttles at 90% of the known upstream RPM limit. Ties broken by fewest requests this minute.
- **Transparent 429 retry**: if the selected token receives a 429, the proxy immediately retries with the next available token. Accurate `retry-after` is returned to the client only when all tokens are exhausted.
- **Learn from headers**: `anthropic-ratelimit-requests-limit`, `anthropic-ratelimit-requests-remaining`, and `retry-after` headers are observed on every response to keep per-token rate-limit state fresh.
- **Status endpoint**: `GET /v1/token-pool/status` returns per-account label, priority, requests-this-minute, known RPM limit, and rate-limit expiry.
- **Dashboard widget**: new "Token Pool" collapsible section in the embedded dashboard shows live per-token status and a utilisation bar.

### Config example

```json
{
  "providers": {
    "anthropic": {
      "accounts": [
        { "label": "newmax", "apiKey": "sk-ant-oat01-...", "priority": 0 },
        { "label": "default", "apiKey": "sk-ant-oat01-...", "priority": 1 }
      ]
    }
  }
}
```

Backward compatible: single-token users (env var `ANTHROPIC_API_KEY` or incoming auth passthrough) see no behaviour change.

---

## v1.8.40 and earlier

See git log for prior release notes.
