# D-022: Claude Code reaches aipp through a local HTTPS proxy

- **Status:** accepted, 2026-12-15
- **Owner decision:** "yes, build Task 82" and "why not enable the proxy by default?" (2026-12-15)
- **Tasks:** 82
- **Relation:** Replaces `ANTHROPIC_BASE_URL` as the default way `aipp connect claude` routes Claude Code (Task 66); keeps the boundaries of [D-012](D-012-subscription-passthrough.md) and [D-011](D-011-gateway-token-on-inference.md)

## Context

Claude Code's Remote Control (driving a local session from claude.ai or the
phone app) is switched off whenever `ANTHROPIC_BASE_URL` points anywhere but
`api.anthropic.com`. That was the only way aipp routed Claude Code, so using
aipp meant giving up Remote Control. Claude Code's documentation lists the
conditions that disable Remote Control (a custom base URL, Bedrock, Vertex,
Foundry, an API key or `apiKeyHelper`, the nonessential-traffic switches); an
HTTPS proxy is not one of them, and Claude Code supports `HTTPS_PROXY`,
`NO_PROXY` and `NODE_EXTRA_CA_CERTS` for corporate TLS-inspecting proxies.

A spike on 2026-12-15 (Claude Code 2.1.347, Windows) confirmed it: with
`HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS` set, Claude Code keeps
`api.anthropic.com` as its endpoint, its `POST /v1/messages` traffic is
readable by the proxy, and the owner confirmed Remote Control works. With the
proxy's Basic-auth credential missing, Claude Code reports `ERR_PROXY_TUNNEL`
("the proxy refused the tunnel: check its credentials") and sends nothing.

## Decision

- aipp runs a forward proxy on `127.0.0.1:4101` (`proxy` config), started with
  the gateway and **on by default**. The gateway creates its authority and
  token on its first start (so the first `connect` needs no restart); nothing
  trusts the authority until `aipp connect claude` names it in Claude Code's
  settings.
- **Only `api.anthropic.com` is opened.** A CONNECT to it on port 443 is
  answered with a certificate from aipp's own authority; every other host
  (MCP servers, telemetry, other APIs) is tunnelled as opaque bytes, unread.
- **Only `POST /v1/messages` and `POST /v1/messages/count_tokens`** (exact
  paths, any query string) go to the gateway. Everything else on
  `api.anthropic.com` (OAuth, profile, bootstrap, Remote Control sessions,
  upgrades) is relayed to Anthropic unchanged, except that aipp's own
  `x-aipp-*` headers and the proxy credential are removed.
- **The authority is name-constrained** (RFC 5280 `nameConstraints`, critical,
  permitted `DNS:api.anthropic.com`). A certificate it signs for any other
  name fails verification in OpenSSL and Node ("permitted subtree
  violation"), so its key cannot be used to intercept anything else. It is
  trusted only by Claude Code, through `NODE_EXTRA_CA_CERTS`, never by the
  operating system store. ECDSA P-256 / SHA-256; the authority lasts ten
  years, server certificates 30 days and are made in memory.
- **The proxy requires a token.** Claude Code sends it as Basic auth
  (`http://aipp:<token>@127.0.0.1:4101`); a missing or wrong token gets 407,
  compared in constant time. This keeps other local programs from using the
  proxy, and with it the gateway and the authority, without the token.
- **Secrets on disk:** `<aipp home>/proxy/ca.key` and `token` are created
  empty, restricted to the current user (`icacls /inheritance:r /grant:r` on
  Windows, mode 0600 elsewhere), then written. The token also lives in
  Claude Code's settings file, which is the user's own (at project scope,
  `.claude/settings.local.json`, which Claude Code keeps out of git).
  `connect-state.json` stores only a SHA-256 of what was written.
- **No new dependency.** Certificates are built with a small DER encoder over
  `node:crypto`. Rejected: `node-forge` (large, a history of signature
  verification CVEs), `@peculiar/x509` (a tree of ASN.1 schema packages plus
  `tsyringe` and `reflect-metadata` for one feature), and the `openssl` CLI (not present on stock Windows).
- `aipp connect claude --base-url` keeps the old mode for anyone who does not
  want a proxy; `proxy.enabled: false` turns the proxy off.

## Consequences

- Remote Control works while aipp routes, records and budgets Claude Code's
  model requests. Model routing is unchanged: the gateway sees the same
  `/v1/messages` requests it saw with a base URL.
- A subscription login passes through as before (D-012): the proxy hands the
  OAuth bearer to the gateway, which forwards it to Anthropic.
- The gateway's access token (D-011) is added by the proxy itself when
  `server.accessToken` is set, so a LAN-bound gateway no longer stops
  `aipp connect claude`, and the token is never written into Claude Code's
  settings.
- aipp now holds a private key that Claude Code trusts for
  `api.anthropic.com`. Whoever can read `ca.key` as the user can already read
  Claude Code's own OAuth credential, so the boundary does not move; the name
  constraint limits a leaked key to that one host, and `aipp proxy init
--rotate` replaces it.
- If the gateway is down, Claude Code's model requests fail with an
  Anthropic-shaped 502 instead of reaching Anthropic directly. `aipp
disconnect claude` is the way back.
- `ANTHROPIC_CUSTOM_HEADERS` (the per-project `x-aipp-project` header) is
  kept in proxy mode; whether it affects Remote Control is not documented by
  Anthropic and is to be confirmed in use.

## Implementation (Task 82)

- `src/proxy/certs.ts` (authority and server certificates), `state.ts` (files,
  token, permissions), `server.ts` (the proxy).
- `src/runtime/composition.ts` starts and stops it with the gateway.
- `src/ops/connect/index.ts` `connectClaudeProxy` / `disconnectClaudeProxy`;
  CLI `aipp connect claude [--project] [--base-url]`, `aipp proxy init
[--rotate]`, `aipp proxy status`.
- See [docs/remote-control.md](../../remote-control.md).
