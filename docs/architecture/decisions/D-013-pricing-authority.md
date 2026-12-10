# D-013: Tokemetry is the pricing authority; aipp keeps a local snapshot for admission only

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-3 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 25, 36
- **Relation:** Restates D-002 and R-009 for PRD v2.3

## Context

PRD v2.3 introduces cost-based admission, which needs prices inside the gateway. Tokemetry already owns pricing (D-002, R-009). Two authorities would disagree.

## Decision

- Tokemetry remains authoritative for cost. Exported events carry token counts; aipp sends price estimates only as non-authoritative extras.
- aipp keeps a versioned local price snapshot (from Tokemetry) used only for admission and budget decisions, with threshold brackets and cache rates as data.
- An unpriced model is reported as unpriced, never as $0.

## Consequences

- Budget numbers in aipp are estimates and are labelled as such.
- Task 25 builds the snapshot; task 36 uses it.
