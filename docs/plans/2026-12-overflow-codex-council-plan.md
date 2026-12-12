# Plan: overflow instead of a bigger Claude plan, Codex through aipp, and a council

Status: draft for discussion, 2026-12-11. Nothing here is built yet.

Labels used below: **[M]** means measured on this machine, **[S]** means
from a cited source, and **[J]** means my judgment.

## 1. The question

The goal is to avoid paying $100 more for the next Claude plan up (assumed
here to be per month). Instead, aipp would move work to other models once the
Claude weekly window runs out, and keep working until the window resets.

## 2. What the past week used [M]

The figures come from the local client logs (`~/.claude/projects/**/*.jsonl`
and `~/.codex/sessions/**/*.jsonl`), Dec 4-11, 2026.

|              | Claude Code                                | Codex CLI                             |
| ------------ | ------------------------------------------ | ------------------------------------- |
| Requests     | 3,923                                      | 2,492                                 |
| Main model   | Opus 5.5 (96% of tokens)                   | gpt-6.2-sol (99%)                     |
| Cache reads  | 615 M                                      | 594 M                                 |
| Cache writes | 13.3 M                                     | 0 (reported as uncached input: 6.3 M) |
| Output       | 2.37 M                                     | 0.99 M                                |
| Active days  | Dec 5, 9, 10, 11 (heavy on the last three) | Dec 5, 6, 9, 10, 11                   |

Window state at 22:00 UTC, Dec 11:

| Window                   | Used | Resets                                | Burn                                                          |
| ------------------------ | ---- | ------------------------------------- | ------------------------------------------------------------- |
| Claude 7d                | 74%  | in 4 d 18 h (about Dec 16, 16:30 UTC) | about 33% per heavy day, so a full week is about 3 heavy days |
| Claude 5h                | 18%  | in 3 h 34 m                           |                                                               |
| Codex weekly (team plan) | 73%  | Dec 17, 11:36 UTC (reset Dec 10)      | about 50% per day, so it runs out around Dec 12               |
| Codex 5h                 | 69%  | Dec 12, 01:50 UTC                     |                                                               |

**Finding 1.** Codex is not spare capacity. Its weekly window is closer to
running out than Claude's, so it cannot absorb Claude's overflow.

## 3. What the same work costs elsewhere [M]

These are list API prices from the Tokemetry snapshot. Each model is assumed
to do the same work with the same tokens and the same cache-hit rate. That is
optimistic for every non-Claude model ([J]: cache formats and hit rates
differ, and the first request after a provider switch rewrites the whole
cache).

| Model                   | in / cache-read / out, $ per M tokens | Last week's Claude work | Per heavy day |
| ----------------------- | ------------------------------------- | ----------------------- | ------------- |
| Claude Opus 5.5 (API)   | 4.00 / 0.20 / 20                      | $237                    | about $75     |
| Claude Sonnet 5.5 (API) | 2.00 / 0.10 / 10                      | $118                    | about $37     |
| gpt-6.2-sol (API)       | 2.00 / 0.10 / 10                      | $112                    | about $36     |
| Gemini 3.1 Pro preview  | 2.00 / 0.20 / 12                      | $185                    | about $60     |
| gemini-3.8-flash        | 0.75 / 0.075 / 3.75                   | $67                     | about $21     |
| gpt-5.4-mini            | 0.75 / 0.075 / 4.50                   | $67                     | about $21     |
| GLM-5.3                 | 1.40 / 0.26 / 4.40                    | $189                    | about $60     |
| Claude Haiku 5.5 (API)  | 0.10 / 0.01 / 0.50                    | $9                      | about $3      |

Cache reads make up most of the bill: 605 M cache-read tokens are $121 of
the $237 at Opus prices. A model with poor caching costs more than this
table shows.

### Break-even against the $100 plan upgrade

The window covers about 3 heavy days a week. The logs show 3 to 5 heavy days
a week, so the gap is **1.5 to 4 heavy days a week, or about 6 to 17 days a
month**.

| Overflow policy                                 | Monthly cost of the gap |
| ----------------------------------------------- | ----------------------- |
| All Opus 5.5 via API                            | $490 - $1,300           |
| All Sonnet 5.5 or gpt-6.2-sol                   | $240 - $640             |
| All flash-tier (gemini-3.8-flash, gpt-5.4-mini) | $140 - $360             |
| Dynamic: 20% Sonnet-tier, 80% Haiku 5.5         | $65 - $170              |
| All Haiku 5.5                                   | $20 - $50               |

**Finding 2.** Overflow at the same quality costs **5 to 13 times** the $100
upgrade. Overflow is only cheaper if most of it goes to a fast-tier model,
which is the dynamic routing built in Task 68. The break-even sits right
where that policy lands, so it is a measurement question, not a design
question. **[J]**

**Finding 3, the cheapest lever, unverified.** Before paying any API price,
move easy turns to Sonnet or Haiku _on the subscription itself_. That stretches
the window and does not move traffic off it. Whether Anthropic weights the
window by model cost is not documented. aipp can measure it, because it
already records utilization deltas per request (Task 67.1).

### Top 10 coding models (leaderboards, 2026-12-12)

**Which board to trust.** Only one current, independent board covers the
Claude 5.5 and GPT-6.x generation:
**Terminal-Bench 4.1** ([tbench.ai/leaderboard](https://www.tbench.ai/leaderboard),
read 2026-12-12, newest row about 2026-12-11). It scores a model running
inside an agent such as Claude Code, Codex or Antigravity, which is close to
how you work. The other boards are stale or not comparable:

- **SWE-bench Pro v1** (Scale): last updated July 2026, top score 61.5, with no
  5.5 or 6.x models.
- **SWE-bench Pro V2** (Scale): nearly saturated at 95-99%, and read through
  an aggregator, not Scale directly.
- **Vendor-reported SWE-bench Pro**, such as Opus 5.5 at 89.9: not comparable
  with either Scale board.
- **SWE-rebench**: last updated 2026-07-01.

On Terminal-Bench 4.1 most entries carry about ±3 points of uncertainty, so
ranks 2 to 10 are within noise of each other.

The costs are last week's Claude Code workload repriced, as above **[M]**.

| #   | Model                                     | Agent used on the board | Terminal-Bench 4.1 | SWE-bench Pro V2 (Scale, Sept read) | $ per M (in / cache-read / out) | Last week | Gap per month |
| --- | ----------------------------------------- | ----------------------- | ------------------ | ----------------------------------- | ------------------------------- | --------- | ------------- |
| 1   | GPT-6.3 Astra (OpenAI)                    | Codex                   | 68.2               | -                                   | not yet in the price snapshot   | -         | -             |
| 2   | Claude Opus 5.5                           | Claude Code             | 65.8               | (89.9 vendor)                       | 4.00 / 0.20 / 20.00             | $237      | $481 - 1,257  |
| 2   | Claude Fable 5.2                          | Claude Code             | 65.8               | (93 vendor)                         | 8.00 / 0.20 / 40.00             | $350      | $712 - 1,861  |
| 4   | Gemini 4 Carbon (Google)                  | Antigravity CLI         | 64.5               | -                                   | 4.00 / 0.20 / 20.00             | $237      | $481 - 1,257  |
| 5   | Claude Sonnet 5.5                         | Claude Code             | 63.9               | 95.8                                | 2.00 / 0.10 / 10.00             | $118      | $240 - 629    |
| 6   | GPT-6.2 Astra (OpenAI)                    | Codex                   | 62.1               | -                                   | 8.00 / 0.40 / 40.00             | $447      | $908 - 2,374  |
| 7   | GPT-6.2 Sol (OpenAI, your Codex model)    | Codex                   | 61.5               | -                                   | 2.00 / 0.10 / 10.00             | $112      | $227 - 593    |
| 8   | Gemini 4 Neon (Google)                    | Antigravity CLI         | 61.2               | -                                   | 3.00 / 0.15 / 15.00             | $177      | $361 - 943    |
| 9   | GPT-6.1 Sol (OpenAI)                      | Codex                   | 60.9               | 96.1                                | 2.00 / 0.10 / 10.00             | $112      | $227 - 593    |
| 10  | **Kimi K3.1 Pro (Moonshot, open-weight)** | Claude Code             | 59.7 ±4.2          | (K3: 97.7)                          | 2.00 / 0.20 / 10.00             | $173      | $352 - 920    |

The board's actual #1 is GitHub Copilot Fusion at 71.2. It is left out of
the table because it is an agent system, not a single model.

Close behind, but not on Terminal-Bench:

- **GLM-5.2 / 5.3:** SWE-rebench 62.9 (July), V2 95.6.
- **MiniMax M3.1 Flash:** V2 96.6.
- **Muse Spark 1.1 (Meta):** top of the stale SWE-bench Pro v1 board, at 61.5.

Not on any board: DeepSeek V4, Qwen 3.x, Haiku 5.5 and Ergo.

**Finding 8.**

- **Quality and price track together.** Every model in the top 10 costs at
  least $227 a month for the gap, so at that quality the upgrade is cheaper.
  **[J]**
- **Same-quality options.** The ones that would not drop quality are Sonnet
  5.5 and GPT-6.x Sol, at about $230-630 a month. The cheapest of them is
  GPT-6.2 Sol, which you already use in Codex.
- **Kimi K3.1 Pro** ran inside Claude Code itself on the board and came
  within noise of Sonnet 5.5. It is the strongest open-weight overflow model,
  and the board shows it works through the Anthropic-compatible path.

### The other planned providers: Chinese models, Ergo, xAI, Mistral

These providers are already planned or have adapters in aipp: Ergo (D-019,
Tasks 39 and 53), the Z.ai adapter, and the OpenAI-compatible adapters for
DeepSeek, xAI, Mistral, OpenRouter, Together, Fireworks and Groq. The prices
and scores below come from a research pass on 2026-12-11, mostly from
third-party aggregators. **Verify each one on the vendor's own page before
relying on it.** The costs are last week's Claude Code workload repriced
**[M]**, with the same assumptions as the table above.

| Model                                           | in / cache-read / out, $ per M       | Anthropic-compatible endpoint                                                                                     | Last week  | Gap per month (6-17 days) | SWE-bench Pro                | Data                                         |
| ----------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------- | ---------------------------- | -------------------------------------------- |
| DeepSeek V4.1-Flash                             | 0.30 / 0.006 / 1.20                  | yes, `api.deepseek.com/anthropic`                                                                                 | $11        | $21 - 56                  | n/a                          | stored in China, used for training (opt-out) |
| DeepSeek V4-Pro, off-peak                       | 0.66 / 0.022 / 1.98                  | yes                                                                                                               | $27        | $55 - 143                 | 55.4                         | stored in China                              |
| DeepSeek V4-Pro, peak                           | 1.32 / 0.044 / 3.96                  | yes                                                                                                               | $54        | $110 - 287                | 55.4                         | stored in China                              |
| Amazon Ergo 1.0 (Bedrock, global)               | 1.00 / 0.03 / 3.00, cache write 1.25 | no (aipp translates; Task 53)                                                                                     | $42        | $86 - 224                 | n/a (DeepSWE 74.2, disputed) | AWS terms; US profile +10%                   |
| xAI grok-build-0.1                              | 1.00 / 0.20 / 2.00                   | no                                                                                                                | $141       | $286 - 749                | n/a                          | not found                                    |
| Kimi K3.1 Pro                                   | 2.00 / 0.20 / 10.00                  | yes, `api.moonshot.ai/anthropic`                                                                                  | $173       | $352 - 920                | n/a                          | not found                                    |
| Kimi K3                                         | 3.00 / 0.30 / 15.00                  | yes                                                                                                               | $260       | $528 - 1,380              | n/a                          | not found                                    |
| MiniMax M3 (cache price unknown, so worst case) | 0.30 / ? / 1.20                      | yes, `api.minimax.io/anthropic`                                                                                   | up to $191 | up to $389 - 1,016        | 59 (self-reported)           | not found                                    |
| Z.ai GLM-5.3-flash                              | 0.15 / 0.03 / 0.50                   | yes, via the GLM Coding Plan (base URL to verify); aipp's Z.ai adapter uses `api.z.ai/api/paas/v4` and translates | $22        | $44 - 115                 | n/a                          | not found                                    |
| Z.ai GLM-5.3                                    | 1.40 / 0.26 / 4.40                   | same                                                                                                              | $189       | $384 - 1,003              | 62.1 (GLM-5.2)               | not found                                    |
| Z.ai GLM-5-code                                 | 1.20 / 0.30 / 5.00                   | same                                                                                                              | $212       | $431 - 1,128              | n/a                          | not found                                    |
| Qwen 3.7/3.8, Mistral Devstral 2                | API list price not confirmed         | Qwen yes (via the coding plan), Mistral no                                                                        | -          | -                         | Qwen3.7 Max 60.6             | not found                                    |
| _Reference: Claude Opus 5.5_                    | 4.00 / 0.20 / 20.00                  | native                                                                                                            | $237       | $490 - 1,300              | **89.9**                     | -                                            |

**Flat-rate coding plans** are the other route. They are monthly
subscriptions that are officially usable from Claude Code through an
Anthropic-compatible endpoint. Last week was about 3,900 Claude Code requests.

| Plan                         | $ per month                  | Quota                                                       | Fits the gap?                  |
| ---------------------------- | ---------------------------- | ----------------------------------------------------------- | ------------------------------ |
| Alibaba Qwen Coding Plan Pro | 50                           | 6,000 requests per 5h, 45,000 per week                      | yes, about 10 times the volume |
| Z.ai GLM Coding Plan         | Lite 18, Pro 80, Max 168     | per 5h                                                      | Pro probably, quota to verify  |
| MiniMax M Plan               | Go 22, Explore 55, Build 132 | per 5h                                                      | to verify                      |
| Kimi membership (Kimi Code)  | about 19                     | 5h rolling plus a monthly total; third-party tools share it | to verify                      |

**Finding 5.** On price alone, two kinds of option beat the $100 upgrade
**[J]**:

- DeepSeek through its Anthropic-compatible endpoint. Flash is $20-60 a
  month; V4-Pro off-peak is $55-145.
- A $18-80 flat-rate coding plan (Qwen, GLM, MiniMax or Kimi).
- GLM-5.3-flash through the API, at $44-115 a month.

Ergo lands at about the upgrade price. Kimi K3, MiniMax without known cache
prices, and Grok cost more than the upgrade.

**Finding 6. Quality and data are the real constraints, not price.**

- **Quality (corrected 2026-12-12).** The SWE-bench Pro scores in the table
  above (55-62 against 89.9 for Opus 5.5) mix benchmark versions and vendor
  numbers, so they cannot be compared. On the one current independent board,
  Terminal-Bench 4.1, Kimi K3.1 Pro scores 59.7 against Opus 5.5's 65.8, a
  gap of about 6 points with about ±4 uncertainty. DeepSeek, GLM, Qwen and
  MiniMax have no comparable current score. Until a replay test on your own
  sessions exists, treat the cheap models as fit for refactors, tests and
  docs. **[J]**
- **DeepSeek** stores data in China and lists model training as a purpose
  (with opt-out). That rules it out for proprietary or client code unless you
  accept it. **[S]**
- **Unknowns.** No policy text was found for Moonshot, Z.ai, MiniMax or
  Alibaba. No plan's terms say whether it may be used behind a gateway such
  as aipp. One report (unverified) says Claude Code fingerprints a custom
  `ANTHROPIC_BASE_URL` pointing at Chinese vendors.
- **Ergo** is the only option here that runs in the US under enterprise
  terms. Its live run (Task 39) is still open.

**Finding 7. A native endpoint beats translation.** DeepSeek, Kimi, MiniMax,
GLM and Qwen take Anthropic Messages directly. aipp's native relay can pass
Claude Code turns through without translation, which avoids the known
tool-use breakage of the translation path. Ergo and xAI need translation.
**[J]**

**Keys present on this machine:** only `OPENAI_API_KEY`. No Bedrock,
DeepSeek, Moonshot, Z.ai, MiniMax, DashScope or xAI key is configured.

### Proposed sequence (cost)

1. **Run shadow mode for a week** (it is already on). It records which turns
   would move, and their difficulty class, which gives the real dynamic split.
2. **Add an in-family move on the subscription.** Moderate turns go to Sonnet
   5.5 and simple turns to Haiku 5.5, through a new `subscription-downshift`
   mode. Measure the window burn per turn before and after.
3. **Add overflow only for the gap,** to one native-Anthropic provider and
   one US option, both quality-rated in the Task 68 tier table:
   - the native-Anthropic provider, picked by your data rules: DeepSeek V4
     (cheapest, data in China), or a flat-rate plan (Qwen $50, GLM $18-80);
   - Ergo as the US option.
     The existing budget subsystem caps the spend (for example $60 a month) and
     refuses rather than overspends. Before going live, run a replay test on
     30-50 real Claude Code turns per candidate and check tool-call success.
4. **Decide with data.** If steps 2 and 3 cost more than $100 a month or hurt
   quality, buy the upgrade. aipp then still provides the accounting.

## 4. Codex through aipp

### How it works today [S]

- Codex in ChatGPT-login mode calls
  `https://chatgpt.com/backend-api/codex/responses`.
- It sends `Authorization: Bearer <access_token>`, `chatgpt-account-id` and
  `originator: codex_cli_rs`.
- The backend rejects unknown `originator` values with 403.
- Every reply carries `x-codex-primary-*` (the 5h window) and
  `x-codex-secondary-*` (the weekly window), each with `used-percent`,
  `window-minutes` and `reset-at`, plus credits headers.
- `GET /backend-api/wham/usage` returns the plan windows.
- The refresh token in `auth.json` is single-use and rotates, so only Codex
  itself may refresh it.
- Codex config has `chatgpt_base_url`, which is also used for backend requests,
  and `model_providers.<id>.requires_openai_auth`. Both are user-level config
  only.

Sources:

- learn.chatgpt.com, Codex config reference;
- the openai/codex config source;
- pi-mono #1828;
- grida #961;
- LiteLLM's ChatGPT provider docs.

### Options

| Option                                        | What aipp does                                                                                                                                                                                           | Risk                                                                                                                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. Transparent pass-through** (recommended) | Forwards Codex's own requests to chatgpt.com unchanged: the same bearer token and headers, no refresh, no writes to `auth.json`. aipp records usage and the `x-codex-*` windows next to the Claude ones. | Low **[J]**: the official client with its own credential, sent to the first-party host. No document found that forbids it.                                                           |
| B. Reuse the ChatGPT token for other clients  | For example, translates Claude Code turns to the ChatGPT backend (the CLIProxyAPI and LiteLLM `chatgpt/` pattern).                                                                                       | High **[J]**: OpenAI checks client identity, and Anthropic enforced against the same pattern in 2026. It also drains the Codex window, which is already the tighter one (Finding 1). |
| C. Leave it out                               | Codex keeps going direct, and its usage is read from the local logs only.                                                                                                                                | None, but there is no live window tracking or overflow.                                                                                                                              |

### Plan for A

1. Run a spike with a throwaway `CODEX_HOME`: set `chatgpt_base_url` to aipp,
   confirm which paths Codex sends there, and that streaming (SSE and
   WebSocket) still works.
2. Add an aipp route `/backend-api/codex/*` that streams through natively,
   with an egress allowlist of `chatgpt.com` only.
3. Parse the `x-codex-*` headers into the existing `SubscriptionWindowTracker`,
   so both providers appear in one `aipp quota status` view with alerts.
4. Change `aipp connect codex` to set `chatgpt_base_url` instead of refusing.
   `disconnect` restores the setting.
5. Docs, and a ToS note to re-check before option B is ever discussed.

## 5. The council (your llm-council repo)

### What the repo is

It is derived from karpathy/llm-council and has three stages:

1. All council models answer in parallel.
2. Each model ranks the anonymized answers. Every model also sees its own
   answer, and the ranking is parsed with a regex.
3. A chairman model synthesizes one answer.

Your additions are the multi-provider layer, presets, the MCP server, auth,
rate limits and webhooks. The core prompts and algorithm are unchanged.

Gaps:

- **Cost:** no cost accounting, about 2N+1 calls, and stage 2 input grows
  roughly with N².
- **Interface:** plain text only (no tools, system prompt or images), no token
  streaming, and the chairman is a single point of failure.
- **One pass only:** no iterative layers and no early stop.

The reusable part for aipp is about 200 lines: the prompts, the
anonymization, rank parsing and mean-rank aggregation, and the presets.

### Prior art [S]

|                                 | Design                                                                                                           | Evidence                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Perplexity Model Council (2026) | 3 to 8 frontier models, then a chair answer that shows consensus and disagreement                                | No numbers published                                                                     |
| OpenRouter Fusion               | A panel of 1 to 8 models plus an analyst, also offered as a **server tool** the main model calls when it chooses | Vendor DRACO benchmark: 69% for the council against 60% for the best single model        |
| Together MoA                    | Layered proposers, then an aggregator                                                                            | AlpacaEval LC 65.1% against 57.5% for GPT-4o                                             |
| **Self-MoA** (TMLR 2026)        | One strong model sampled N times, then aggregated                                                                | Beats mixing different models (+6.6% AlpacaEval). Mixing lowers average proposer quality |
| Multi-agent debate              | Several models argue over rounds                                                                                 | Underperforms self-consistency at equal cost. Majority voting explains most of the gain  |

**Finding 4.** Councils help on hard one-shot questions: plans, reviews,
architecture, tricky bugs. There is no evidence for them inside agentic
tool loops, where every step multiplies cost and tool calls cannot be
merged. **[J]**

### Proposed design

1. **One council core inside aipp (TypeScript).** It runs proposers, then an
   optional review, then synthesis, using aipp's adapters, so every stage is
   priced and recorded in Tokemetry.
   - **Defaults:** Self-MoA. One strong model samples N=3 times, and a judge
     from a different family reviews.
   - **Anonymization:** candidates are anonymized and shuffled per judge, and a
     judge never ranks its own answer.
   - **Cost cap:** a hard per-call cap; the council stops before overspending.
   - **Fallback:** if the chairman fails, return the top-ranked answer.
2. **Layers, which is the "until we get the best" part.** After a round,
   measure agreement between the judges' rankings. If they agree, stop. If
   they disagree, run one revision round: proposers see the critiques and
   revise. If they still disagree, escalate one quality tier. The default
   limit is 2 rounds, configurable.
3. **Surfaces, in this order:**
   - **MCP tool or slash command `council`** (the Fusion server-tool pattern):
     Claude Code or Codex calls it for a plan, review or hard question, and
     the answer comes back as a tool result. There are no streaming or
     tool-merge problems, and it is the best fit for agentic coding.
   - **Virtual model `aipp-council`** for chat clients and tool-free turns. It
     is refused or passed through on `tool_result` continuations.
   - **Automatic escalation**, which picks hard prompts with the Task 68
     classifier. Shadow mode first, and only after the first two show a
     measured gain.
4. **Evaluate before enabling.** Take 30 to 50 of your real hard prompts
   from the logs, compare a single Opus or Sonnet with the council, and use a
   blind pairwise judge. Report quality gain against cost and latency
   multiple.
5. **The repo itself.** Port the prompts and aggregation into aipp, and keep
   the repo as the UI and playground. Alternatively, retire it once aipp
   serves the same MCP tools. Your call.

## 6. Decisions (owner, 2026-12-12)

| #   | Topic              | Decision                                                                                                                                                                                                                                                            |
| --- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Strategy           | **Measure for 2 weeks, then decide.** Stay on the current plan. Build the subscription downshift and capped cheap overflow, keep shadow mode on, then compare against the $100 upgrade. The idea is kept either way.                                                |
| 2   | Data region        | **Per project, deny by default.** Each provider is tagged with its data region. China-hosted providers are refused unless the project is on an allowlist, such as aipp and your open-source repos.                                                                  |
| 3   | Overflow policy    | **By difficulty, $60 a month cap.** Simple turns go to Haiku 5.5, or DeepSeek Flash where allowed. Moderate turns go to the cheapest allowed model at strong quality. Complex turns go to Sonnet 5.5 or GPT-6.2 Sol. At the cap, aipp refuses with a clear message. |
| 4   | Codex              | **Pass-through plus window tracking** (revives Task 47). Spike `chatgpt_base_url` first. aipp never refreshes or writes `auth.json` and never reuses the ChatGPT login for other clients.                                                                           |
| 5   | Council            | **Port into aipp, tool first.** A TypeScript core (Self-MoA default, per-stage cost, hard cap, revision round only when the judges disagree), exposed as an MCP tool or slash command, then as a virtual model. The Python repo stays as the UI and playground.     |
| 6   | Keys               | The owner will create keys for **Anthropic API, DeepSeek, Bedrock, Google, Z.ai, OpenRouter and Together**. OpenAI already exists. Claude wires each key to a key file only your user account can read.                                                             |
| 7   | Go-live gate       | **Full gate:** cache-aware cost, a damped window projection, a tier table from Terminal-Bench 4.1 with source and date, and an offline replay of 30-50 real sessions per candidate (blind judge, tool-call success rate). Then a 10% canary and your sign-off.      |
| 8   | Limits sync (67.3) | **Push with aipp's own provenance.** Header readings go to Tokemetry as limit snapshots tagged `gateway-headers`, using a separate least-privilege token. The collector's poll stays as a cross-check.                                                              |

Implementation notes:

- Decision 4 (Task 47): Codex moves inference with `openai_base_url`, not
  `chatgpt_base_url` (verified with Codex 0.174). See
  [D-021](../architecture/decisions/D-021-codex-passthrough.md).
- Decision 8 (Task 67.3): Tokemetry's `LimitSnapshotV2` forbids extra fields
  and its `Provenance` enum has no `gateway-headers` value. The readings are
  told apart by `source.type: gateway` instead, the field Tokemetry keeps
  per-source streams on (FR-LIMIT-005), with provenance `official`. A
  dedicated provenance value would be a change to Tokemetry's shared enum,
  left for the owner to decide.

## 6a. Original questions (answered above)

1. Is the $100 upgrade per month? Is a monthly API cap of about $60 for
   overflow acceptable as the "cheaper than the upgrade" bar?
2. Is quality loss acceptable during overflow? Haiku 5.5 or flash-tier models
   for the rest of the week, or only Sonnet-tier and above (which makes the
   upgrade cheaper)?
3. Codex: proceed with option A (pass-through plus window tracking), and keep
   option B off the table?
4. Council: start with the MCP tool and Self-MoA defaults, with the eval
   before anything is automatic? Port into aipp or keep the Python repo as a
   service?
5. Data rule: may your code go to China-hosted providers (DeepSeek, Kimi,
   GLM, MiniMax, Qwen)? If not, only Ergo, Anthropic, OpenAI and Google
   remain, and the upgrade becomes the cheaper choice.
6. Which keys or plans should I set up? The candidates are a DeepSeek key, a
   Bedrock key (also unblocks Ergo's live run, Task 39), or one flat-rate
   coding plan. Only `OPENAI_API_KEY` exists today. Task 61.3 already waits
   on the xAI and DeepSeek keys.

## Appendix: method

- **Usage:** each client's per-request usage events, deduplicated by message
  id (Claude) or by a changed running total (Codex), filtered to on or after
  Dec 4, 2026.
- **Prices:** `~/.aiproviderproxy/pricing-snapshot.json` (Tokemetry, 303
  models), plus the provider research pass of 2026-12-11. Sources include
  api-docs.deepseek.com/guides/anthropic_api, alibabacloud.com
  model-studio/coding-plan, kimi.com/en/help/kimi-code/benefits,
  costgoat.com/pricing/glm and /minimax, and benchmarklist.com swe_bench_pro.
  They are mostly third-party.
- **Scripts:** the job tmp directory (`codex_usage.py`, `claude_usage.py`,
  `price.py`).
- **Window figures:** `aipp quota status` and the Codex `token_count`
  rate-limit events.
