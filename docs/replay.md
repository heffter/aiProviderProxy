# Replay evaluation

Before any live overflow routing (Task 73), each candidate model is tried
offline on real Claude Code turns (Task 71, owner Decision 7 part 4).
`aipp replay-eval` takes turns from the content log, sends each one to the
candidates through the running gateway, and scores the answers against what
the original model did.

```bash
# Dry run: pick the turns and price the worst case. Nothing is sent.
aipp replay-eval --candidates claude-haiku-5-5,gpt-6.2-sol --judge gemini-3.1-pro-preview

# Real run, spending at most $6.
aipp replay-eval --candidates claude-haiku-5-5,gpt-6.2-sol --judge gemini-3.1-pro-preview --approve-usd 6
```

| Option               | Default | Meaning                                                                               |
| -------------------- | ------- | ------------------------------------------------------------------------------------- |
| `--candidates`       |         | Models to try, comma-separated                                                        |
| `--judge`            |         | The judge model                                                                       |
| `--turns`            | 40      | How many turns, at most one per session                                               |
| `--seed`             | 1       | Selection seed; the same seed picks the same turns                                    |
| `--project`          | none    | Project for the data-region rules                                                     |
| `--max-tokens`       | 4096    | Output tokens allowed per candidate call                                              |
| `--judge-max-tokens` | 4096    | Output tokens allowed per judge call; a reasoning judge needs room before its verdict |
| `--approve-usd`      | none    | Spend up to this amount; without it, a dry run                                        |

## What is replayed

Turns come from `history.jsonl`, so content logging must be on. A turn is
used when it succeeded, went to Anthropic, and has its request and answer
recorded. Requests asking for fewer than 256 output tokens are skipped:
they are Claude Code's own probes (quota and connectivity checks with
`max_tokens` 1), not turns of a session. At most one turn is taken per
session, picked at random with the seed, so no single long session
dominates.

Each candidate gets the exact request Claude Code sent: system prompt,
tools and messages, with the candidate's model name. Its `max_tokens` is
capped at `--max-tokens`, so the worst-case estimate holds; a thinking
budget that no longer fits under the cap is dropped. Streaming is off, and
`metadata` (it names the original session) and Anthropic-only beta fields
are dropped. The requests go through the running gateway with aipp's own
provider keys, so translation, routing and data-region rules apply. A real
run sends real session content to the candidate providers. Without
`--project` the default regions apply, which refuse China-hosted providers.
A candidate whose provider may train on content, or has no content-use
record, is refused too ([eligibility.md](eligibility.md#content-use-task-80)).

## What is scored

- **Success:** the gateway answered 200.
- **Tool-call validity:** every tool call names a tool the request offered
  and has that tool's required arguments. This is a share of the answered
  turns.
- **Quality against the original:** a blind pairwise judge sees the latest
  message of the session and two answers, the candidate's and the original
  one, as `Answer 1` and `Answer 2` in random order. The judge must be of a
  different model family than every candidate and than the originals
  (Anthropic). Each turn is a win, loss or tie for the candidate. The win
  rate is (wins + ties / 2) / judged turns, so 50% means on par with the
  original. A turn the judge did not decide records why, as the judge's HTTP
  status or its stop reason (for example `max_tokens`), in the report and
  the progress line.
- **Cost and latency:** cost from the price snapshot, for the answer and its
  judging, and the median latency.

## Spend

A dry run prices the worst case: every call at its full output allowance,
with cached input counted at the full input price. A real run needs
`--approve-usd`, and every model must have a price. Before each turn the
runner checks that the worst case of that turn still fits. If it would not,
the run stops, and the turns left are not run. The report says so.

The report is written to `replay-eval-<time>.json` in the aipp home. It
keeps turn ids and scores, never content.

## Example output

```
40 turns from 40 sessions (seed 1); 160 calls, worst case $5.20
claude-haiku-5-5: 40 turns, success 100%, valid tool calls 97%, vs original 14W/17L/9T (win rate 46%), $0.6120, median 2400 ms
```

The second line is illustrative. The first is the dry run on the owner's
content log on 2026-12-12.

Prices come from Tokemetry's snapshot, which had no DeepSeek models on
2026-12-12, so DeepSeek cannot be a candidate in a real run until it is
priced.

## Results

### 2026-12-13, set A: OpenAI candidates

40 turns from 40 sessions (seed 1), judged by Amazon Ergo (`us.amazon.ergo-1.0`).
Gemini 3.1 Pro was the planned judge, but the Google key had used up its
free tier for the day. Report:
`~/.aiproviderproxy/replay-eval-2026-12-13T21-47-06.343Z.json`.

| Candidate    | Success | Valid tool calls | vs original (W/L/T) | Win rate | Cost, 40 turns | Median latency |
| ------------ | ------- | ---------------- | ------------------- | -------- | -------------- | -------------- |
| gpt-6.2-sol  | 100%    | 100%             | 23 / 10 / 6         | 67%      | $1.29          | 2.4 s          |
| gpt-5.4-mini | 100%    | 100%             | 10 / 20 / 6         | 36%      | $0.69          | 1.2 s          |

A win rate of 50% is on par with the original Claude turn. 5 of 80 judgments
went unjudged because the judge ran out of output tokens.

What it shows:

- gpt-6.2-sol beat the original on most single turns. The comparison is one
  turn at a time, with the original's own history, so it says nothing about
  long sessions.
- gpt-5.4-mini lost two to one, but is fine for easy turns.

Both now run Claude Code's tools correctly through aipp. GPT-6 models use
the Responses route (Task 75.4).

Set B (gemini-3.8-flash and gemini-3.5-flash, judged by gpt-6.2-sol) waits
until the Google key's project has billing enabled. On the free tier, Google
may use prompts for training and human review.
