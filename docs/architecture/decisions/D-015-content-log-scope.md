# D-015: Content log stays on locally, with a warning beyond loopback

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-5 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 26.1
- **Relation:** Amends D-006

## Context

D-006 keeps local content logging on by default. PRD v2.3 adds LAN exposure, where the log would hold content from other devices' requests.

## Decision

- The content log stays on by default for local use.
- When the gateway binds beyond loopback with content logging on, it warns at startup.
- Files are owner-only (0600 where the platform supports it) with a retention TTL (`contentLog.retentionDays`, default 7).
- Exported data (Tokemetry) stays content-free.

## Consequences

- Permissions and retention already exist (`src/ops/content-log/retention.ts`). The loopback warning is a new subtask of task 26.
