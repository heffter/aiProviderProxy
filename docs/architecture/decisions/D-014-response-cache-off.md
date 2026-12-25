# D-014: Response cache off by default

- **Status:** accepted, 2026-12-09
- **Owner decision:** OD-4 in `.taskmaster/docs/prd-v2.3-consensus.md` (local working paper, not in the repository)
- **Tasks:** 29
- **Relation:** Amends D-005

## Context

D-005 kept the exact-match response cache, enabled by default. Coding-agent turns almost never repeat exactly, so the hit rate is near zero, while the old key omitted the credential and beta headers, so a response could be replayed across accounts.

## Decision

- `cache.enabled` defaults to `false`.
- When enabled, the key includes a fingerprint of the upstream credential, `anthropic-beta`, `anthropic-version`, and the `thinking`, `metadata` and `stream` fields.
- Only an explicit `temperature: 0` counts as deterministic, unless `cache.unsetTemperatureIsDeterministic` is set.
- Provider-side prompt caching is unrelated and unaffected.

## Consequences

- No behaviour change for users who never relied on the cache.
- Existing cached entries are orphaned by the key change and expire by TTL.

## Amendment, 2026-12-10 (Task 54.10)

A code review found two gaps, both fixed:

- The key listed the body fields it used, and missed fields that change the
  answer (`output_format`, `service_tier`, `container`, `mcp_servers`,
  `context_management`). The key now covers the whole body; an unknown field
  costs at most a miss.
- The lookup ran before tool authorization, so a cached answer could reach a
  request whose tool pack refuses or strips those tools. The lookup now runs
  after it, and the tool decision is part of the key.

Entries cached before the change are orphaned and expire by TTL.

## Amendment 2026-12-25 (Task 141)

The key also names the provider and model that answer. A request header, a
budget downgrade or a routing rule can send the same body to another model, whose
answer was then given to the next caller. An answer is stored only when the model
the key names has given it, not a fallback.
