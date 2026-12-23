# Routing control per request and per session (Task 119)

Routing is decided by the configuration. This page is about the ways to
steer it from outside without editing the routing rules: override headers
on a request, named presets, and session classes.

## Request override headers

A caller can change how one request is routed by sending headers with it.

| Header                  | Value                  | Effect                                                                                 |
| ----------------------- | ---------------------- | -------------------------------------------------------------------------------------- |
| `x-aipp-model`          | a model name or alias  | Route to this model. The routing mode and the routing policy do not rewrite it.         |
| `x-aipp-cache`          | `bypass`               | Do not answer from the response cache and do not store the answer in it.               |
| `x-aipp-fallback`       | `off`                  | Try the first choice only. Its failure is returned instead of a fallback's answer.     |
| `x-aipp-dynamic`        | `shadow`               | Dynamic routing may observe the request but not move it (no live overflow).            |
| `x-aipp-override-scope` | `request` or `session` | `request` is the default. `session` keeps the headers for the rest of the session.     |

```bash
curl http://127.0.0.1:4100/v1/messages \
  -H 'content-type: application/json' \
  -H 'x-aipp-model: claude-haiku-4-5' \
  -H 'x-aipp-fallback: off' \
  -d '{"model":"claude-sonnet-4-5","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'
```

They work on `/v1/messages`, `/v1/responses` and `/v1/chat/completions`.

### What the caller is told

The response carries `x-aipp-overrides`, naming what was done:

```
x-aipp-overrides: model=claude-haiku-4-5, fallback=off; scope=request
```

A kind the settings do not allow is ignored and named as such
(`model=ignored`). A request without override headers has no such
response header.

A value that is not understood is refused with HTTP 400 before anything
is sent to a provider: an unknown model in `x-aipp-model`, `x-aipp-cache`
with anything but `bypass`, and so on. An override that silently did
nothing would be worse than a refused request.

### Rules

- **A subscription request stays with its provider.** With a Claude
  subscription token (or a ChatGPT login) on the request, `x-aipp-model`
  may name another model of the same provider. Naming a model of another
  provider is refused with HTTP 400: a header must not move subscription
  traffic onto an API key. Only the overflow rule does that.
- **A named model is not a session pin.** In the pinning modes
  (`complexity`, `auto`, `cascade`) a session keeps the model its first
  turn was routed to. A request with `x-aipp-model` is served by the named
  model; the session's pin is neither replaced by it nor taken from it.
- **Every other check still applies** to the named model: eligibility,
  content use, data region, provider limits, the budget, and the guard on
  provider-bound conversation state.
- **The headers are never sent upstream.** They are removed when the
  request arrives. The Codex pass-through drops every `x-aipp-` header as
  well.
- `x-aipp-fallback: off` removes the fallback models. Retries of the same
  model (`routing.retry`) still happen.

### For a whole session

A client that sends custom headers on every request needs nothing more:
with Claude Code, set them in `ANTHROPIC_CUSTOM_HEADERS`.

A client that cannot do that sends the headers once, with
`x-aipp-override-scope: session`. The gateway keeps them for the session
(by its session id header) and applies them to its later requests, for
as long as session pins live (`routing.session.ttlMinutes` after the last
use).

- Override headers on a later request replace the kept ones for that
  request only.
- `x-aipp-override-scope: session` with no override header clears what
  was kept.
- Without a session id header, `scope: session` is refused.
- What is kept is lost when the gateway restarts.

### Who may send them

Every caller that reaches routing has passed the gateway's authorization
rule: the gateway is bound to loopback, or the caller presented the
access token. The headers give such a caller nothing it does not have: it
can already ask for any model by name in the request body.

### Settings

| Field                              | Default                                    | Meaning                                            |
| ---------------------------------- | ------------------------------------------ | -------------------------------------------------- |
| `routing.requestOverrides.enabled` | `true`                                     | Honour override headers.                           |
| `routing.requestOverrides.allow`   | `["model", "cache", "fallback", "dynamic"]` | The kinds that are honoured; the others are ignored. |

A change takes effect without a restart.

### In `aipp policy explain`

`aipp policy explain` applies the headers given with `--header`, and
prints the overrides in force:

```bash
aipp policy explain claude-sonnet-4-5 --header x-aipp-model=claude-haiku-4-5
```
