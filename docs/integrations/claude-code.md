# Using aiproviderproxy with Claude Code

The gateway exposes an Anthropic Messages surface at `POST /v1/messages` (plus
`POST /v1/messages/count_tokens` and `GET /health`). Claude Code reaches it in
one of two ways:

| Mode                | Set up with                      | Remote Control | How                                                                                                                         |
| ------------------- | -------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Proxy** (default) | `aipp connect claude`            | available      | `HTTPS_PROXY` to aipp's local proxy, which passes `/v1/messages` to the gateway ([remote-control.md](../remote-control.md)) |
| **Base URL**        | `aipp connect claude --base-url` | off            | `ANTHROPIC_BASE_URL` set to the gateway                                                                                     |

Claude Code switches Remote Control off whenever `ANTHROPIC_BASE_URL` points
anywhere but Anthropic, which is why proxy mode is the default
([D-022](../architecture/decisions/D-022-claude-proxy.md)). Both modes send the
gateway the same requests, so everything below applies to both. For a quick
one-off session without changing settings:

```bash
aipp start                       # listens on http://127.0.0.1:4100 by default
ANTHROPIC_BASE_URL=http://127.0.0.1:4100 claude
```

`aipp disconnect claude` undoes either mode; see [connect.md](../connect.md).

- **Anthropic models** (`claude-*`) take the fast path: the request and response
  are forwarded verbatim, so behavior is identical to talking to the Anthropic
  API directly.
- **Routed models** (e.g. an OpenAI or GLM/`glm-*` model, when configured) are
  translated to and from the Anthropic Messages shape.

### Reaching a gateway on another machine

(Base-URL mode. In proxy mode the gateway runs on this machine and the proxy
adds the gateway token itself.)

When the gateway is bound to a non-loopback host it requires its access token
on every request. Send it in the `x-aipp-token` header so Claude Code keeps its
own login (including a subscription login) for the upstream:

```bash
ANTHROPIC_BASE_URL=http://jetson.local:4100 \
ANTHROPIC_CUSTOM_HEADERS="x-aipp-token: $AIPP_ACCESS_TOKEN" \
claude
```

Alternatively set `ANTHROPIC_API_KEY` to the gateway token; the gateway accepts
it, strips it, and uses its configured Anthropic key instead. The gateway token
is never forwarded to Anthropic either way.

## Status line (Task 116)

Claude Code can show the output of a command in its status line.
`aipp statusline` prints one line for that:

```text
aipp 5h 40% (resets 3h 12m) | 7d 82% (out in ~1d 12h) | -> claude-opus-5-5 | overflow $1.20/$60.00 mo
```

| Part                      | Meaning                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------- |
| `5h 40% (resets 3h 12m)`  | A subscription window: how much is used and when it resets.                                          |
| `7d 82% (out in ~1d 12h)` | A window that is projected to be used up before it resets, and in about how long.                     |
| `-> claude-opus-5-5`      | The model the gateway sent the newest request to (`provider/model` when it is not the plan's own).   |
| `overflow $1.20/$60.00 mo` | Overflow spend this month against `routing.dynamic.overflowMonthlyUsd`. Shown once overflow has run. |

To use it, add this to Claude Code's `settings.json` (`~/.claude/settings.json`
for every project):

```json
{
  "statusLine": {
    "type": "command",
    "command": "aipp statusline"
  }
}
```

What to know:

- It reads three files in aipp's data directory and nothing else. It does
  not talk to the gateway or the network, changes nothing, and works while
  the gateway is stopped (it then shows the last readings).
- It always prints exactly one line and exits 0. Without a reading it
  prints `aipp windows: no reading`; a part it cannot read is left out.
- It takes about 0.1 s more than starting Node.js itself (measured on
  Windows: 0.29 s in all, against 0.20 s for an empty Node.js program).
  The rest of the CLI is not loaded for this command.
- The windows are those of the Claude subscription. `--provider openai`
  shows the ChatGPT plan's windows instead, for a status line in another
  tool.
- The model is that of the newest request through the gateway, from any
  session, not necessarily the session the status line belongs to.
- The overflow figure is for the calendar month, because that is how the
  cap is set and how spend is recorded; there is no daily figure.
- A window whose reset time has passed since it was last read is left out
  until the next response brings a new reading.

The forecast behind "out in" is described in
[subscription-windows.md](../subscription-windows.md#forecast-task-116).

## Automated acceptance (CI)

The epic acceptance suite runs in CI and requires no credentials:

- `test/gateway/corpus-acceptance.test.ts` drives the full non-streaming
  Anthropic fixture corpus (plain text, system blocks, tools + tool results,
  extended thinking, prompt caching, 4xx errors, count_tokens) through the
  gateway. For the fast path it asserts the client sees the upstream Messages
  body byte-for-byte — this is the parity check against the legacy proxy, which
  also forwarded verbatim.
- `test/protocols/anthropic/stream-encoder.test.ts` validates the streaming SSE
  encoder (message/content-block/message-delta ordering, tool JSON deltas,
  thinking, ping) against golden transcripts.
- `test/gateway/server.test.ts` covers the translated OpenAI path, error
  mapping, tool authorization, count_tokens, and client-disconnect cancellation.

## Manual smoke tests (real credentials required)

These require live provider credentials and Claude Code, so they are run by hand.
Record the date, gateway version, and outcome of each run below.

Prerequisites:

- A configured `~/.aiproviderproxy/config.json` with a working Anthropic
  credential (env or file reference), and — for the translated case — a working
  OpenAI (or GLM) credential.
- `aipp start` running in a separate terminal.

Checklist:

- [ ] **Proxy mode and Remote Control** — `aipp connect claude`, restart the
      gateway, start `claude`: `/remote-control` is offered, a prompt is
      answered, and the gateway's dashboard shows the request.
- [ ] **Health** — `curl -s http://127.0.0.1:4100/health` returns
      `{"status":"ok",...}`.
- [ ] **Anthropic fast path, plain chat** — with
      `ANTHROPIC_BASE_URL=http://127.0.0.1:4100`, start `claude`, send a simple
      prompt, and confirm a normal reply. Confirm a usage event was recorded.
- [ ] **Anthropic fast path, tool use** — run a prompt that triggers a built-in
      tool (e.g. a file read); confirm the tool call round-trips and the final
      answer is correct.
- [ ] **Anthropic fast path, streaming** — confirm tokens stream incrementally
      (not delivered all at once), and the turn ends cleanly.
- [ ] **count_tokens** — confirm Claude Code's token accounting works (it calls
      `POST /v1/messages/count_tokens`); the gateway returns the Anthropic count.
- [ ] **Translated routed model with tool use** — configure a routed model
      (OpenAI or GLM) and repeat a tool-use prompt; confirm the request is
      translated, the tool call works, and the response renders correctly.
- [ ] **Client disconnect** — cancel a long generation (Ctrl-C in Claude Code)
      and confirm the gateway aborts the upstream request and records a
      `client_cancelled` outcome (no orphaned upstream stream).
- [ ] **Tool authorization** (experimental; only if `tools.enabled` is set) —
      with `tools.activePacks` set to a pack, confirm out-of-pack tools are
      stripped (`x-aipp-tools-denied` names them), and a request for
      only-denied tools returns `403 permission_error`. Claude Code's MCP
      and subagent tools are in no built-in pack; add a custom pack for the
      ones you use first.

### Run log

| Date        | Gateway version | Fast path | Translated | Notes                                |
| ----------- | --------------- | --------- | ---------- | ------------------------------------ |
| _(pending)_ |                 |           |            | Awaiting a run with live credentials |
