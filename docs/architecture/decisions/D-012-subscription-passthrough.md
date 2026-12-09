# D-012: Transparent passthrough of the owner's Anthropic subscription credential

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-2 in `.taskmaster/docs/prd-v2.3-consensus.md`
- **Tasks:** 33 (pending)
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
