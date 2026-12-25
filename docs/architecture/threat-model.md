# Threat model

Epic AIPP-12 (security and privacy hardening). This document records the threats
aiproviderproxy defends against, the controls in place, and the tests that
demonstrate them. The gateway runs locally by default (bound to `127.0.0.1`) and
sits between local AI agents and upstream providers.

## Trust boundaries

- **Local client → gateway.** On loopback, any local process can call the
  gateway. When bound to a non-loopback host, an access token is required
  (FR-AUTH-012).
- **Gateway → upstream provider.** The gateway sends provider credentials to a
  configured base URL. That URL is a trusted destination only after SSRF
  validation.
- **Upstream provider → gateway.** Upstream responses are untrusted input.
- **Gateway → Tokemetry (optional).** Only content-free usage metadata is
  exported, to the single configured Tokemetry endpoint.

## Threats and controls

### 1. Malicious or malformed upstream responses

Threat: a compromised or buggy upstream returns oversized SSE events, malformed
JSON, or deeply nested structures to crash or hang the gateway.

Controls:

- The SSE parsers tolerate arbitrary input: unknown events, empty data, truncated
  blocks, and non-JSON payloads are handled without throwing (fuzz-tested in
  `test/security/security-suite.test.ts`).
- Response bodies are parsed defensively (`try/catch` around `JSON.parse`), and a
  failed parse degrades to a raw-string body rather than an exception.
- No subsystem sink can block or fail the request path (bounded, failure-isolated
  queues).

### 2. Request-side denial of service

Threat: a hostile local client sends an enormous body or pathologically nested
JSON to exhaust memory or stack.

Controls:

- Every POST body is checked against a size limit (`MAX_REQUEST_BYTES`, 10 MiB)
  and a JSON nesting-depth limit (`MAX_JSON_DEPTH`, 64) **before any parse**;
  violations are rejected with a client error (NFR-SEC-008). Both limits are
  configurable via `GatewayDeps.limits`.
- The listener enforces the size limit **while the body streams in** (Task 27):
  a declared `Content-Length` above the cap, or the first chunk that crosses it,
  is answered with `413`. The rest of the upload is discarded, never buffered,
  and if it is still streaming one second later the socket is destroyed
  (lingering close, so the client can read the 413 before the connection
  drops). Chunks are kept as bytes and decoded once, so
  a multi-byte UTF-8 character split across TCP chunks is not corrupted.

### 3. Hostile local-network clients (token-exposed deployment)

Threat: when the gateway is bound to a non-loopback address, a network attacker
attempts to reach management, dashboard, or memory endpoints.

Controls:

- Startup refuses a non-loopback host without an access token (FR-AUTH-012).
- Management, dashboard, and memory endpoints require loopback or a matching
  access token, compared in constant time (`timingSafeEqualStr`).
- Inference endpoints (every `POST /v1/*`) apply the same rule (Task 26,
  amended FR-AUTH-012): off loopback, a request without the token gets a
  surface-shaped `401 authentication_error` and nothing is sent upstream. The
  token is accepted in `x-aipp-token`, as an `Authorization: Bearer` value, or
  as `x-api-key`.
- `GET /v1/models` applies it too (owner decision, Task 26.2): the static list
  is not secret but would fingerprint the gateway to a network scanner. Only
  `GET /health` answers off loopback without the token.
- The gateway token never reaches a provider: `x-aipp-token` is always dropped,
  and an `Authorization` or `x-api-key` value equal to the token is dropped
  before dispatch, so the configured provider key is used instead. A client's
  own provider credential (for example a Claude subscription token) is not the
  gateway token and still passes through.
- `server.accessToken` should be a credential reference (`{"type":"env"}` or
  `{"type":"file"}`), resolved once at startup; a reference that resolves to
  nothing on a non-loopback host refuses to start. Inline tokens still load but
  log a deprecation warning.

### 3a. Web pages in the owner's browser (loopback deployment)

A loopback-bound gateway needs no token, and a page open in the owner's
browser is a local caller. Two attacks follow.

- **Cross-site request.** A page sends a "simple" POST (no CORS preflight) to
  `/v1/messages`, `/v1/chat/completions` or `/api/council`. It cannot read
  the answer, but the request would spend the configured provider keys.
- **DNS rebinding.** A public hostname is re-pointed at `127.0.0.1`, which
  makes the page same-origin with the gateway. It could then read
  `/api/runs`, which holds logged prompts and responses.

Controls (Task 93, `src/gateway/request-guard.ts`), applied at the socket
before any body is read:

- On a loopback bind the `Host` header must name `127.0.0.1`, `localhost`,
  `::1`, the configured `server.host` or an entry of `server.allowedHosts`.
  A rebinding request carries the attacker's hostname and gets 403.
- A request with an `Origin` header is refused with 403 unless the origin is
  the gateway's own or listed in `server.allowedOrigins`. Browsers attach
  `Origin` to every cross-site POST; command-line clients and SDKs send none.
- POST requests must send `content-type: application/json`
  (`server.requireJsonContentType`), a type a cross-site form or no-cors fetch
  cannot send. Others get 415.
- The dashboard page escapes every value it displays and is served with a
  Content-Security-Policy that allows only its inline script and style and
  connections to the gateway itself, and forbids framing.

`/health` and `/healthz` are exempt; they return nothing private.

- A request that another site's page causes without an `Origin` (an image or
  script tag) is refused by its `Sec-Fetch-Site` header (Task 142). The page
  could not read the answer, but could make the gateway build it.

Residual risk: any local process can still use a loopback gateway without
identifying itself. Per-tool local keys (Task 122) close that for the routes
that spend money, in `required` mode. The dashboard API stays open to every
local user and program for figures and model names. Logged prompts and answers
are not: they need the content key, which only the owner can read (Task 142,
[content-logging.md](../content-logging.md)).

### 4. SSRF via outbound URLs (providers, Tokemetry, alert webhook)

Threat: a configured URL points the gateway (and its credentials) at an
internal service — cloud metadata (169.254.169.254), localhost, or an RFC-1918
address — either directly, through a public-looking hostname that resolves to
a private address, through a DNS answer that changes after validation (DNS
rebinding), or through an upstream redirect.

Controls:

- Config load: provider base URLs, `alerts.webhookUrl` and
  `integrations.tokemetry.baseUrl` require https, no embedded credentials and
  no non-http(s) schemes; a host that is private by spelling needs an explicit
  opt-in (`providers.<id>.allowPrivateNetwork`,
  `alerts.webhookAllowPrivateNetwork`,
  `integrations.tokemetry.allowPrivateNetwork`) (NFR-SEC-003/004). The check
  sees through decimal, octal and hex IPv4 and IPv4-mapped IPv6 spellings.
- Connect time (Task 30, `src/net/egress.ts`): every outbound call goes through
  one undici Agent whose connector refuses private, loopback, link-local,
  CGNAT, multicast and reserved addresses, including IPv4 embedded in IPv6.
  The IPv6 tunnelling and translation ranges (6to4 `2002::/16`, Teredo
  `2001::/32`, local NAT64 `64:ff9b:1::/48`, IPv4-translated
  `::ffff:0:0:0/96`) and deprecated site-local `fec0::/10` are refused whole
  (Task 54.9). A
  hostname is resolved by a guarded lookup that rejects the whole answer if any
  address is private, and the socket connects to the address that was
  validated, so there is no second resolution to rebind.
- The only exceptions are exact origins (host and port) that are private by
  spelling and were configured: Ollama's loopback default and the opted-in
  URLs above. A public hostname is never an exception.
- Redirects are never followed; an upstream 3xx becomes a 502 and its
  `Location` is not relayed.

### 5. Credential and content leakage

Threat: secrets or private prompt/response content leak into logs, error
responses, the DLQ, or telemetry.

Controls:

- A central redaction module drops values under sensitive keys and masks
  credential-shaped substrings; DLQ error records are redacted before storage
  (FR-AUTH-004). A source guard test fails if new code stringifies a
  config/headers/credential object directly.
- Canonical usage events are content-free by construction; prompt/response
  content lives only in the local history log, gated by `contentLog` and stored
  owner-only.
- Client-facing error responses carry generic messages, never the upstream body.
- Request/response headers are allowlisted in both directions.

### 6. Unwanted egress (phone-home)

Threat: residual first-party phone-home behavior sends data off the machine.

Controls:

- An egress-allowlist harness intercepts all outbound calls while exercising the
  subsystems and fails on any hostname outside the configured provider base URLs
  plus the Tokemetry endpoint (NFR-SEC-009). It intercepts both the global fetch
  and the egress seam first-party code uses; meta-tests prove the guard flags a
  rogue call through either.

### 6a. Response replay across accounts

Threat: the local response cache replays a response produced for one account,
beta feature set or sampling setting to a different request.

Controls (Task 29, OD-4):

- The response cache is off by default; coding-agent turns almost never repeat
  exactly, so the benefit is near zero while a wrong replay is costly.
- When enabled, the key covers the canonical body (including `thinking`,
  `metadata` and `stream`) plus the request scope: a one-way fingerprint of the
  upstream credential (the client's own credential, or the configured
  provider/account), and the `anthropic-beta` and `anthropic-version` headers.
- Only an explicit `temperature: 0` counts as deterministic; an unset
  temperature (provider default, usually 1) is cached only with the opt-in
  `cache.unsetTemperatureIsDeterministic`.
- Provider prompt caching is unrelated and unaffected.

### 7. Disk exhaustion

Threat: unbounded local state files (history, cache, logs) fill the disk.

Controls:

- The history log is pruned to a retention window and entry cap on startup; the
  response cache enforces a size budget with eviction; the outbox and alert store
  prune old rows. The state directory and all private files in it are
  restricted to the current user, on Windows through the access-control list
  (Task 95; `chmod` alone does nothing there).

## Supply chain

- `npm audit` and `trivy fs` are run in the quality gate; the epic requires no
  HIGH/CRITICAL findings (both report 0 at sign-off).

## Follow-up actions

- None open at sign-off. Any new external dependency or new egress destination
  must extend the egress allowlist and be reflected here.
