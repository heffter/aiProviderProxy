# Routing savings

`aipp savings` answers one question: what did model-switching routing save,
compared with sending every request to the model the client asked for?

```bash
aipp savings                 # last 30 days, top 10 sessions
aipp savings --days 7 --top 20
aipp savings --json          # the full report, for scripts
```

## How the number is computed

For every successful request in `history.jsonl` inside the window:

1. The tokens the served model used are priced at the served model's rates.
   This is the **actual cost**.
2. The same tokens are priced at the rates of the model the client
   requested. The requested model is resolved with `models.overrides` and
   the built-in aliases. This is the **comparison cost**.
3. The **naive saving** is the comparison cost minus the actual cost. It is
   negative when routing chose a dearer model.

The two prices follow each provider's own input semantics: Anthropic counts
cache reads outside the input, the others inside it. Cache reads and the
5-minute and 1-hour cache writes are priced at their own rates. Prices come
from the Tokemetry price snapshot (`pricing-snapshot.json`), the same one
budgets use ([D-013](architecture/decisions/D-013-pricing-authority.md)).

Requests are left out of the money totals, and counted separately, when:

- **Subscription**: the request was served on a subscription credential.
  It costs nothing per token, so routing it to another model saves no
  money.
- **Unpriced**: the token counts are unknown, the requested model does not
  resolve, or either model has no price. The report lists the models it
  could not price.

The per-session table groups requests by their session id. Requests without
one share the `(no session)` row.

## Why it is "naive"

The comparison prices the served model's tokens at the requested model's
rates. That assumes two things:

1. **The same work takes the same tokens.** In practice it does not. A
   stronger model often finishes in fewer turns, and a cheaper one may write
   more.
2. **Both models solve the same tasks.** In practice they do not. A request
   that a cheaper model fails, and that is then retried or redone, costs
   more than its own price.

So the naive saving is an upper bound. weave-os/router measured the gap
with paired benchmark runs (SWE-Together for token ratios, Terminal-Bench 4
for solve rates). In their runs, only part of the per-request saving
survived once failures were paid for. aipp does not run such benchmarks.
Treat a large naive saving as a reason to measure quality, not as proof of
one.

## When there is nothing to save

Model-switching only saves money on API-billed traffic. Sessions served on a
flat-rate subscription show up under **subscription** and contribute
nothing. Switching a long session also throws away its prompt cache, which
for agent workloads is often the largest share of the cost. Session pinning
([sessions.md](sessions.md)) keeps a session on one model for that reason.

## What is priced how (Task 146)

- **Cache writes and reads at another provider.** Where the other model has no
  price for them, as OpenAI's have none for writes, they count as plain input. For
  the model that served the request, a missing price stays a missing price.
- **Shadow decisions** are kept per session and model asked for, as live mode
  decides, and Claude Code's probes are left out. A decision counts only the
  session's requests for that model.
- **A session with a request that has no price** is left out of the sums whole.
- **Not included:** what a Claude request spent on an advisor model. The budget
  counts it.
