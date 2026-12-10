# D-011: Gateway token required on inference endpoints off loopback

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-1 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 26
- **Relation:** Amends D-007 and FR-AUTH-012

## Context

The v2.0 PRD (FR-AUTH-012) required the access token only for a non-loopback bind and for management endpoints. Inference endpoints (`/v1/messages`, `/v1/responses`, `/v1/chat/completions`) answered any LAN client, and a client sending the gateway token as `Authorization: Bearer` had it forwarded to the upstream provider.

## Decision

- When the gateway binds a non-loopback host, every `POST /v1/*` request must present the gateway token in `x-aipp-token`, `Authorization: Bearer` or `x-api-key`, compared in constant time.
- `GET /v1/models` follows the same rule (owner decision Q4, 2026-12-10, Task 26.2). The list is static and holds nothing secret, but answering it without the token would tell a network scanner what the gateway is. Only `GET /health` stays open off loopback, for monitoring.
- The gateway token is stripped before any upstream call. A client's own provider credential (for example a Claude subscription OAT) is a different value and still passes through.
- On loopback no token is required, unchanged.
- The token may be a credential reference (`env` or `file`); an inline token is deprecated.

## Consequences

- LAN clients must be configured with the token (`ANTHROPIC_CUSTOM_HEADERS`, Codex `env_http_headers`).
- A loopback-only setup is unaffected.
