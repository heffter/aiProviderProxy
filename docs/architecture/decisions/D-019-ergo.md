# D-019: Integrate Amazon Bedrock Ergo

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-9 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 39, 40
- **Relation:** Notes a deployment target for D-009

## Context

PRD v2.3 section 8 proposes Bedrock Ergo as a candidate target. The owner wants it for both clients.

## Decision

- Codex reaches Ergo through a native relay to Bedrock `/openai/v1` (task 39, evaluation first).
- Claude Code reaches Ergo through an AI SDK translated executor (task 40).
- Both follow the errata: `store: false` by default (E-09), provider objects not model strings (E-11), per-surface cache counting (E-10), no EU residency claim (E-10).

## Consequences

- Adds AWS credentials and the AI SDK as dependencies when those tasks land; each goes through the egress guard (task 30).
