# Remote Control while routing through aipp

The owner wants Claude Code's Remote Control and aipp's routing in the same
session. Today they exclude each other: Claude Code turns Remote Control off
when `ANTHROPIC_BASE_URL` points anywhere other than `api.anthropic.com`,
and that variable is how `aipp connect claude` routes Claude Code.

## What the Claude Code docs say

Source: code.claude.com/docs, the remote-control, network-config,
llm-gateway-connect and env-vars pages, read 2026-12-15.

Remote Control is unavailable when any of these hold:

- `ANTHROPIC_BASE_URL` points at a host other than `api.anthropic.com`;
- Claude Code runs on Bedrock, Vertex or Foundry;
- `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or an `apiKeyHelper` is active;
- the user signs in through an enterprise apps gateway;
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or
  `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` is set.

**An HTTPS proxy is not on that list.** The network-config page supports
`HTTPS_PROXY` and `NO_PROXY`, and says TLS-inspecting proxies work once
their certificate authority is trusted, through `NODE_EXTRA_CA_CERTS` or
the OS trust store.

## Options

- **A. aipp as an HTTPS proxy that opens only `api.anthropic.com`.**
  Claude Code keeps its default endpoint and gets `HTTPS_PROXY` plus a
  certificate authority that aipp generates. aipp decrypts only
  `api.anthropic.com` connections, sends `/v1/messages` through its normal
  pipeline, passes every other path through unchanged, and tunnels all
  other hosts without opening them. Remote Control stays available because
  no disabling condition applies.
- **B. Two kinds of session.** Normal sessions go through aipp; a
  `claude-rc` launcher starts sessions direct, with Remote Control.
  Simple, but Remote Control sessions are neither routed nor seen by aipp.
- **C. OpenTelemetry only.** Claude Code exports usage, and with
  `OTEL_LOG_RAW_API_BODIES` full request and response bodies, to aipp.
  aipp sees everything but routes nothing: no overflow, no budget block.
- **D. Point `api.anthropic.com` at 127.0.0.1 in the hosts file.**
  Rejected: needs admin rights, affects every program on the machine, and
  aipp's own calls to Anthropic would loop back to itself.

**Recommendation: A.** It is the only option that keeps both Remote
Control and aipp's routing, budget and history, and it uses a mechanism
the docs support for company networks. B is the fallback if A
misbehaves.

## Spike, 2026-12-15 (evidence)

A throwaway proxy (`HTTPS_PROXY=http://127.0.0.1:4199`) used a test
certificate authority restricted to `api.anthropic.com` by an X.509 name
constraint, given to Claude Code through `NODE_EXTRA_CA_CERTS`. One run of
`claude -p`:

- The native Windows build (2.1.347) used the proxy and trusted the
  certificate authority. No TLS errors.
- With no base URL set, the proxy saw and forwarded `POST /v1/messages`
  (200), the reply reached Claude Code, and the subscription login worked
  (`/api/oauth/profile` 200).
- Other hosts (`mcp-proxy.anthropic.com`, the Datadog log intake, MCP
  servers) went through a plain tunnel, unopened.
- Not yet checked: Remote Control itself in an interactive session (the
  owner's test), and whether it uses a WebSocket upgrade. The spike now
  passes upgrades through raw.

### Owner check and proxy token, 2026-12-15

- The owner started an interactive `claude` through the spike proxy:
  **Remote Control worked.**
- The proxy then required a token, sent as Basic proxy authentication
  (`HTTPS_PROXY=http://aipp:<token>@127.0.0.1:4199`), compared in constant
  time:
  - with the token, `claude -p` answered and the proxy saw
    `POST /v1/messages` (200);
  - without it, every CONNECT got 407 and nothing was opened, and Claude
    Code stopped with "Couldn't connect through your proxy (ERR_PROXY_TUNNEL)
    ... check its credentials";
  - the token never appeared in the proxy log.
- A connection reset on a refused socket crashed the first token version.
  The build must handle errors on every client socket.

## Risks and how A handles them

- **The certificate authority key.** Anyone holding it could impersonate
  `api.anthropic.com` to this machine. Mitigations:
  - a name constraint makes the certificate authority unable to sign for
    any other host;
  - one key generated per machine, stored with a user-only ACL next to
    `secrets.env`;
  - trusted only through `NODE_EXTRA_CA_CERTS` in Claude Code's settings,
    never installed in the Windows store, so no other program trusts it.
- **Breaking Claude Code.** Every path except `/v1/messages` is passed
  through byte for byte, including streaming responses and upgrades. If
  aipp is down, Claude Code fails like it does today with
  `ANTHROPIC_BASE_URL`. `aipp disconnect claude` removes the two variables.
- **Anthropic's terms.** These are the same as today's subscription
  pass-through (D-012): the OAuth token reaches Anthropic unchanged, and
  aipp neither stores nor logs it.
- **The proxy port.** It listens on 127.0.0.1 only and refuses every
  CONNECT without the proxy token (407). The token is a random 192-bit
  value generated by `aipp proxy init`. It is stored in the user-only
  secrets file, and `aipp connect claude --proxy` writes it into Claude
  Code's `HTTPS_PROXY`. Anything running as the same Windows user can read
  that setting, just as it can read Claude Code's own login. The token
  keeps out other users' processes, other programs that read the system's
  proxy settings, and anything that only knows the port.

## Build plan (Task 82)

1. A `proxy` server in aipp, off by default, on its own port: CONNECT
   handling, interception of `api.anthropic.com` only, tunnels for other
   hosts.
2. Requests opened from the intercepted connection go to the existing
   Messages handler; everything else is relayed unchanged.
3. Certificate authority generation in `aipp proxy init`, with the name
   constraint, the user-only ACL and short-lived leaf certificates.
4. A new connect mode, `aipp connect claude --proxy`, which writes
   `HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS` instead of `ANTHROPIC_BASE_URL`.
5. Tests: CONNECT routing, the name constraint, pass-through of non-Messages
   paths, and upgrades. Then a live check of Remote Control.

## Outcome, 2026-12-15

Built as Task 82 and recorded as
[D-022](../architecture/decisions/D-022-claude-proxy.md); the user guide is
[remote-control.md](../remote-control.md). Differences from the plan above:

- The proxy is **on by default** (owner: "why not enable the proxy by
  default?"). The gateway creates its authority and token on its first start,
  so the first `connect` needs no restart, and `connect claude` uses it
  unless `--base-url` is given.
- Project scope writes `.claude/settings.local.json`, not `settings.json`,
  because the value carries the proxy token.
- The proxy adds the gateway token (`server.accessToken`) itself, so a
  LAN-bound gateway no longer blocks `connect claude`.
- `connect-state.json` keeps a SHA-256 per written key, never the token.
- Fixed on the way: a second `connect` (base-URL mode) recorded aipp's own
  URL as the value to restore, which is why `disconnect` once put the gateway
  URL back.
- Still to confirm in use: Remote Control with `ANTHROPIC_CUSTOM_HEADERS`
  present (project scope), which Anthropic does not document.
