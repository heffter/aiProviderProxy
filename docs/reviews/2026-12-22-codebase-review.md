# aipp codebase review and product plan, 2026-12-22

Reviewed at commit `6e6ffc8` (main), version 2.1.0: 170 source files, about
41,500 lines of TypeScript, 177 test files.

## 1. Verdict

aipp is a careful, well-tested gateway whose strongest parts are the ones
competitors mostly lack: subscription pass-through with window tracking, a
transactional budget ledger, a socket-level egress guard, byte-preserving
native relay and session pinning. Its weakest parts are:

1. **Cross-protocol translation of tool calls.** Several common inputs produce
   a request the upstream rejects with 400. This matters the moment overflow
   goes live, because overflow sends Claude Code sessions to non-Anthropic
   models.
2. **The loopback listener trusts every local caller, including the browser.**
   No Host, Origin or Content-Type check exists.
3. **One 4,300-line `Gateway` class** holds three near-identical request
   handlers. Features land on one surface and not the others.
4. **Model knowledge is hardcoded and thin.** The capability registry holds only
   GLM and Ergo records, so capability-preserving fallback does nothing for
   Anthropic, OpenAI and Google models.
5. **Safety nets that exist only on paper**: adapter timeouts, the token pool,
   time-to-first-token, outbox purge and policy escalation are declared or
   written but never called.

Nothing found is a reason to stop using aipp for the current setup (Claude Code
on the subscription, native Anthropic path, loopback). The translation defects
must be fixed before overflow live mode is switched on.

## 2. Method and limits

- Three reviewers read the code in parallel (gateway core; routing, providers
  and protocols; ops, config, CLI and tests). One researcher surveyed
  competitors. I read the architecture docs, decision records and plans, and
  re-checked the most severe findings against the code myself.
- **No tests, builds or gates were run.** Every finding comes from reading code.
- Status column in the tables: **V** = I re-read the cited code and it shows
  the defect. **R** = reported by a reviewer who read the code; I did not
  re-check it. **P** = plausible; the code suggests it but nobody traced a full
  failing path.
- The competitor research is weaker than the code review. The researcher marked
  most product details as unverified. I verified four points separately
  (section 8). Treat the rest of section 7 as leads, not facts.
- Line numbers refer to commit `6e6ffc8`.

## 3. What is done well

- **Credential policy per hop** (`src/gateway/credential-policy.ts`): only the
  native primary hop carries the client's key, keys stay with their vendor, the
  gateway token is stripped and compared in constant time.
- **Egress guard** (`src/net/egress.ts`): addresses are checked at socket
  connect time, private addresses in a DNS answer are refused, redirects are
  never followed.
- **Budget ledger** (`src/ops/budget/ledger.ts`): `BEGIN IMMEDIATE` admission,
  idempotent attempt ids, crash recovery that keeps uncertain liability,
  per-boot heartbeat.
- **Pricing honesty**: an unknown price is reported as unpriced, never as $0;
  cache reads and writes are priced separately.
- **Streaming**: bounded Buffer intake, streaming decoder, backpressure that
  races drain against close, usage reported once from `finally`.
- **Native fidelity**: original bytes are kept unless the body really changed,
  and changes are declared in `x-aipp-transform`.
- **Tests**: behavioural, with real SQLite files and injected transports; no
  `vi.mock` anywhere. Dependency injection is consistent.
- **Decision records** D-011 to D-022 with revisit triggers for deferred work.

## 4. Code review findings

### 4.1 Critical and high

| ID  | Sev      | St  | Where                                                                                     | Defect and consequence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | -------- | --- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | critical | V   | `src/protocols/anthropic/translate.ts:143-156`                                            | A user message holding `tool_result` plus text is emitted as user text first, tool messages after. OpenAI-style upstreams require tool messages directly after the assistant `tool_calls` and answer 400. Claude Code sends this shape routinely (tool result plus a reminder text). Fix: emit tool messages first.                                                                                                                                                                                                                                                                                                                                                   |
| S1  | high     | V   | `src/gateway/server.ts:528-537`, `:2117-2212`; `src/gateway/intake.ts`                    | On a loopback bind every endpoint is open and no Host, Origin or Content-Type is checked. A web page can send a `text/plain` POST (no CORS preflight) to `/v1/messages`, `/v1/chat/completions` or `/api/council` and spend the configured keys. With DNS rebinding it can read `/api/runs`, which returns logged prompts and responses. Chrome 142+ prompts for loopback access from public sites, which lowers but does not remove the risk; other browsers and local HTML are not covered. Fix: allowlist Host (`127.0.0.1`, `localhost`, `[::1]` with the port), reject any request carrying an `Origin` not on an allowlist, require `application/json` on POST. |
| T2  | high     | V   | `src/protocols/openai-responses/translate.ts:133-146`                                     | Each `function_call` item becomes its own assistant message. Parallel calls produce `assistant(c1), assistant(c2), tool, tool`, which chat upstreams reject. Fix: merge consecutive calls into one assistant message.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| T3  | high     | V   | `src/protocols/anthropic/translate.ts:128-131`                                            | Array tool results are passed through `JSON.stringify`; `is_error` is dropped. An image result becomes base64 text inside a JSON string, which inflates context and cost. Fix: flatten text parts, map images to image parts.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| T4  | high     | V   | `src/protocols/openai-chat/request.ts:137-156`, `translate.ts:163`                        | `max_completion_tokens` is never read. A chat client routed to Anthropic is capped at the default 4096 and truncated silently.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| T5  | high     | V   | `src/providers/google/translate.ts:285-292`                                               | `thoughtsTokenCount` is not read. Gemini thinking output is billed by Google but missing from usage, budget and Tokemetry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| T6  | high     | V   | `src/protocols/openai-responses/request.ts:33-38` and `:257-297`                          | The Responses parser accepts only effort `minimal/low/medium/high` and a fixed list of tool and item types, and it runs before routing, so it also blocks native OpenAI routes. Newer effort values or item types get a 400 from aipp, not from OpenAI. Fix: validate strictly only on translated hops.                                                                                                                                                                                                                                                                                                                                                               |
| T7  | high     | R   | `src/providers/google/translate.ts:195-207`                                               | Gemini `functionResponse.name` is filled with the tool call id, and each tool result is a separate turn. Parallel calls break Gemini's call/response pairing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| T8  | high     | R   | `src/protocols/openai-chat/translate.ts:79-83`                                            | Chat to Anthropic drops `image_url` parts. An image-only message becomes an empty text block, which Anthropic rejects.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| T9  | high     | R   | `src/providers/ollama/translate.ts:200-215`                                               | Ollama stream chunks keep only `message.content`: tool calls and final usage are lost on streaming.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| T10 | high     | P   | `src/gateway/server.ts:4044-4060`, `src/providers/anthropic/adapter.ts:214-226`           | `/v1/responses` has no Anthropic codec: a non-native hop is sent a Chat-shaped body, and the Anthropic adapter posts it to `/v1/messages` unchanged. A Responses client asking for a Claude model would get a 400. No test covers this path.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| T11 | high     | P   | `src/protocols/anthropic/stream-encoder.ts:322-323`, `src/routing/continuation.ts:93-105` | Reasoning from chat upstreams becomes unsigned thinking blocks, and the continuation guard ignores unsigned thinking. A session served by GLM that later reaches native Anthropic may replay blocks Anthropic rejects.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| G1  | high     | V   | `src/proxy/server.ts:142-178`                                                             | The Claude Code proxy relay never destroys its upstream request when the client side closes. Pressing Esc in Claude Code does not cancel generation: tokens keep being produced and the event is recorded as success. The Codex pass-through has the handler (`codex-passthrough.ts:270-274`); this path does not.                                                                                                                                                                                                                                                                                                                                                    |
| G2  | high     | V   | `src/gateway/server.ts:418-432`, `:4634-4641`; `src/ops/budget/budget.ts:762-772`         | Verbatim streamed chat does not request `include_usage` (a deliberate choice, documented in the comment). With budget on, each such request ends with unknown usage and keeps its reservation, so the window fills with phantom liability. Fix: inject `include_usage` and strip the extra chunk when the client did not ask for it, or reconcile with an estimate.                                                                                                                                                                                                                                                                                                   |
| O1  | high     | V   | `src/integrations/tokemetry/batcher.ts:48-53`                                             | The export batcher gives up after 5 attempts with 1/2/4/8 s backoff, and composition passes no override. A Tokemetry restart or token rotation of about 30 s dead-letters every event in that window. `aipp tokemetry dlq` only lists them; nothing re-drives. Fix: give up by age, make limits config, add a redrive command.                                                                                                                                                                                                                                                                                                                                        |
| O2  | high     | V   | `src/ops/budget/budget.ts:587`, `ledger.ts:643-658`                                       | An unpriced model reserves `liabilityUsd ?? 0` and books nothing on reconcile. A model missing from the price snapshot passes every ceiling even with `onBreach: block`. Fix: a configurable fallback rate, or refuse unpriced hops when budget is enabled.                                                                                                                                                                                                                                                                                                                                                                                                           |

### 4.2 Medium

| ID  | St  | Where                                                                                   | Defect                                                                                                                                                                                                                                                                                                 |
| --- | --- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| G3  | V   | `src/providers/types.ts:51-53`, `src/net/egress.ts:328`                                 | Adapter `timeouts` (`connectMs`, `requestMs`, `streamIdleMs`) are declared and never read. Only undici's implicit 300 s applies. A stalled stream holds a request for five minutes; a long non-streaming call past 300 s is classified as timeout and may be retried while the first call still bills. |
| G4  | V   | `src/runtime/composition.ts:670-714`, `src/gateway/server.ts:5236`                      | Shutdown calls `server.close()` without waiting and closes the SQLite stores while streams are still running. Their final events are lost and reservations become uncertain.                                                                                                                           |
| G5  | V   | `src/proxy/server.ts:96-104`, `src/proxy/certs.ts:243`                                  | The proxy leaf certificate is issued once at start, valid 30 days. A gateway running longer than that as a service starts failing every Claude Code handshake.                                                                                                                                         |
| G6  | V   | `src/lifecycle/attempt.ts:111`                                                          | `markFirstToken` has no caller: time-to-first-token is always empty. On streams, success, cooldown success and latency are recorded when headers arrive, so a stream that dies midway still counts as healthy.                                                                                         |
| G7  | R   | `src/gateway/stream-pipeline.ts:179-181`, `server.ts:5357-5365`                         | A mid-stream upstream failure ends the HTTP body cleanly with no error frame. Some SDKs accept the partial message as complete. Fix: emit a protocol error event, then destroy the socket.                                                                                                             |
| G8  | R   | `src/gateway/server.ts:2649-2690`, `:3342-3347`                                         | `retry-after` and rate-limit headers are ignored for backoff and dropped from translated error responses.                                                                                                                                                                                              |
| G9  | R   | `src/proxy/certs.ts:220-225`                                                            | The CA name constraint covers DNS names only. A stolen CA key could mint a certificate for an IP address. Add empty-range IP subtrees.                                                                                                                                                                 |
| G10 | V   | `src/gateway/transport.ts:58-62`                                                        | An abandoned upstream body is released, not cancelled; the socket stays checked out until the upstream closes.                                                                                                                                                                                         |
| R1  | R   | `src/routing/cooldown.ts`, `server.ts:2605`                                             | Cooldown is keyed by provider only, has no half-open probe and ignores `Retry-After`. One Opus 429 cools every Anthropic model and account.                                                                                                                                                            |
| R2  | V   | `src/providers/anthropic/token-pool.ts`                                                 | `TokenPool` is never constructed in production code. The advertised key rotation does not happen.                                                                                                                                                                                                      |
| R3  | R   | `src/models/builtin.ts:108`, `src/routing/engine.ts:271-275`                            | The registry holds only GLM and Ergo, and the filter drops only models marked `unsupported`. An image request can fall back to a non-vision model.                                                                                                                                                     |
| R4  | R   | `src/routing/complexity.ts:122-168`                                                     | The classifier is English keyword and length scoring, and counts only text parts. A turn carrying 150k tokens of tool results scores like a short chat; non-English prompts always score simple.                                                                                                       |
| R5  | R   | `src/tools/authorization.ts:216`, `:300-301`                                            | Tool policy: a pack's `defaultPolicy: allow` has no effect; the pack is chosen from client-sent headers; built-in names (`bash`) do not match Claude Code's (`Bash`), so enabling enforcement would reject Claude Code.                                                                                |
| R6  | R   | `src/providers/google/adapter.ts:65-79`, `ollama/adapter.ts:56-69`                      | Gemini and Ollama map 502/504/408 to `internal_error`, which triggers no retry, fallback or cooldown.                                                                                                                                                                                                  |
| R7  | R   | several translate files                                                                 | Request controls dropped with no diagnostic: `response_format`, `stop`, `parallel_tool_calls: false`, `tool_choice: none`, `stop_sequences`, `top_k`, document blocks, URL images, `text.format`, `input_file`. Stop reasons map differently on streaming and non-streaming paths.                     |
| R8  | R   | `src/protocols/openai-chat/translate.ts:226-231`                                        | Chat clients see `prompt_tokens` without cache reads or writes (for example 3 prompt tokens with 50,000 cached).                                                                                                                                                                                       |
| O3  | V   | `src/config/loader.ts:132-139`                                                          | Invalid JSON in `config.json` falls back to defaults with only a warning. A later `aipp content-log off` then saves defaults over the file. Fix: make it fatal for `start` and for any command that saves.                                                                                             |
| O4  | V   | `src/config/security.ts:35-42`                                                          | `secureFile` is a bare `chmod`, which on Windows only toggles read-only yet reports success. The working `icacls` code exists in `src/proxy/state.ts:63-88` and is used only for the proxy files. `history.jsonl` and `config.json` keep inherited ACLs on the owner's platform.                       |
| O5  | V   | `src/ops/dashboard/html.ts:68-69`                                                       | The runs table inserts `provider`, `routedModel` and `outcome` as raw HTML; `esc()` exists and is used only for window names. Combined with S1 this is a stored XSS chain in the 127.0.0.1 origin.                                                                                                     |
| O6  | V   | `src/integrations/tokemetry/outbox.ts:184`                                              | `purgeExported` has no caller: exported and dead rows grow without bound and slow the dashboard queries.                                                                                                                                                                                               |
| O7  | R   | `routing-log-sink.ts:83`, `subscription/windows.ts:389`, `routing/dynamic-shadow.ts:74` | Three JSONL logs have no retention, and several sinks do synchronous file IO per request.                                                                                                                                                                                                              |
| O8  | V   | `vitest.config.mts:30`, `vitest.gates.config.mts:73`                                    | `singleFork: true` at the top level; the reviewer found no such option in Vitest 4. The suites that bind real ports may be running in parallel despite the comment. Needs a check against the Vitest 4 docs.                                                                                           |
| O9  | R   | `eslint.config.mjs`, `tsconfig.gates.json`                                              | ESLint skips `src/net`, `src/runtime`, `src/council`, `src/proxy`; the strict typecheck skips `src/council` and `src/proxy`. CI never runs `npm run build`.                                                                                                                                            |
| O10 | R   | `src/ops/anomaly/detector.ts`                                                           | The repetition key buckets by token count excluding cache tokens, so ordinary short Claude Code turns can raise a "possible agent loop" alert. Off by default.                                                                                                                                         |

### 4.3 Low

- CONNECT tunnels through the proxy reach any host and port, including private
  ranges (`src/proxy/server.ts:279-286`, R).
- Codex pass-through forwards a gateway token sent as `x-api-key` or Bearer
  (`codex-passthrough.ts:40-53`, R). Only relevant off loopback.
- The SSE splitter rescans its whole buffer per chunk and has no cap
  (`sse.ts:46-58`, R).
- Pre-stream retry sleep ignores client abort; the estimate rate limiter keys on
  client-sent `x-forwarded-for`; a malformed `%` in `/api/runs/<id>` gives a 500.
- An invalid `policy.yaml` silently disables policy; `escalateOn` is accepted
  and never implemented (`routing/policy.ts:79-94`, R).
- Overflow cap is checked before dispatch with no reservation, so concurrent
  requests can overshoot; the session decision is pinned for 7 days.
- `aipp connect` rewrites `~/.claude/settings.json` without temp-plus-rename.
- Aliases remap real model ids to other models silently (`claude-opus-4-5` to
  4-6, `gpt-5` to `gpt-5.4`).
- Error envelopes for 404 and size limits use the Anthropic shape on every
  surface.

### 4.4 Surface parity

| Capability                                  | /v1/messages | /v1/responses          | /v1/chat/completions                      |
| ------------------------------------------- | ------------ | ---------------------- | ----------------------------------------- |
| Multi-hop fallback, pre-stream retry        | yes          | yes                    | yes                                       |
| Per-hop budget admission, provider limits   | yes          | yes                    | yes                                       |
| Response cache                              | yes          | no                     | no                                        |
| Budget downgrade, live overflow             | yes          | no                     | no                                        |
| Subscription-window observation and refusal | yes          | no                     | no                                        |
| Continuation guard                          | yes          | yes                    | no                                        |
| Incremental streaming when translated       | yes          | yes for chat upstreams | Anthropic yes; Gemini and Ollama buffered |
| Usage events                                | yes          | yes                    | yes, often unknown on verbatim streams    |

The three handlers repeat about 70% of their code. The gaps above are the
direct result.

### 4.5 Repository hygiene

- Tracked leftovers: `relayplane-proxy-1.5.46.tgz`, `-1.7.0.tgz`, `-1.9.19.tgz`,
  `README.md.bak`, `AUTO-ROUTING-NOTES.md`, `assets/relayplane-proxy.service`,
  `scripts/extract-knowledge.js`, `scripts/v1.7-harness.sh`.
- `package.json`: `author: RelayPlane`; keywords `relayplane`, `openclaw`;
  `engines.node >=18` while undici 7 and Vitest 4 need Node 20+; scripts
  `test:integration` and `test:e2e` point at directories that no longer exist;
  `prepublishOnly` on a private package.
- README quick start says `npm install -g aiproviderproxy`; the package is
  private and unpublished.
- `.gitignore` lacks `.claude/`, `.taskmaster/`, `.remember/`, `*.bak`.
- `tsconfig.json` excludes two files that no longer exist.
- CI: `aquasecurity/trivy-action@master` is an unpinned mutable ref. That
  action's tags were force-pushed with malicious code on 2026-03-19 (see
  section 8). Pin every action to a commit SHA. CI runs only Ubuntu and Node 20,
  so the Windows ACL and service paths the owner depends on are never tested.
- Task Master reports "Task 73 depends on non-existent task 70" and six more
  dangling dependencies.

## 5. List A: what I would change or improve

Ordered by priority within each group.

### A1. Fix before overflow goes live

1. Tool-call translation: T1, T2, T3, T7, T9, plus a decision on T10 (add a
   Responses to Anthropic codec, or refuse that route with a capability error).
2. Build a **translation conformance suite**: for every pair in the matrix,
   replay recorded real Claude Code and Codex turns (parallel tools, tool result
   plus text, image results, thinking, cache_control) and assert the output
   against each provider's request rules. Generate the coverage matrix in the
   docs from the test results so it cannot go stale.
3. Unsigned thinking after a translated hop (T11): strip or guard it.
4. Token accounting: T4, T5, R8.
5. Proxy cancellation (G1). It costs subscription window on every Esc today.

### A2. Security

6. Host, Origin and Content-Type checks on the listener (S1). This is the
   highest-value small change in the review.
7. Escape every dashboard field (O5); add a Content-Security-Policy header to
   the dashboard page.
8. Use the `icacls` path for all state files on Windows; include `-wal`, `-shm`
   and the JSONL logs (O4).
9. Pin CI actions to SHAs; add `npm audit --omit=dev`, a build step, and a
   Windows job.
10. Proxy: renew the leaf certificate (G5), add IP name constraints (G9), refuse
    private CONNECT targets.
11. Tool policy (R5): stop choosing the policy from client-sent headers, match
    real tool names, honour `defaultPolicy`. Until then mark it experimental.

### A3. Structure

12. Split `Gateway` into: `HttpFront` (listen, auth, routing table, response
    writer), `RouteBuilder` (plan, session, overflow, downgrade, queue),
    **one** `AttemptLoop` driven by a per-surface codec (build body, render
    error, render success), `Telemetry`, `ManagementApi`. The cache, overflow,
    downgrade and window tracking then apply to all three surfaces for free.
13. Replace "Chat Completions as the translation hub" with a small canonical
    request and response model that is a superset (documents, thinking with
    provenance, cache hints, structured output). The hub loses these today.
    Every translator declares what it drops, and the gateway reports drops in
    `x-aipp-transform` instead of dropping silently (R7).
14. One shared provider base: one SSE parser, one header helper, one status
    classifier (R6). Let config define a new OpenAI-compatible provider without
    a code change.
15. Split `cli.ts` (2,219 lines) into one file per command group with one
    argument parser.
16. One SQLite migration mechanism (`user_version`) instead of ad-hoc
    `CREATE IF NOT EXISTS` plus `ALTER` in every store.
17. Delete dead code or wire it: `TokenPool`, `BudgetManager.reset`,
    `purgeExported`, `markFirstToken`, policy `escalateOn`, the unused
    `updateConfig` methods.

### A4. Resilience

18. Enforce per-provider connect, first-byte and stream-idle timeouts from
    config (G3). Never retry a timeout once the request body was sent.
19. Cooldown keyed by provider, account and model, with a half-open single
    probe; honour `Retry-After` and `anthropic-ratelimit-*` / `x-ratelimit-*`;
    treat 429 (own quota: wait) and 529 (overload: fail over) differently (R1,
    G8).
20. Graceful shutdown: stop accepting, wait a bounded time for in-flight
    requests, then drain sinks and close stores (G4).
21. Mid-stream failure: emit a protocol error event and reset the connection
    (G7). Record success and cooldown at stream end, not at headers (G6).
22. Outbox: retry by age, redrive command, purge exported rows, a claim lease
    for multi-process use (O1, O6).
23. Budget: fallback rate for unpriced models (O2); include cache-write price
    in the reservation; reserve against the overflow cap.
24. Config: unparseable config is fatal (O3); atomic writes for other tools'
    settings files; hot reload with last-good rollback.
25. One retention and rotation policy for every JSONL log, with buffered
    asynchronous writes (O7).

### A5. Model knowledge and routing

26. A real model catalogue: capabilities, context window, output limit and
    price per model, from a refreshable snapshot (LiteLLM's price JSON,
    models.dev or OpenRouter's models API are the usual sources) with local
    overrides and a checksum. Unknown capability counts as unsupported when the
    request needs it (R3). This replaces the hardcoded alias, family, downgrade
    and quality maps, which go stale silently.
27. Aliases that change the model must say so in a response header.
28. Classifier: count the whole request, not only text parts; stop relying on
    English keywords (R4). Keep the decision at session start, as now.
29. Readiness endpoint separate from liveness (`/readyz`: stores open, price
    snapshot age, proxy certificate validity), and a local metrics endpoint.

### A6. Housekeeping

30. Everything in section 4.5.
31. Fix `engines.node` to the real minimum and test that version in CI.
32. Clean the dangling Task Master dependencies.

## 6. List B: new features

Marked **[core]** when it serves the current use (one owner, subscriptions
first, overflow under window pressure) and **[later]** when it pays off only
with more API-billed traffic or more users.

### B1. Subscription protection

1. **[core] Window forecast and pacing.** Predict when the 5-hour and 7-day
   windows run out at the current burn rate, and show it in `aipp quota status`,
   the dashboard and a desktop notification at thresholds.
2. **[core] Claude Code status line integration.** `aipp statusline` prints
   window use, time to reset, the routed model and today's overflow spend for
   Claude Code's status line setting.
3. **[core] aipp as an MCP server for the agent itself.** Besides the council:
   `quota_status`, `route_explain`, `budget_status`, so an agent can check
   headroom before starting a long job.
4. **[core] Cache-health monitor.** Track cache-read share per session and alert
   when it drops (a changed tool list or system prompt invalidates the cache and
   burns window fast). Half of the measured session value is cache reads.
5. **[core] Same-model overflow targets.** First-class Bedrock (Converse,
   SigV4) and Vertex adapters, so an overflowing session can stay on a Claude
   model billed through another platform. This removes the translation risk
   and the quality question for overflow. Azure OpenAI for the Codex side.
6. **[core] Session classes.** Recognise Claude Code's request shapes
   (background and title calls, subagent sessions, long-context turns) and allow
   a route per class at session start. claude-code-router does this by scenario.

### B2. Routing quality

7. **[core] Request-level override headers**: pin a model, bypass the cache,
   disable fallback, force shadow, for one request or one session.
8. **[core] Named routing presets** switchable at runtime (`aipp preset use
frugal`), the way OpenRouter exposes presets.
9. **[later] Outcome feedback.** Record cheap outcome signals (tool-call JSON
   valid, retry by the user, session abandoned, tests passed when reported) and
   use them in `aipp savings` and replay evaluation. This is deferred Task 44;
   the replay and judge tooling already exists.
10. **[later] Verified cascade for non-interactive work**: cheap model first,
    escalate on a failed schema or verifier. Only for batch-style callers, never
    inside a Claude Code session.
11. **[later] Batch and flex tiers** for replay evaluation, council evaluation
    and other offline jobs, to roughly halve their API cost.
12. **[later] Priority queue with an interactive reserve**: background traffic
    waits when a rate limit is near. Deferred Task 42.
13. **[later] Local endpoints as free overflow**: health probes and priority for
    Ollama, vLLM or LM Studio.

### B3. Safety and privacy

14. **[core] Outbound secret scan on non-primary routes.** Before a request
    leaves for an overflow provider, scan for key-shaped strings (regex plus
    entropy). Log-only first, then block or redact per provider. It pairs with
    the existing data-region policy.
15. **[core] OS credential store** (Windows Credential Manager, macOS Keychain,
    libsecret) as a credential type next to `dotenv`.
16. **[core] Per-tool local keys**: a local key per client (Claude Code, Codex,
    scripts, each project) with its own budget, model allowlist and label in
    usage. It also gives loopback callers an identity, which closes S1 fully.
17. **[later] Per-device revocable tokens and TLS** for LAN use (PRD rows 11.6,
    11.7), needed before the Jetson or any second machine uses one gateway.
18. **[later] MCP gateway**: front the owner's MCP servers, allowlist tools per
    client, pin a hash of each tool description and alert when one changes.

### B4. Observability and operations

19. **[core] Dashboard v2**: session timeline, per-request route explanation,
    window forecast, live tail, dead-letter redrive button, cache-health view.
20. **[core] `aipp doctor` additions**: proxy certificate expiry, price snapshot
    age, unpriced models seen, outbox dead letters, state-file ACLs, Node
    version, config parse status.
21. **[core] Scheduled live conformance probe**: `scripts/provider-proof.mjs`
    run weekly with cheap prompts against each configured provider, to catch API
    drift (new effort values, new item types) before a session does.
22. **[later] OTLP export** behind a flag, mapped in one adapter and pinned to
    one convention version. The GenAI conventions are still at Development
    status, so the D-020 trigger for Task 43 has not fired; keep it deferred.
23. **[later] Single-file distribution** (Node single executable or a signed
    installer) with `aipp update --check` run only on request.
24. **[later] Release hygiene** once anything is published: npm provenance, an
    SBOM per release, exact dependency pins.

### B5. Protocol coverage

25. **[core] Structured output translation** (`response_format` and
    `text.format` to tool-based or native JSON schema per provider).
26. **[core] Documents and URL images** across translated pairs.
27. **[later] `previous_response_id`** served from a local store for Responses
    clients on stateless upstreams (PRD row 2.5).
28. **[later] Inbound Gemini surface**, only if a Gemini-native client appears.

### Not recommended

- **Semantic caching.** Wrong answers on near-miss prompts, and agentic coding
  traffic rarely repeats. Keep exact-match, off by default (D-014 stands).
- **Per-turn learned routing inside a session.** It breaks the prompt cache at
  each switch; the December feature plan already rejected it on evidence.
- **Auto-escalation to the council.** Shelved on 2026-12-17 on usage data; no
  new data changes that.

## 7. Competitors and what to take from each

Product details here come from the research pass and are mostly unverified;
check the project's own page before acting on a row.

| Project                               | What it is                                                                 | Worth copying                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| LiteLLM proxy                         | Python gateway, widest provider coverage, virtual keys, budgets, cooldowns | The refreshable price and capability JSON; virtual keys; cache-aware routing                                   |
| Bifrost                               | Go gateway focused on low overhead                                         | Published hot-path overhead budget; providers over limit are skipped (already adopted)                         |
| Portkey                               | Config-driven routing, guardrails                                          | Declarative routing config; guardrail hooks                                                                    |
| OpenRouter                            | Hosted router                                                              | Provider data-policy filters (zero retention, no training), presets, `models` fallback array                   |
| Cloudflare / Vercel AI Gateway        | Hosted gateways                                                            | Request-level override headers; per-route cache TTL                                                            |
| Kong / Envoy AI Gateway, agentgateway | Infrastructure gateways                                                    | Token-based rate limits; MCP federation with per-tool policy                                                   |
| claude-code-router                    | Claude Code specific router                                                | Scenario routes (background, thinking, long context); transformer plugins per provider                         |
| RouteLLM, Not Diamond, Arch-Router    | Routing models                                                             | Threshold calibration to a target share; user-written route descriptions. All need replay data, which aipp has |
| TensorZero                            | Gateway with feedback and experiments                                      | Structured feedback storage; experiments on routing variants                                                   |
| ccusage and similar                   | Claude usage readers                                                       | Window views and forecast                                                                                      |
| Langfuse, Phoenix, OpenLLMetry        | Observability                                                              | An OTLP sink makes all of them usable                                                                          |

Where aipp is already ahead of this list: untouched subscription pass-through
with window tracking and pressure-based overflow, the Remote Control compatible
proxy mode, byte-preserving native relay with declared transforms, the
continuation guard for signed thinking, a reservation ledger, and a no-egress
guarantee proven by test.

Where it is behind: provider breadth (no native Bedrock, Vertex, Azure), model
catalogue, per-key identity, rate-limit-aware scheduling, translation
completeness, and operational polish (hot reload, metrics, readiness).

## 8. Points verified from primary or strong sources

- **Subscription tokens.** Anthropic's Claude Code legal page says OAuth tokens
  from Free, Pro and Max plans are for Claude Code and Anthropic's own apps, and
  bars third parties from routing requests through those credentials. aipp
  forwards Claude Code's own requests to Anthropic unchanged and never sends the
  subscription token elsewhere (D-012), which is the defensible reading. It is
  still an interception proxy in front of a subscription login. Re-read that
  page before any feature that modifies subscription requests, and keep the
  rule that overflow uses aipp's own API keys only.
- **OpenTelemetry GenAI conventions** are still marked Development, and moved to
  a separate repository in mid-2026. Names can still change.
- **trivy-action** tags were force-pushed with malicious code on 2026-03-19;
  commits pinned by SHA were not affected.
- **Chrome Local Network Access** has prompted for public-to-loopback requests
  since Chrome 142. It reduces S1 on Chrome only.

## 9. Suggested order

Adjusted for the owner's decisions in section 10.

1. **Week 1, small and urgent:** S1 (Host, Origin and Content-Type checks),
   O5, G1, O3, O4, CI pins, hygiene (4.5).
2. **Before overflow live mode (decision due about 2026-12-26):** A1 items 1-5
   with the conformance suite, O2, the overflow cap reservation, G3.
3. **Next:** Bedrock and Vertex Claude adapters as the preferred overflow target
   (B1.5), then the `Gateway` split with one attempt loop (A3 item 12) and
   resilience items 19-22.
4. **Then:** model catalogue (A5 item 26), the canonical translation model
   (A3 item 13), followed by features B1.1-B1.4, B3.14, B4.19-21.
5. **Later:** per-tool local keys (B3.16), the rest of list B. Team and
   publishing features (B3.17, B4.23, B4.24) stay deferred.

## 10. Owner decisions (2026-12-22)

Each was put to the owner as a single question with options; the choice is
recorded here.

1. **Product scope: single owner.** One owner, possibly on several of their own
   machines. Team gateway and public product were declined; their features stay
   deferred.
2. **Overflow target: both, Claude first.** Claude on Bedrock or Vertex is the
   preferred overflow target (no translation, same model behaviour). Cheaper
   non-Claude models remain a fallback under the $60 cap once the translation
   defects are fixed. This extends the 2026-12-11 "cheapest adequate" decision
   with a preference order; the routing design needs a matching update.
3. **Loopback protection: header checks now, keys later.** Host, Origin and
   Content-Type checks first, with no client change. Per-tool local keys follow
   later for separate budgets and usage labels.
4. **Translation: fix now, canonical model later.** Fix the listed defects in
   the chat-hub design and add the conformance suite. Replace the hub with
   aipp's own canonical model when the `Gateway` class is split. No translation
   library is adopted; Task 45 stays deferred.

## 11. Sources

- Anthropic, Claude Code legal and compliance: https://code.claude.com/docs/en/legal-and-compliance
- The Register, 2026-02-20: https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access
- OpenTelemetry GenAI spans: https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-spans/
- OpenTelemetry GenAI conventions repository: https://github.com/open-telemetry/semantic-conventions-genai
- Trivy advisory GHSA-69fq-xp46-6x23: https://github.com/aquasecurity/trivy/security/advisories/GHSA-69fq-xp46-6x23
- Aqua Security on the incident: https://www.aquasec.com/blog/trivy-supply-chain-attack-what-you-need-to-know
- Chrome Local Network Access: https://developer.chrome.com/blog/local-network-access
- LiteLLM cache-aware auto router: https://docs.litellm.ai/docs/auto_router/prompt_caching
- claude-code-router: https://github.com/musistudio/claude-code-router
- JFrog on mid-session routing and caches: https://jfrog.com/blog/why-model-routing-backfires
- OWASP MCP Security Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html
