# D-017: better-sqlite3 (13 planned) behind an async LedgerStore, not node:sqlite

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-7 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 19, 36
- **Relation:** New; see errata E-04, E-05

## Context

PRD v2.3 section 10.2 suggests `node:sqlite` to avoid an ARM64 compile. Research showed `node:sqlite` is synchronous only, and better-sqlite3 13 ships linux-arm64 prebuilds (errata E-04, E-05).

## Decision

- Keep better-sqlite3 and upgrade to 13 once the arm64 prebuild is verified on the Jetson (task 19).
- Ledger access goes through an async `LedgerStore` interface, so the driver or a worker thread can change without touching callers.
- Every connection is opened through `openDb` with explicit pragmas (task 28).

## Consequences

- better-sqlite3 13 needs Node >= 22; the `engines` field moves in task 19.
