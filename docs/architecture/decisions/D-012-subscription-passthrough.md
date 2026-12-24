# D-012: Transparent passthrough of the owner's Anthropic subscription credential

- **Status:** accepted, 2026-12-09; amended 2026-12-16 (overflow at session start, below)
- **Owner decision:** OD-2 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 33
- **Relation:** Deviates from PRD v2.3 section 7.2 default

## Context

PRD v2.3 section 7.2 defaults subscription gateway dispatch to disabled. Anthropic's terms prohibit third-party intermediation of plan credentials (see errata E-13). The owner uses Claude Code with a personal subscription through the gateway on their own machines.

## Decision

- The owner's subscription credential (OAT), sent by the client, is passed through transparently on native Anthropic routes only.
- It is never stored, never used for a fallback hop, and never sent to a non-Anthropic upstream.
- The gateway never extracts or replays a credential it did not receive on the same request.

## Consequences

- Task 33 enforces the credential-mode gate: a request carrying a subscription credential cannot be routed, retried or failed over to another provider.
- This is a personal, local use decision; it is not a general feature for other users.

## Implementation (Task 33)

- The flag is `providers.anthropic.subscriptionPassthrough`, on when unset; `false` refuses subscription requests with `403 permission_error`.
- A subscription request is pinned to the requested Anthropic model: passthrough routing, no fallback, downgrade, policy override or retry.
- Every hop goes through one credential policy (`src/gateway/credential-policy.ts`); the token is stripped on any non-native or non-primary hop and on any non-Anthropic provider.
- Attempts record `credentialClass: subscription`; the budget does not count it as API spend.
- See `docs/subscription-credentials.md` for the verbatim terms excerpt.

## Amendment 2026-12-16: overflow at session start

- **Owner decision:** 2026-12-16, choosing "amend for overflow" for Task 73
  (owner Decisions 3 and 7 of 2026-12-12,
  `docs/plans/2026-12-overflow-codex-council-plan.md` section 6).
- **Exception:** when the subscription window is under pressure, a NEW
  session's requests may be routed to another model on aipp's configured
  key: decided once, at the session's first real turn, for a canary share of
  sessions, and kept for the rest of the session. Only
  `routing.dynamic.mode: live` does this; it is off by default.
- **Unchanged:** the subscription credential is still never stored, never
  sent to a non-Anthropic upstream and never sent on a hop that is not the
  primary: the overflow hop is marked `fallbackTrigger: overflow`, so the
  credential policy strips the token and uses the configured key, also for
  another Anthropic model. Retries, fallbacks, budget downgrades, policy
  overrides and mid-session moves of subscription requests stay forbidden;
  so does the in-family downshift on the owner's own token (Task 72).
- **Limits:** overflow spend is capped per month
  (`routing.dynamic.overflowMonthlyUsd`, 60 USD); at the cap new sessions stay
  on the subscription and moved sessions are refused, never moved back.
- See [dynamic-routing.md](../../dynamic-routing.md#live-mode-overflow-task-73).

## Confirmed 2026-12-24 (Task 78)

The owner keeps this rule: aipp does not change the model of a subscription
request, not even within the same family. The measurement of Decision 1 gave
no reason to: the weekly window ended at
44% (reset on 2026-12-23) and at 64% or more the week before. (Corrected the
same day; the owner was first told 25%, an earlier reading.) In shadow mode 5
of 21 sessions would have moved to Haiku, and the window is not charged in
proportion to list price, so the saving would be smaller than prices suggest.
Shadow recording continues. Reopen this when the weekly forecast points to
the limit.
