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
cap, nothing runs.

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

`aipp mcp` is a stdio MCP server with one tool, `council`. It relays each
call to the running gateway's `POST /api/council`, so the gateway must be up.
Register it once:

```bash
claude mcp add --scope user council -- aipp mcp
codex mcp add council -- aipp mcp
```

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
escalation of hard prompts, wait on an evaluation: 30 to 50 real hard
prompts, the council against a single Opus or Sonnet, a blind pairwise
judge, quality against cost and latency. That needs the provider keys (Task 75) and a spend approval (Task 71).
