# PRD v2.3 errata and clarifications

Task 31 (M0). Research checked PRD v2.3 (`aiproviderproxyv2.3`) against
vendor documentation and local probes. This list is binding: no task may carry
an item forward uncorrected. Each item quotes or locates the PRD text (section
and line in `.taskmaster/docs/prd-v2.3/PRD_aiproviderproxyv2.3.md`), gives the
correction, its source, and the tasks it affects.

Two kinds of item:

- **Erratum:** the PRD states something that is wrong.
- **Clarification:** the PRD is silent, generic or imprecise, and an
  implementation that follows it literally would get it wrong.

Summary: errata E-01, E-02, E-04, E-05, E-07. Clarifications E-03, E-06,
E-08 to E-12. E-13 records a deliberate owner deviation from PRD 7.2.

Research date: 2026-12-09. The working papers are under
`.taskmaster/docs/prd-v2.3/`: `research-providers.md` and `research-infra.md`.
They, and the PRD copy whose line numbers are cited, are local working papers
that are not in the repository; each item here states the PRD text it relies on.
Items marked "local probe" were also confirmed by running code on the audit host
(Node 22.21.0, Windows).

## E-01. Abort fallback is an estimate, not a bound (erratum, PRD 6.2)

- **PRD (line 182):** after a client abort without terminal usage, reconcile
  "using the conservative abort-fallback bound" computed from relayed bytes.
- **Correction:** it is an estimate only. The provider bills hidden or
  encrypted reasoning tokens, tokens generated but not yet relayed when the
  client disconnected, and advisor iterations. None of these is visible to the
  gateway. A reserved budget liability must stay until reconciliation, and the
  usage must be marked uncertain, never treated as final.
- **Sources:**
  https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback,
  https://community.openai.com/t/cancelling-stream-does-not-show-usage/1377768
- **Affects:** 32, 36, 37.

## E-02. `usage.iterations[]` belongs to the beta advisor tool (erratum, PRD 9.1)

- **PRD (line 238):** "normalize and sum each iteration ... rather than
  summing only top-level counters", for server-side sub-inferences in general.
- **Correction:** `usage.iterations[]` appears only with the beta advisor tool
  (`advisor-tool-2026-03-01`). The top-level usage counts executor tokens only,
  so the billed total is the sum of the iterations alone, not the top level
  plus the iterations. Advisor output is unbounded unless `max_uses` is set.
- **Sources:**
  https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool,
  https://platform.claude.com/docs/en/api/beta/messages/create
- **Affects:** 32, 25.

## E-03. Which providers have threshold brackets today (clarification, PRD 9.1)

- **PRD (line 237):** context-threshold brackets "e.g., >100K or >272K".
  The examples are valid. An earlier working note claimed the PRD used an
  "Anthropic >200K" example; it does not.
- **Clarification:** Claude 4.6 and later models get the full 1M context at
  standard pricing. The >200K premium does not apply to current models. The
  OpenAI >272K bracket (2x input and cache, 1.5x output, for the full request)
  is confirmed, as is a Gemini 3.1 Pro Preview >200K bracket. Threshold
  brackets must be data in the price snapshot, not code.
- **Sources:** https://platform.claude.com/docs/en/about-claude/pricing,
  https://developers.openai.com/api/docs/pricing,
  https://aistudio.google.com/docs/pricing
- **Affects:** 25, 36.

## E-04. `node:sqlite` rename is described wrongly (erratum, PRD 10.2)

- **PRD (line 281):** isolate "`DatabaseSync` vs. `Database` class naming
  across Node LTS releases".
- **Correction:** `DatabaseSync` was renamed to `Database` in Node 26.11, and
  `DatabaseSync` stays as a deprecated alias (DEP0210). It is a one-way rename,
  not a split between LTS lines. The API is synchronous only, so it gives no
  event-loop benefit over better-sqlite3.
- **Sources:**
  https://nodejs.org/docs/latest-v26.x/api/deprecations.html#dep0210-sqlitedatabasesync,
  https://nodejs.org/docs/latest-v22.x/api/sqlite.html
- **Affects:** owner decision D-017.

## E-05. better-sqlite3 13 ships linux-arm64 prebuilds (erratum, PRD 10.2)

- **PRD (line 281):** `node:sqlite` is the way "to avoid ARM64 C++ native
  compilation on Jetson".
- **Correction:** better-sqlite3 13.2.0 uses N-API, ships prebuilds inside the
  npm package (`linux-arm64`, `linuxmusl-arm64`, `gypfile: false`) and needs
  Node >= 22. No compile is expected on Node 22, 24 or 26. The glibc baseline of
  the prebuild on Ubuntu 22.04 (glibc 2.35) is still to be verified on the
  device (task 19).
- **Sources:** https://github.com/WiseLibs/better-sqlite3/releases/tag/v13.2.0,
  the package.json of better-sqlite3 13.2.0.
- **Affects:** 19, D-017.

## E-06. `synchronous=FULL` must be set on every open (clarification, PRD 10.3)

- **PRD (line 291):** choose the sync policy explicitly, `FULL` as the
  starting choice. Correct, but silent on how the setting is applied.
- **Correction:** better-sqlite3 is compiled with
  `SQLITE_DEFAULT_WAL_SYNCHRONOUS=1`, so a reopened WAL database runs at
  `NORMAL` unless the pragma is set on every connection. Under `NORMAL` in WAL
  mode, the last commits can be lost on power failure. Local probe: a reopened
  outbox reported `synchronous=1`. Fixed in task 28.
- **Source:** https://sqlite.org/pragma.html#pragma_synchronous
- **Affects:** 28 (done), 36.

## E-07. undici 8 does not work with Node 22's built-in fetch (erratum, PRD 14)

- **PRD (line 364):** outbound clients "(`undici` / Node `fetch`)" enforce
  the check in a `connect.lookup` hook, as if either client could take it.
- **Correction:** Node 22 bundles undici 6.22. The global `fetch` given an
  Agent from undici 8.14.1 fails with `UND_ERR_INVALID_ARG`. Agents from 6.22.0
  and 7.30.5 work. Use undici as an explicit dependency, with its own `fetch`
  and Agent. Local probe confirmed. `net.BlockList` in `connect` checks the
  address actually connected to (`ERR_IP_BLOCKED`). Implemented in task 30
  with undici 7.30.5, since undici 8 also needs Node >= 22.19.
- **Sources:** https://nodejs.org/api/globals.html,
  https://nodejs.org/api/net.html
- **Affects:** 30 (done), 39, 40.

## E-08. No encrypted systemd credentials on JetPack 6 (clarification, PRD 14)

- **PRD (line 362):** prefer OS/`systemd` credential facilities "with a
  documented headless unlock/key-management plan".
- **Correction:** encrypted credentials (`systemd-creds`,
  `LoadCredentialEncrypted=`) need systemd 250. JetPack 6 is Ubuntu 22.04 with
  systemd 249.11. Plaintext `LoadCredential=` (systemd 247) works. JetPack 7.2
  (systemd 255) would support it, but owner decision D-018 keeps JetPack 6.
- **Sources:** https://packages.ubuntu.com/jammy-updates/systemd,
  https://developer.nvidia.com/embedded/jetpack/downloads/archive-7.2.md
- **Affects:** 19.

## E-09. Bedrock `/openai/v1` stores responses by default (clarification, PRD 8)

- **PRD (line 221):** evaluate `/openai/v1` as a native relay target. Silent
  on storage and retention.
- **Correction:** `store` defaults to `true`, and Bedrock retains input and
  output for 30 days in the serving Region. An account with data retention
  mode `none` rejects an explicit `store=true`. The relay must send
  `store: false` unless the operator opts in. In this API, `input_tokens`
  includes `cached_tokens` and `cache_write_tokens`.
- **Source:**
  https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html
- **Affects:** 39, 48.

## E-10. Ergo surfaces, residency and cache counting (clarification, PRD 8)

- **PRD (lines 220, 223, 225):** Messages clients reach Ergo through the AI
  SDK Converse path; a Global profile must not satisfy EU-only policy without
  evidence. Research confirms both and adds the points below.
- **Clarification:** Ergo 1.0 is served through Converse and the OpenAI
  Responses API, not the Anthropic Messages API, so Claude Code needs
  translation (task 40). No EU geo profile exists; EU Regions are reachable only through the
  Global profile. Converse `inputTokens` excludes cache reads and writes, while
  the Responses API `input_tokens` includes them; normalise per surface.
- **Sources:**
  https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html,
  https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0-coding-tools.html,
  https://docs.aws.amazon.com/bedrock/latest/userguide/endpoints.html
- **Affects:** 39, 40.

## E-11. AI SDK string model IDs go to the Vercel AI Gateway (clarification, ADR-03)

- **PRD (line 220):** use the pinned direct-provider package. Silent on how
  models are selected.
- **Correction:** a plain string model ID resolves through the global default
  provider, which is the Vercel AI Gateway. Always pass provider objects
  (`createAmazonBedrock(...)`). A stray `AWS_BEARER_TOKEN_BEDROCK` in the
  environment overrides SigV4 signing.
- **Sources:**
  https://ai-sdk.dev/docs/ai-sdk-core/provider-management,
  https://ai-sdk.dev/providers/ai-sdk-providers/amazon-bedrock
- **Affects:** 40, 45.

## E-12. OTel GenAI conventions moved and renamed a field (clarification, PRD 12)

- **PRD (line 307):** use a version-pinned GenAI mapping and "verify exact
  token/cache names". The research did that verification.
- **Correction:** the GenAI conventions now live in
  `semantic-conventions-genai` v0.1.0, at development stability.
  `gen_ai.usage.cache_creation.input_tokens` was renamed to
  `gen_ai.usage.cache_write.input_tokens`.
- **Sources:** https://github.com/open-telemetry/semantic-conventions-genai,
  https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/
- **Affects:** 43 (deferred).

## E-13. Subscription credentials: owner deviation and vendor difference (PRD 7.2)

- **PRD (line 204):** subscription gateway dispatch defaults to disabled
  unless clearly permitted.
- **Deviation and clarification:**
  - Anthropic's terms prohibit third-party intermediation of plan
    credentials. Owner decision D-012 keeps transparent passthrough for
    personal, local use on native Anthropic routes only, never stored and
    never sent to another upstream.
  - OpenAI documents a permitted ChatGPT-auth gateway path, to first-party
    OpenAI only (deferred task 47).
- **Sources:** https://code.claude.com/docs/en/legal-and-compliance,
  https://learn.chatgpt.com/docs/auth,
  https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway
- **Affects:** 33, 47.
