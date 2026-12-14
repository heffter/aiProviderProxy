# Overnight decisions, 2026-12-13

The owner asked for autonomous work overnight: research each question,
weigh at least three options, pick the best, and record it here. Each entry
gives the question, the options, the choice and why.

## Morning summary

**Spend:** $2.64 of the $60 monthly cap, all of it on 2026-12-13. Replay set
A used $1.98 of its approved $6.50. The rest went to key pings, short trials
and one-turn checks.

**Shipped, all gates green, pushed to main:**

| Commit  | Task | What                                                    |
| ------- | ---- | ------------------------------------------------------- |
| 2da662f | 75.1 | Monthly budget window, set to $60 with block on breach  |
| 6c8f8a7 | 75.2 | Together, Perplexity, Fireworks and Mistral model names |
| 8bf1940 | 71.5 | Replay skips probe calls and caps output                |
| d098840 | 75.3 | Gemini accepts Claude Code tool schemas                 |
| a71bab4 | 75.4 | GPT-6 models get tools through the Responses API        |
| 28559b6 | 71.6 | Replay judge allowance and reasons for undecided turns  |
| 755d3a5 | 75.5 | Streamed Gemini keeps tool calls and usage              |
| 8b48966 | 75.6 | Streamed Gemini requests SSE (it was empty before)      |

**Replay set A** (40 real turns, judged by Amazon Ergo):

- gpt-6.2-sol wins 67% against the original Claude turn, for $1.29.
- gpt-5.4-mini wins 36%, for $0.69.
- Both had 100% success and valid tool calls.

Details are in `docs/replay.md`.

**Waiting for the owner:**

1. **Enable Cloud Billing on the Google key's project.** Without it, Gemini
   calls are on the free tier, where Google may train on prompts and humans
   may read them (N3). After that, run set B:
   `aipp replay-eval --candidates gemini-3.8-flash,gemini-3.5-flash --judge gpt-6.2-sol --approve-usd 5.5`.
   Task 80 tracks a guard against routing content to free-tier endpoints.
2. **Codex.** Upgrade the CLI (`npm i -g @openai/codex@latest`). 0.114.0
   cannot read today's `config.toml`. Then run `aipp connect codex` and do
   one Codex turn to confirm the ChatGPT plan goes through aipp (N5).
3. **Anthropic API credits** and **Together credits**. Both keys are valid,
   but both accounts refuse requests.
4. **Release the uncertain $0.000024 reservation** from the aborted first
   run of set A.
5. **Still open from before:**
   - mint the Tokemetry `ingest:limits` token (67.5);
   - set up the council MCP: `claude mcp add --scope user council -- aipp mcp`,
     then `council.enabled`;
   - switch on 68.4 live mode after the shadow review;
   - Task 78;
   - Task 19 (release finalization; blocked).
6. **Confirm a deviation from Decision 8.** Decision 8 named the window
   readings' provenance `gateway-headers`. Task 67.3 (74fc9cb) sends
   `provenance: official`, the Tokemetry snapshot field, and marks the
   snapshot as sourced from the gateway. Keep it, or ask for the change.

## Spend rule for the night

The owner said not to burn much on the API keys. The limits:

- Replays: at most the amount the owner approved on 2026-12-13, $12 for sets
  A and B.
- Live checks: about $1 in total. Live checks use one turn or one tiny
  request, with `max_tokens` capped.
- Everything else is tested offline, with recorded or synthetic responses.

The $60 monthly budget, which blocks on breach, is the backstop.

Spend before the night started: $0.03 (key pings, the aborted set A, and fix
checks).

## Decisions made with the owner earlier on 2026-12-13

These are recorded here so the morning summary has them all in one place.

1. Keys go live with a cap: budget on, `monthlyUsd` 60, `onBreach` block. The
   monthly window did not exist, so it was built first (Task 75.1, 2da662f).
2. Together and Perplexity could not be reached by model name. Fixed
   (Task 75.2, 6c8f8a7).
3. Replay sets A then B, with $12 approved.
4. The first run of set A found three bugs, and all three are being fixed
   before the rerun:
   - the replay's probe calls and `max_tokens` (Task 71.5, 8bf1940);
   - Gemini tool schemas (Task 75.3, d098840);
   - GPT-6.x tools need the Responses API (Task 75.4, in progress, building
     the shim as the owner chose).

## Decisions taken overnight

(Entries are added below as they happen.)

### N1. The replay judge for set A (Gemini 3.1 Pro had no quota left)

The first trial returned no verdicts. Gemini 3.1 Pro answered 429: the
Google key has reached its free tier's daily request limit, and the gateway
then held Google back.

- **A. Wait for Google's daily reset.** This delays the run by a day, and
  the free tier has the data problem described in N3.
- **B. Use Amazon Ergo on Bedrock as the judge.** It is paid, is a different
  family from both candidates (OpenAI), and picked the right answer on a
  known good/bad pair in both orders.
- **C. Use gpt-6.2-sol as the judge.** Rejected: it is a candidate in set A,
  so it would judge itself.
- **D. Enable Cloud Billing on the Google project.** This is the owner's
  action and cannot be done tonight.

**Chosen: B.** The plan's rule is a judge from a different family from the
candidates, and B meets it at about $0.01 per judgment.

### N2. The judge's output allowance

With Ergo as the judge, 4 of 6 trial turns were undecided. The judge had a
fixed 1024 tokens and spent them on reasoning before the verdict.

- **A. Raise the fixed value.** Rejected: it would again be a hard-coded
  number.
- **B. Add a `--judge-max-tokens` setting with a 4096 default, and record
  why a turn is undecided.**
- **C. Ask the judge to reason less.** Rejected: that changes the prompt
  every earlier report used, so the runs would no longer compare.

**Chosen: B** (Task 71.6, 28559b6). In the full run 5 of 80 judgments still
hit 4096 (6%). That is accepted: those turns are counted as unjudged, not as
losses.

### N3. Set B (Gemini candidates): deferred

The 429 reply showed that the Google key's project has no billing account,
so every Gemini call it makes is on the free tier ("Unpaid Services").
Google's terms (aistudio.google.com/docs/terms, effective 2026-03-23) say
free-tier prompts and responses are used to improve Google's products and
may be read by human reviewers. With billing on ("Paid Services"), prompts
and responses are not used for training and are logged only for abuse
detection. Set B would send 40 real Claude Code turns from the owner's
repositories.

- **A. Run set B now on the free tier.** Rejected: the owner's code would
  go into Google's training and review pipeline, which cannot be undone, and
  the owner's approval assumed paid API use.
- **B. Defer set B until the owner enables Cloud Billing on the key's
  project.** That takes the owner about 2 minutes. The run then costs at
  most $5.50, as approved.
- **C. Run the Gemini models through OpenRouter (paid upstream).** Blocked:
  OpenRouter models have no price in the snapshot, so `replay-eval` refuses
  them, and the result would measure a different route.
- **D. Run set B on synthetic turns.** Rejected: that would not measure
  real Claude Code work, which is the point of the replay.

**Chosen: B.** Task 71.1 stays open for set B.

So far, one real turn reached Gemini's free tier: the one-turn check of the
Gemini tool-schema fix (75.3) on gemini-3.8-flash. Everything else sent to
Google today was a synthetic ping or a request that was refused.

### N4. Gemini streaming (Tasks 75.5 and 75.6)

The Google stream parser dropped function calls and usage. A live check
after that fix then showed that streamed Gemini answers were empty
altogether: the request lacked `?alt=sse`, so Gemini streamed a JSON array
the SSE parser could not read. Claude Code always streams, so overflow to
Gemini returned nothing.

For tool calls that arrive in separate chunks:

- **A. Keep a call counter per stream in the adapter.** Rejected: the
  adapter is shared by concurrent requests and has no per-stream state.
- **B. Number calls within a chunk and give each a unique id.** Every
  consumer opens a new block per call start, and this was verified for all
  three.
- **C. Change the adapter interface to create a stateful parser for each
  stream.** Rejected: it touches every adapter for no consumer that needs
  it.

**Chosen: B.** For a STOP that arrives after the call, the Messages
translator reports `tool_use` once it has opened a tool block. Fixed and
verified live with a synthetic request: tool_use, stop tool_use, and tokens
recorded.

### N5. The owner's two subscriptions (owner message, 2026-12-13)

The owner reminded me to use both the Claude and the Codex subscription, not
just the API keys.

- **Claude:** verified. This session's requests go through aipp under the
  Claude subscription (`credentialClass: subscription`). All 6 requests after
  the last gateway restart succeeded.
- **Codex:** not verified live tonight. Codex currently connects directly
  (ChatGPT login). The installed Codex CLI is 0.114.0 and refuses to load
  `~/.codex/config.toml`, which a newer Codex wrote today with
  `service_tier = "default"`. The latest CLI is 0.177.4.

  Options for a live test:

  - **A.** Edit the config. Rejected: it is the owner's live config.
  - **B.** Upgrade the global CLI. Not done: it changes the owner's tooling.
  - **C.** Run the current CLI once through `npx`, with no global change.
    The permission check blocked this, so it was not retried.
  - **D.** Copy the credentials into a temporary home folder. Rejected: it
    duplicates credentials.

  **Result:** left for the owner, with the steps in the morning summary.
  Nothing changed tonight in the gateway's `/backend-api/codex`
  pass-through.

## Corrections, 2026-12-14

- **Together was wrong.** The key works: a serverless model
  (`deepseek-ai/DeepSeek-V4.1-Flash-1017`) answered 200. The models I tried
  are dedicated-endpoint-only on Together, which gives "non-serverless
  model"; it had nothing to do with credits. Serverless models are listed
  by `GET /v1/models?serverless=true`.
- **Google tier: the owner says the account is paid.** What Google returned:
  the key aipp uses (from `secrets.env`) got 429 on gemini-3.1-pro-preview,
  quota metric `generate_content_free_tier_requests`, on both days. A
  different, invalid `GOOGLE_API_KEY` is set in the Windows environment;
  aipp does not use it. The likely explanation is that the `secrets.env` key
  belongs to a project without billing, while billing is on another project.
  AI Studio's API keys page shows each key's project and tier. Set B is the
  owner's to run.
- **Remote Control.** Claude Code turns Remote Control off whenever
  `ANTHROPIC_BASE_URL` points at a gateway. At the owner's request it was
  removed from this project's `.claude/settings.json`, so this project now
  connects to Claude directly. Remote Control and routing through aipp
  cannot both be on in the same session.
