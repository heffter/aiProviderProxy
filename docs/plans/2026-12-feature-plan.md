# Feature plan, December 2026

Which features to build next, after comparing aipp with weave-os/router
(Task 65) and looking at how aipp's owner actually uses AI tools. Evidence
comes from Tokemetry for 2026-11-11 to 2026-12-11.

## The evidence

- **All traffic is Claude Code on a Max subscription.** 3,337 Opus 5.5
  requests in 30 days, worth $277 at API list prices (98% of tokens on
  Opus 5.5; half the value is cache reads). None of it goes through aipp:
  Claude Code talks to Anthropic directly and the aipp service is not
  registered (Task 19).
- **The subscription runs close to its limits.** The 7-day window peaked at
  98% (2026-12-09) and sat at 90% or more in 1,116 of 8,217 snapshots; the
  5-hour window peaked at 96%. Running out, not price, is the real risk.
- **Per-token savings are worth nothing today.** Subscription traffic costs
  nothing per token, and switching models mid-session throws away a cache that
  is half of the session's value (see [savings.md](../savings.md)).

So the features worth building are the ones that put aipp in the path, and
then protect the subscription.

## Tier 1: build now

### 1. `aipp connect` and a run-at-logon service

Put aipp in front of the tools, reversibly.

- `aipp connect claude|codex [--project]` writes the base URL (Claude Code:
  `env.ANTHROPIC_BASE_URL` in `~/.claude/settings.json`; Codex: a provider in
  `~/.codex/config.toml`), keeping a backup. `aipp disconnect` restores it.
  `aipp connect --status` shows what each tool points at.
- `aipp service install|uninstall` registers the gateway to start at logon.
  On this machine Scheduled Task registration needs elevation, so on Windows
  it uses the Startup folder, as Tokemetry's supervisor does; a health probe
  restarts it.
- Safety: `connect` refuses unless the gateway answers its health check, so
  a tool is never pointed at a dead port. Subscription OAuth passes through
  unchanged (D-012), so plan billing stays where it is.

Value: everything else on this list is worth nothing until traffic flows.
Cost: about 2-3 days. Closes Task 19's service item.

### 2. Subscription-window awareness

Read the `anthropic-ratelimit-unified-*` headers (5-hour and 7-day
utilization, status, reset time) that subscription responses carry.

- **Show it**: `aipp quota status` and the dashboard show both windows and
  when they reset; export them to Tokemetry as limit snapshots, so the
  collector's polling is no longer the only source.
- **Warn**: an alert at configurable thresholds (default 80% and 95%) before
  a window runs out.
- **Overflow (opt-in, off by default)**: when a window is exhausted (status
  `rejected`, or a 429 carrying the unified headers), route new sessions to a
  configured overflow target: an Anthropic API key, or another provider such
  as GLM-5.2. A pinned session is never moved mid-conversation (Task 59);
  only its next session goes to the overflow target. Overflow spend is
  budgeted like any API spend.

Value: avoids being blocked at 100% of the weekly window, which the data
says is close. Cost: about 3-5 days. Needs a decision on the overflow target
before the third part is built.

## Tier 2: build when API-billed routing is in use

### 3. Force-model and rollout headers

`x-aipp-force-model: <model>` pins one request or session to a model,
overriding routing (not a hard policy); `x-aipp-rollout-id: <id>` is
recorded on the history entry and the Tokemetry event. Weave uses exactly
this pair to run paired experiments. Cost: about 1 day.

### 4. Quality measurement for routing

A small runner that plays a fixed task set twice, once pinned to the
requested model and once through the router (both via item 3), and reports
cost per solved task, so `aipp savings` can be adjusted the way Weave's
token-efficiency kit does. Only worth it once complexity or cascade routing
serves API-billed traffic. Cost: 1-2 weeks.

## Not planned, and why

| Weave feature                           | Why not now                                                                                                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Learned HMM per-turn router             | Saves API spend only, breaks prompt caching, cost 5-13 points of solve rate in Weave's own runs; the self-hosted version sends every turn to Google's embedding API (Task 65 analysis) |
| `POST /v1/route` preview endpoint       | `aipp policy explain` already answers it for a single user                                                                                                                             |
| OpenTelemetry tracing                   | The routing log and Tokemetry already record every attempt; it would add a dependency for no new question answered                                                                     |
| Inbound Gemini API (`/v1beta/models`)   | No Gemini-native client is in use                                                                                                                                                      |
| Session-cost endpoint, analytics export | Tokemetry is the system of record for usage and cost                                                                                                                                   |
