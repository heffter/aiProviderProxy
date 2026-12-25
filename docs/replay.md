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
Turns of a project that has regions of its own are left out unless `--project`
names it (Task 142); entries logged before that carry no project name, and the
command says how many there are.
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

### Reading the judge (Task 90)

A judge's win rate over 30 to 50 turns is noisy, and LLM judges are known to
favour longer answers and the answer shown first. So each candidate also
reports:

- **95% interval** of the win rate (Wilson score interval; a tie counts as
  half a win) and a verdict against a 10-point non-inferiority margin:
  `not-worse` when the whole interval is at or above 40%, `worse` when it
  is all below 40%, `inconclusive` otherwise. Use the judge to answer "is
  this candidate clearly worse than the original?", not to rank candidates
  whose intervals overlap.
- **Same action:** the share of answered turns where the candidate took the
  same next step as the real session: the same set of tools, or text only
  where the original answered in text. It needs no judge, so it is free and
  not subject to judge bias, but different steps can both be right.
- **Judge picked first:** the share of decided verdicts that went to
  `Answer 1`. About 50% is expected, since the candidate's position is
  random; far from it means position bias.
- **Win rate when longer / shorter:** the candidate's win rate on turns
  where its answer was longer than the original, and where it was shorter.
  A large gap points to verbosity bias.

`--calibrate` adds the candidate `original`: the judge compares each
original answer with itself. Only the judge calls are sent and paid. A fair
judge scores it about 50% with mostly ties; a result far from 50% shows the
judge's own bias on these turns.

```bash
aipp replay-eval --calibrate --judge gpt-6.2-sol --turns 40   # dry run first
```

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

### 2026-12-16, set B: Gemini candidates

The same 40 turns (seed 1), judged by gpt-6.2-sol, after the Google key's
project was billed (on the free tier, Google may use prompts for training
and human review). Approved $5.50, spent $1.26. Report:
`~/.aiproviderproxy/replay-eval-2026-12-16T13-54-25.480Z.json`.

| Candidate        | Success | Valid tool calls | vs original (W/L/T) | Win rate | Cost, 40 turns | Median latency |
| ---------------- | ------- | ---------------- | ------------------- | -------- | -------------- | -------------- |
| gemini-3.8-flash | 88%     | 100%             | 23 / 9 / 3          | 70%      | $0.51          | 3.1 s          |
| gemini-3.5-flash | 88%     | 100%             | 21 / 11 / 3         | 64%      | $0.76          | 3.1 s          |

The 5 failed turns were the same for both models and were aipp's fault, not
Gemini's: each had a tool call earlier in its current turn, made by Claude,
and Gemini 3 answers 400 to a function call without a thought signature.
Task 89 fixed that (see
[providers.md](providers.md#tool-calls-and-thought-signatures)); the same 5
turns then returned 200 from gemini-3.8-flash. Their answers were not judged,
so the win rates cover the 35 judged turns.

What it shows:

- Both Gemini models beat the original Claude turn on most single turns,
  gemini-3.8-flash about as often as gpt-6.2-sol (70% against 67%), for
  about 40% of gpt-6.2-sol's cost on these turns.
- Every tool call both made was valid.
- The same caveat as set A applies: one turn at a time, with the original's
  own history; nothing about long sessions.

### Across both sets

| Candidate        | Win rate | Cost, 40 turns |
| ---------------- | -------- | -------------- |
| gemini-3.8-flash | 70%      | $0.51          |
| gpt-6.2-sol      | 67%      | $1.29          |
| gemini-3.5-flash | 64%      | $0.76          |
| gpt-5.4-mini     | 36%      | $0.69          |

Set A and set B had different judges (Amazon Ergo and gpt-6.2-sol), so the
win rates compare across sets only roughly. This is the input for Task 73's
tier choice.

With the 95% intervals (Task 90, computed from the W/L/T above):

| Candidate        | Judged | Win rate | 95% interval | Verdict (10-point margin) |
| ---------------- | ------ | -------- | ------------ | ------------------------- |
| gemini-3.8-flash | 35     | 70%      | 53% to 83%   | not-worse                 |
| gpt-6.2-sol      | 39     | 67%      | 51% to 79%   | not-worse                 |
| gemini-3.5-flash | 35     | 64%      | 48% to 78%   | not-worse                 |
| gpt-5.4-mini     | 36     | 36%      | 22% to 52%   | inconclusive              |

The three strong candidates' intervals overlap, so these turns do not rank
them; all three are not clearly worse than the original on single turns.
gpt-5.4-mini is inconclusive: it may be worse. These runs predate the
calibration, position and length checks.

### 2026-12-17, calibration of gpt-6.2-sol

`aipp replay-eval --calibrate --judge gpt-6.2-sol --turns 40 --seed 1`, $0.16
of an approved $2.50. Report:
`~/.aiproviderproxy/replay-eval-2026-12-17T10-49-02.913Z.json`. The history
had been trimmed to its 500 MiB cap the same morning, so seed 1 picked a
mostly different 40 turns than sets A and B (16 of set B's turns kept their
content).

Result: **40 ties of 40**. The judge does not pick a winner between two
identical answers, so it does not choose at random or by position when
there is nothing to choose. That is all an identity calibration can show:
it cannot reveal a preference for longer or differently worded answers. The
win rates above therefore still read as "not clearly worse than the
original", not as "better". (The report's `inconclusive` label is the
candidate verdict applied to a calibration; for a calibration the tie count
is the result.) A stronger check would show each candidate/original pair in
both orders and count the verdicts that flip.

## Costs in reports before 2026-12-25

Until Task 146 the cost of a candidate that is not a Claude model was too low
whenever it read from its prompt cache: the cached tokens were subtracted from an
input that did not contain them. This goes for the costs of the `gpt` and `gemini`
candidates and judges in the tables above. The win rates are not affected. The
reports do not hold the token counts, so the costs cannot be worked out again.
