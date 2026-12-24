# D-021: Pass-through of a ChatGPT-login Codex

- **Status:** accepted, 2026-12-12
- **Owner decision:** Decision 4 of the 2026-12-12 overflow plan (local working paper, not in the repository)
- **Tasks:** 47
- **Relation:** Resolves the Task 47 entry of [D-020](D-020-deferral-register.md); applies the boundaries of [D-012](D-012-subscription-passthrough.md) to the ChatGPT plan

## Context

A Codex signed in with ChatGPT sends its traffic to `https://chatgpt.com/backend-api/codex` under the ChatGPT plan, with the plan's OAuth token and `chatgpt-account-id`. Before this decision `aipp connect codex` refused such a Codex, so its plan usage was invisible next to the Claude plan's. The owner wants that traffic to flow through aipp (D-020 revisit trigger), to watch both plans' usage windows in one place.

## Decision

- The gateway serves `/backend-api/codex/*` as a pass-through to `https://chatgpt.com/backend-api/codex/*` and to nowhere else.
- Request and response bytes, status and headers are forwarded unchanged, except hop-by-hop headers and aipp's own `x-aipp-token` and `x-aipp-project`.
- Codex's credential is used only for the request that carried it. It is never stored, logged, refreshed or sent anywhere else, and `~/.codex/auth.json` is never written.
- The traffic is never routed, translated, retried or sent to another provider.
- aipp reads only the plan's window headers (`x-codex-primary-*`, `x-codex-secondary-*`), under a one-way fingerprint of the account id.

## Consequences

- `aipp connect codex` sets `openai_base_url` for a ChatGPT login instead of refusing it.
- Codex usage through the pass-through is not recorded as usage events or cost: the plan bills it.
- WebSocket upgrades are not proxied; Codex falls back to HTTP.
- As with D-012, this is a personal, local use decision, not a general feature for other users.

## Implementation (Task 47)

- `src/gateway/codex-passthrough.ts`, hooked into the listener before the text body intake (Codex compresses request bodies).
- `providers.openai.subscriptionPassthrough`, on when unset; `false` refuses with 403. Off loopback the gateway access token is required, as on inference routes (D-011).
- Windows go to the subscription-window tracker as provider `openai`; `subscriptions.codex.alertThresholds` sets their thresholds.
- See `docs/integrations/codex.md`.

## Several ChatGPT logins (Task 140, 2026-12-24)

The owner has two ChatGPT plans. `aipp codex` gives each login a Codex home of
its own and shows how full each plan is; the owner names the login a session
starts with. Not done, on purpose: choosing the login, changing it in a
running session, and keeping login tokens. OpenAI's Terms of Use forbid
circumventing rate limits (read 2026-12-24); two plans of one person are not
addressed there. Automatic switching comes closest to what they forbid.
