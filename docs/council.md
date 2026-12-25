# The council

The council (Task 74, owner Decision 5) answers one hard, self-contained
question with several models instead of one: a plan, a design or code
review, an architecture choice, a tricky bug. Several answers are written,
judges of another model family rank them, and a chairman synthesizes the
final answer. It is a tool your coding agent calls when it chooses, not
something every turn goes through.

It is a port of the core of `heffter/llm-council` (the ranking prompt, the
`FINAL RANKING:` parsing and mean-rank aggregation), changed as the plan
proposes (`docs/plans/2026-12-overflow-codex-council-plan.md`, section 5).
The Python repository stays as the UI and playground.

The council is **off by default**: every call spends API money.

## How a call runs

1. **Proposals.** Each proposer answers the question. The default is
   Self-MoA: one strong model sampled three times. Mixing models of
   different quality lowers the average proposal, and Self-MoA beats it in
   the published results (TMLR 2026).
2. **Judging.** Each judge ranks the answers. A judge only sees answers
   from another model family, so it never ranks its own. The answers are
   anonymized (`Response A`, `Response B`, ...), and each judge sees them
   in its own shuffled order. Ranks are averaged per answer.
3. **Revision, only on disagreement.** With two or more judges, their
   agreement is measured as Kendall's W. Below
   `council.agreementThreshold`, the proposers see the reviews and revise
   once, and the judges rank again. A single judge never triggers a
   revision.
4. **Synthesis.** The chairman writes the final answer from the answers,
   best-ranked first, and the reviews. If the chairman fails, the
   top-ranked answer is returned instead.

**Cost cap.** Before any call, every configured model must have a price in
the price snapshot ([budget.md](budget.md)); without one
the council refuses, since it could not keep to its cap. Before each stage
the worst case is estimated: prompt characters over
`budget.admission.charsPerToken`, plus `maxTokens` of output. A stage that
could pass `council.maxCostUsd` is skipped, and the best answer so far is
returned, marked `stoppedBy: cap`. If the proposals alone could pass the
cap, nothing runs. A call that broke or timed out counts at its estimate, as it
may have been billed; one that was refused counts nothing. When the caller leaves,
no further call is made (Task 143).

**Through the gateway.** Every stage is an ordinary `POST /v1/messages`
through the gateway. It is routed, checked against the project's data
regions ([eligibility.md](eligibility.md#data-regions-per-project)), sent with aipp's own provider
keys, priced and recorded like any other request. A member whose provider
may train on content, or has no content-use record, is refused
([eligibility.md](eligibility.md#content-use-task-80)). A client's subscription
token is never used for council calls (D-012).

## Configuration

```jsonc
"council": {
  "enabled": true,
  "proposers": ["claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5"],
  "judges": ["gpt-6.2-sol"],
  "chairman": "claude-opus-5-5",
  "maxCostUsd": 1,          // hard cap per call, USD
  "maxRounds": 2,           // 2 allows one revision round
  "agreementThreshold": 0.6, // Kendall's W
  "maxTokens": 4096         // per model call
}
```

The values shown are the defaults, except `enabled`. The defaults need the
Anthropic and OpenAI keys (see `secrets.env`). With two judges from two
other families, for example `["gpt-6.2-sol", "gemini-3.1-pro-preview"]`,
disagreement can trigger the revision round.

## Using it from Claude Code or Codex: `aipp mcp`

`aipp mcp` is a stdio MCP server. Its `council` tool relays each call to
the running gateway's `POST /api/council`, so the gateway must be up for
it. It also serves three read-only [status tools](#status-tools-task-117),
which need no gateway. Register it once:

```bash
claude mcp add --scope user council -- aipp mcp
codex mcp add council -- aipp mcp
```

Where the gateway requires local keys, set `AIPP_KEY` in the environment of the MCP
server. aipp waits for the council as long as it takes (Task 147); the client may
have a limit of its own for a tool.

The tool takes `question` (required, with all the context the council
needs: it sees nothing else), `project` and `maxCostUsd`. `maxCostUsd` can
only lower the configured cap. The project names the data-region rules to
apply. Without one, `AIPP_PROJECT` from the server's environment is used,
and without that, the default regions. The working directory is never used
to guess a project, since that could grant a project's allowlist silently.

The result is the answer followed by one line, for example:

```
[council: 3 answers, 1 round(s), judge agreement 1.00, synthesized by the chairman; $0.4210]
```

A failed council, such as when it is off or a model has no price, comes
back as a tool error with the reason, not as a protocol error.

The server handles `initialize`, `ping`, `tools/list` and `tools/call`
itself, with no MCP SDK dependency, and speaks protocol revisions
2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05.

### Status tools (Task 117)

The same server lets an agent look at its headroom before it starts a
long job:

| Tool            | Arguments                                              | Answer                                                                                                  |
| --------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `quota_status`  | none                                                   | What `aipp quota status` prints: the spend budget and the subscription windows with their forecast.      |
| `budget_status` | none                                                   | What `aipp budget status` prints: spend booked and open for this hour, today and this month.            |
| `route_explain` | `model` (required), `surface`, `prompt`                | What `aipp policy explain <model>` prints: where the request would go, the fallbacks, and the admission. |

`surface` is `messages` (the default), `responses` or `chat`. `prompt` is a
sample of the request text, for routing that depends on difficulty.

What they are and are not:

- **Read-only and free.** Each tool runs the command of the same name
  inside the server and returns its text. They read the configuration and
  the files in aipp's data directory, send nothing to a provider, and
  write nothing. They are marked `readOnlyHint` in the tool list.
- **No gateway needed.** They answer while the gateway is stopped, from
  the last recorded state.
- **No request content.** None of them returns prompts or answers. An
  account appears as the first characters of its fingerprint, as in the
  commands. `route_explain` cannot be given a file or a header: the
  `--body` and `--header` options of the command are not offered.
- **A failure is a tool error** with the command's message (an unknown
  model, a configuration that does not load). Arguments a tool does not
  know are refused as invalid parameters.
- `quota_status` answers also when a call is still unresolved; the text
  names it, as the command does.

The forecast in `quota_status` is an estimate; see
[subscription-windows.md](subscription-windows.md#forecast-task-116).

## `POST /api/council`

```json
{ "question": "...", "project": "aipp", "maxCostUsd": 0.5 }
```

It is gated like inference: off loopback it needs the gateway access token
(`x-aipp-token`). It answers 403 when the council is off, 400 for a bad
body, 422 when the council cannot run (an unpriced model, the cap, or every
proposer failing), and 200 with the result:

| Field        | Meaning                                                         |
| ------------ | --------------------------------------------------------------- |
| `answer`     | The final answer                                                |
| `source`     | `chairman`, or `top-ranked` when the chairman failed or was cut |
| `rounds`     | 1, or 2 after a revision                                        |
| `agreement`  | Kendall's W of the last judging, 1 with a single judge          |
| `candidates` | Each answer's proposer model and mean rank, best first          |
| `stages`     | Every model call: stage, round, model, success, cost            |
| `costUsd`    | Total cost                                                      |
| `stoppedBy`  | `cap` when the cost cap skipped a stage                         |

## Before automatic use

The plan's next surfaces, a virtual model `aipp-council` and automatic
escalation of hard prompts, wait on an evaluation: real hard questions, the
council against a single Opus and Sonnet, a blind pairwise judge, quality
against cost and latency (Task 79). `aipp council-eval` runs it.

### `aipp council-eval`

```bash
# Dry run: pick the questions and price the worst case. Nothing is sent.
aipp council-eval --judge gemini-3.1-pro-preview

# Real run, spending at most $6, the council capped at $0.50 a question.
aipp council-eval --judge gemini-3.1-pro-preview --cap-usd 0.5 --approve-usd 6
```

- **Questions** are messages a person typed in Claude Code. By default they
  come from Claude Code's transcripts (`~/.claude/projects`, or
  `--transcripts <dir>`): lines Claude Code marks `turnOrigin: "human"`,
  without subagent briefs, context-compaction summaries and headless SDK
  prompts (such as Task Master's). `--source history` takes them from the
  content log instead, where a prompt's author is not recorded, so prompts
  that open like a generated one ("You are an AI assistant ...") are
  skipped. Client-injected `<system-reminder>` blocks are removed. A
  question must be 80 to 8,000 characters, distinct, and rated `complex`
  by the routing classifier on its own text; at most `--per-session`
  (default 3) come from one session; selection is seeded (`--seed`).
- **Answers:** each baseline (`--baselines`, default `claude-opus-5-5` and
  `claude-sonnet-5-5`) answers the bare question through `/v1/messages`,
  with no tools; the council answers through `POST /api/council` with its
  cap lowered to `--cap-usd` if given.
- **Judge:** blind and pairwise, the council's answer shown first or second
  at random, told not to prefer length. The judge must be of another family
  than every baseline, proposer and chairman. A Gemini judge also keeps it
  apart from the council's own OpenAI judges.
- **Verdict per baseline:** the council's win rate with its 95% interval;
  `better` only when the whole interval is above 50%, `worse` when it is all
  below. The recommendation is `proceed` only when the council is better
  than every baseline. Also reported: cost and latency multipliers (mean and
  p95) and the judges' agreement (Kendall's W) per question.
- **Spend:** a dry run by default; a real run needs `--approve-usd` and the
  council switched on (`council.enabled`), and stops before a question could
  pass the approved amount (the council counted at its cap). The report,
  `council-eval-<time>.json` in the aipp home, keeps question ids and
  scores, never content.

### What the question pool showed (2026-12-17)

On this machine's transcripts (8 sessions; Claude Code keeps about 30 days)
there were 176 distinct typed messages. 101 were under 80 characters, and
23 of the 30 rated `complex` were context-compaction summaries, not typed
questions. That left **7 hard questions from 4 sessions**. Most typed
messages are short instructions that depend on the session ("ok, go on with
the next task"), not standalone questions. Seven questions split evenly give a 95%
interval of 20% to 80%, too wide to decide anything. The content log
(`--source history`) gave 6 questions from 2 sessions once Task Master's
generated prompts were excluded.

So, for this owner's use, the council's target (hard, tool-free,
standalone questions) is rare. Before spending on the evaluation, see the
options in the overnight notes of 2026-12-17.

"Proceed" needs at least 20 judged answers against every baseline and a council
that answered at least 80% of the questions; else the recommendation is
"inconclusive", with the reason (Task 146). A council run that fails after its
calls were paid counts with what it says it cost, or with its cap.
