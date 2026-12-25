# Claude Code through the aipp proxy (Remote Control stays on)

`aipp connect claude` routes Claude Code through aipp **without** changing its
API endpoint, so Claude Code's Remote Control (driving a local session from
claude.ai or the Claude app) keeps working. Claude Code talks to
`api.anthropic.com` as usual, through a small HTTPS proxy that aipp runs on
`127.0.0.1:4101`; the proxy hands Claude Code's model requests to the gateway
and passes everything else to Anthropic untouched. The decision and its
trade-offs are recorded in
[D-022](architecture/decisions/D-022-claude-proxy.md).

## Set up

```bash
aipp start                       # or: aipp service install
aipp connect claude              # user scope: ~/.claude/settings.json
aipp connect claude --project    # this repository: .claude/settings.local.json
```

The gateway starts the proxy with itself and, on its first start, creates the
proxy's certificate authority and token in `<aipp home>/proxy/`. Nothing
trusts that authority until `connect` names it in Claude Code's settings.
Only a gateway that was already running when you upgraded aipp, or after
`aipp proxy init --rotate`, needs one restart (stop and start `aipp start`;
with the service, stop the gateway process and the supervisor starts it again
within a minute). `connect` says so when the proxy is not answering.

Then start a new Claude Code session. Running sessions keep the connection
they started with. Check with:

```bash
aipp connect --status   # claude (user): proxy http://aipp:***@127.0.0.1:4101 (Remote Control available)
aipp proxy status       # enabled, initialized, port 4101 answering
```

and in Claude Code, `/remote-control` (or `/rc`) is available again.

To stop using aipp: `aipp disconnect claude` (add `--project` for the project
scope). It removes exactly the keys aipp wrote and puts back any value that was
there before.

## What `connect` writes

In the `env` block of Claude Code's settings:

| Key                        | Value                                    | Why                                                                                                                                                    |
| -------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HTTPS_PROXY`              | `http://aipp:<token>@127.0.0.1:4101`     | Sends Claude Code's HTTPS traffic through the proxy, with the proxy token as Basic auth                                                                |
| `NODE_EXTRA_CA_CERTS`      | `<aipp home>/proxy/ca.pem`               | Lets Claude Code trust aipp's certificate for `api.anthropic.com` (this process only, not the OS)                                                      |
| `NO_PROXY`                 | `localhost,127.0.0.1,::1`                | Local MCP servers and the gateway itself are reached directly                                                                                          |
| `ANTHROPIC_CUSTOM_HEADERS` | `x-aipp-project: <folder>` (`--project`) | The per-project data-region header ([eligibility.md](eligibility.md#data-regions-per-project)); removed by the proxy before anything goes to Anthropic |

The project scope uses `.claude/settings.local.json`, not `settings.json`,
because the token must not be committed; Claude Code keeps
`settings.local.json` out of git. A base-URL connection to the same scope is
undone first, and `connect` warns about any `ANTHROPIC_BASE_URL` it did not
write, because that alone switches Remote Control off.

`connect-state.json` in the aipp home records the previous value of each key
and only a SHA-256 of what aipp wrote, never the token. If you change one of
these keys yourself after connecting, `disconnect` leaves it alone and says so.

## What the proxy does

```
Claude Code ──CONNECT api.anthropic.com:443──▶ aipp proxy :4101
                                                 │ TLS with aipp's certificate
                                                 ├─ POST /v1/messages              ─▶ gateway :4100 ─▶ routing, budget, usage
                                                 ├─ POST /v1/messages/count_tokens ─▶ gateway :4100
                                                 └─ everything else (OAuth, profile, Remote Control, upgrades) ─▶ api.anthropic.com, unchanged
Claude Code ──CONNECT any other host──────────▶ tunnelled as raw bytes, never opened
```

- Only `api.anthropic.com` is opened, and only the two exact model paths go to
  the gateway. The gateway's own `/api/*` (the dashboard) is never reachable
  this way: Anthropic's `/api/oauth/*` and similar go to Anthropic.
- A subscription login passes through as with a base URL
  ([D-012](architecture/decisions/D-012-subscription-passthrough.md)): the
  OAuth bearer reaches the gateway, which forwards it to Anthropic.
- If `server.accessToken` is set, the proxy adds it as `x-aipp-token` on the
  way to the gateway, so a LAN-bound gateway needs no token in Claude Code's
  settings.
- Requests relayed to Anthropic lose the proxy credential and any `x-aipp-*`
  header; nothing else is changed. WebSocket and other upgrades are spliced
  through byte for byte.
- Claude Code passes its settings `env` to every process it starts, so
  `git`, `npm`, `curl` and other tools run from a Claude Code session also go
  through the proxy. Their hosts are tunnelled unread; only
  `api.anthropic.com` is opened. Tools that probe a proxy without
  credentials first (libcurl, so git) get a 407 that closes the connection,
  and retry with the token on a new one.
- The proxy keeps no request log of its own; the gateway records model
  requests as it always does. Its diagnostic hook, used by the tests, carries
  method, path, status and host only, never headers or bodies.

## Security model

| Concern                                   | Answer                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who can use the proxy?                    | Only a client that sends the token. Without it, or with a wrong one, the proxy answers 407 (constant-time comparison) and opens nothing. It listens on loopback only; a non-loopback `proxy.host` is refused at startup.                                                                                                                                                                                         |
| What can aipp's certificate authority do? | Vouch for `api.anthropic.com` and nothing else. It carries a critical name constraint; a certificate it signs for any other name fails verification ("permitted subtree violation"), and one for any IP address does too ("excluded subtree violation"; authorities created before Task 94 lack the IP rule until `aipp proxy init --rotate`). It is trusted only by Claude Code, through `NODE_EXTRA_CA_CERTS`. |
| Where are the secrets?                    | `<aipp home>/proxy/ca.key` and `token`, restricted to your user (Windows: inheritance removed, one grant to you; elsewhere mode 0600), and the token in Claude Code's own settings file.                                                                                                                                                                                                                         |
| What if the key leaks?                    | Whoever reads it as your user can already read Claude Code's own login. Rotate with `aipp proxy init --rotate`, restart the gateway, then run `aipp connect claude` again for each scope.                                                                                                                                                                                                                         |
| What does aipp read?                      | Model requests and responses on the two gateway paths, as with a base URL. Other Anthropic traffic is decrypted and re-encrypted but not stored or logged; other hosts are not decrypted at all.                                                                                                                                                                                                                 |
| How long do certificates live?            | The authority 10 years; the server certificate for `api.anthropic.com` 30 days. A running proxy issues a fresh server certificate 7 days before the old one expires, so a gateway that runs for months keeps working.                                                                                                                                                                                            |
| What happens on cancel?                   | When Claude Code hangs up mid-response (Esc), the proxy drops its request to the gateway, which aborts the call to Anthropic and records it as cancelled.                                                                                                                                                                                                                                                        |
| Can the proxy reach my local network?     | Any local process that holds the token can tunnel to any host, exactly as it could without the proxy. The proxy listens on loopback only, so it gives nobody new reach. If it ever listens elsewhere, tunnels to private and loopback addresses are refused with 403.                                                                                                                                            |

## Configuration

```json
{
  "proxy": { "enabled": true, "host": "127.0.0.1", "port": 4101 }
}
```

| Field     | Default     | Meaning                                                                             |
| --------- | ----------- | ----------------------------------------------------------------------------------- |
| `enabled` | `true`      | Start the proxy with the gateway. Creates its authority and token on first start.   |
| `host`    | `127.0.0.1` | Loopback only (`127.0.0.1`, `::1`, `localhost`); anything else keeps the proxy off. |
| `port`    | `4101`      | Change it, then run `aipp connect claude` again so Claude Code gets the new URL.    |

`proxy.enabled: false` turns it off; `aipp connect claude` then falls back to
the base-URL mode.

## Commands

| Command                                      | Does                                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `aipp connect claude [--project]`            | Proxy mode (default). Creates the authority and token if missing.                              |
| `aipp connect claude [--project] --base-url` | The older mode: `ANTHROPIC_BASE_URL`. Remote Control is off in this mode.                      |
| `aipp disconnect claude [--project]`         | Undoes whichever mode aipp set.                                                                |
| `aipp connect --status`                      | Shows each scope's mode, with the token hidden.                                                |
| `aipp proxy init [--rotate]`                 | Creates the authority and token, or replaces both.                                             |
| `aipp proxy status`                          | Config, whether it is initialized and answering, the authority's expiry, the intercepted host. |

## Troubleshooting

| Symptom                                                                              | Cause and fix                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API Error: Couldn't connect through your proxy (ERR_PROXY_TUNNEL)`                  | The token in the settings does not match the proxy's: after `proxy init --rotate`, restart the gateway, then run `aipp connect claude` again.                                                                                                          |
| Connection refused on `127.0.0.1:4101`                                               | The proxy is not running: the gateway is down, is older than this version, or `proxy.enabled` is false. `aipp proxy status` says which.                                                                                                              |
| A certificate verification error for `api.anthropic.com`                             | `NODE_EXTRA_CA_CERTS` is missing or points at an old `ca.pem`: run `aipp connect claude` again. The variable is read only when Claude Code starts.                                                                                                   |
| Model requests fail with `api_error` "aipp proxy: the aipp gateway is not answering" | The proxy is up but the gateway is not answering on `server.port`.                                                                                                                                                                                   |
| `/remote-control` is still missing                                                   | Something else disables it: `ANTHROPIC_BASE_URL` in any settings file (`aipp connect --status` shows it), `ANTHROPIC_API_KEY`, `apiKeyHelper`, or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. Also check you are signed in with a claude.ai account. |
| `git push` in a Claude Code session fails with `Proxy CONNECT aborted`               | An aipp older than this fix closed the connection after its 407 without saying so; update and restart the gateway.                                                                                                                                   |
| A corporate proxy is already in `HTTPS_PROXY`                                        | aipp's proxy does not chain to another proxy. `connect` keeps your value as the one `disconnect` restores; use `--base-url` on such a network.                                                                                                       |
