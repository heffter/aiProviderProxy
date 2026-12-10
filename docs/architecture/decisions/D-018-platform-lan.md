# D-018: Stay on JetPack 6; LAN through Tailscale or WireGuard

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-8 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 19
- **Relation:** Notes a deployment target for D-009

## Context

PRD v2.3 section 14 requires TLS or an encrypted private network for LAN use. JetPack 7.2 would bring systemd 255, but moving the device is a separate project (errata E-08).

## Decision

- The Jetson stays on JetPack 6 (Ubuntu 22.04, systemd 249).
- LAN access goes through Tailscale or WireGuard, not in-process TLS.
- Secrets use plaintext `LoadCredential=` with 0600 files; encrypted systemd credentials are not available on this platform.

## Consequences

- The gateway itself does not terminate TLS.
- Task 19 covers the hardened systemd unit and the device baseline.
