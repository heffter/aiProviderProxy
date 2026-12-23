# D-023: Overflow goes to the same Claude model on another platform first

- **Status:** accepted, 2026-12-22; built in shadow, not live
- **Owner decision:** "Both, Claude first" (2026-12-22, after the codebase review of that day)
- **Tasks:** 107
- **Relation:** Adds a preference order to the dynamic cheapest-adequate decision of 2026-12-11 (Tasks 68, 73); keeps the boundaries of [D-012](D-012-subscription-passthrough.md) and its overflow amendment

## Context

Since Task 73 a new subscription session may overflow, at its start, to the
cheapest model that is adequate for its difficulty, on aipp's own key. Every
such model was a different model behind a translated route (Anthropic
Messages to Chat Completions). The review of 2026-12-22 found most of the
gateway's serious defects in exactly that translation, and a different model
is also a different behaviour with Claude Code's tools and prompts.

Amazon Bedrock and Google Vertex AI serve the same Claude models with the
Anthropic Messages body. Moving a session there changes the bill, not the
model, and translates nothing.

## Decision

- aipp has native adapters for Claude on Bedrock and on Vertex
  (`docs/integrations/claude-platforms.md`).
- When a session leaves the subscription, the requested model on one of
  these platforms is chosen first, if the platform is set up and costs less
  than staying. A cheaper different model is the second choice: when no
  platform is usable, or when the subscription's shadow price has not yet
  reached the platform's real price.
- The rest of the overflow rules are unchanged: decided once per session at
  its first turn, a canary share of sessions, the monthly cap (60 USD), a
  `no-training` record and an allowed data region for the target, live mode
  off until the owner switches it on.
- The subscription token is sent to Anthropic only. Platform hops use
  credentials found by reference (environment, shared AWS profile, Google
  credentials file); the config holds no key.
- `routing.dynamic.preferSameModel: false` turns the preference off.

## Consequences

- A complex session on an exhausted window now has a target: before, no
  other model was rated `frontier` for it and it stayed.
- The same model at list price costs more per session than a small model.
  The monthly cap bounds it; `aipp savings` and the shadow log show what
  the preference would have cost before live mode is switched on.
- A session that moves loses its prompt cache once, as with any move.
- Signed thinking made by Anthropic is not replayed on a platform (the
  continuation guard); overflow decides before a session has any.
- Vertex is refused until the owner records its content-use policy.
- Nothing here was run against a live account. The owner's live run is
  listed in `docs/integrations/claude-platforms.md`.
