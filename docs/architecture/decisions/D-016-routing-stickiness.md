# D-016: Session stickiness only in switching modes; budget breach blocks by default

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-6 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 36, 38
- **Relation:** New

## Context

PRD v2.3 section 7.3 introduces stateful bindings. Pinning a session to one target only matters where the router may switch targets between turns. The current `budget.onBreach` default is `downgrade`.

## Decision

- Session stickiness applies only in the complexity, auto and cascade routing modes. Passthrough and fixed routes do not bind.
- `onBreach` defaults to `block`.

## Consequences

- Changing the `onBreach` default is a behaviour change, recorded in the CHANGELOG when task 36 lands.
