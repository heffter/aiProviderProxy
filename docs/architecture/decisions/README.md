# Architecture decisions

Decisions D-001 to D-010 are recorded in section 20 of
`aiProviderProxy_multi_protocol_gateway_prd.md` (2026-07-12). Decisions from
D-011 onward are recorded here, one file each. They come from the PRD v2.3
consensus and the owner decisions OD-1 to OD-9 confirmed on 2026-12-09
(`.taskmaster/docs/prd-v2.3-consensus.md`, a local working paper that is not
in the repository). Each record states its decision, context and consequences
in full, so it can be read without that paper.

The Tasks column gives Task Master ids only. Task Master holds their current
status.

| ID                                           | Decision                                                                                  | Owner decision          | Tasks    | Relation                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------- | -------- | ------------------------------------------------- |
| [D-011](D-011-gateway-token-on-inference.md) | Gateway token required on inference endpoints off loopback                                | OD-1                    | 26       | Amends D-007 and FR-AUTH-012                      |
| [D-012](D-012-subscription-passthrough.md)   | Transparent passthrough of the owner's Anthropic subscription credential                  | OD-2                    | 33       | Deviates from PRD v2.3 section 7.2 default        |
| [D-013](D-013-pricing-authority.md)          | Tokemetry is the pricing authority; aipp keeps a local snapshot for admission only        | OD-3                    | 25, 36   | Restates D-002 and R-009 for PRD v2.3             |
| [D-014](D-014-response-cache-off.md)         | Response cache off by default                                                             | OD-4                    | 29       | Amends D-005                                      |
| [D-015](D-015-content-log-scope.md)          | Content log stays on locally, with a warning beyond loopback                              | OD-5                    | 26.1     | Amends D-006                                      |
| [D-016](D-016-routing-stickiness.md)         | Session stickiness only in switching modes; budget breach blocks by default               | OD-6                    | 36, 38   | New                                               |
| [D-017](D-017-sqlite-driver.md)              | better-sqlite3 (13 planned) behind an async LedgerStore, not node:sqlite                  | OD-7                    | 19, 36   | New; see errata E-04, E-05                        |
| [D-018](D-018-platform-lan.md)               | Stay on JetPack 6; LAN through Tailscale or WireGuard                                     | OD-8                    | 19       | Notes a deployment target for D-009               |
| [D-019](D-019-ergo.md)                       | Integrate Amazon Bedrock Ergo                                                             | OD-9                    | 39, 40   | Notes a deployment target for D-009               |
| [D-020](D-020-deferral-register.md)          | Deferral register: work deferred from PRD v2.3, with revisit triggers                     | -                       | 42 to 48 | New                                               |
| [D-021](D-021-codex-passthrough.md)          | Pass-through of a ChatGPT-login Codex                                                     | Decision 4 (2026-12-12) | 47       | Resolves D-020 item 47                            |
| [D-022](D-022-claude-proxy.md)               | Claude Code reaches aipp through a local HTTPS proxy, keeping Remote Control              | 2026-12-15              | 82       | Replaces the base URL as `connect` default        |
| [D-023](D-023-overflow-same-model-first.md)  | Overflow goes to the same Claude model on Bedrock or Vertex first, a cheaper model second | 2026-12-22              | 107      | Adds a preference to the dynamic routing decision |
| [D-024](D-024-canonical-translation-model.md) | Translation goes through aipp's own canonical request model instead of the Chat Completions shape; each protocol has a reader and a writer, and a writer declares what it cannot carry | 2026-12-22 | 110, 125 | Replaces the chat hub of the translated routes; native relay (D-003) unchanged; Task 45 stays deferred |

## Amendments to D-001 to D-010

- **D-002** (Tokemetry contract): pricing authority restated for admission by [D-013](D-013-pricing-authority.md).
- **D-005** (kept subsystems): the response cache stays, but off by default, per [D-014](D-014-response-cache-off.md).
- **D-006** (content logging): scope beyond loopback set by [D-015](D-015-content-log-scope.md).
- **D-007** (loopback and access token): extended to inference endpoints by [D-011](D-011-gateway-token-on-inference.md).
- **D-009** (greenfield gateway): deployment targets noted in [D-018](D-018-platform-lan.md) and [D-019](D-019-ergo.md).

SQLite has no earlier decision; [D-017](D-017-sqlite-driver.md) is new.
