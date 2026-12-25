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
- **The client's key stays with the vendor of the model in the body** (Task 141).
  When the header names a model of another vendor, the configured key is used.
- **A local key keeps its own overrides.** Those kept for a session apply only to
  requests with the same key, and a model the key may not use is not kept
  (Task 142).
- **OpenRouter's own routing fields are refused** with HTTP 400 on
  `/v1/chat/completions`: `models`, `preset`, `provider.only` and
  `provider.order`. aipp could not check the models or the hosts they name. A
  preset in the model name (`...@preset/name`) has no known data region and is
  refused on every route. Configure fallbacks in aipp
  instead (Task 142).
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

## Routing presets

A preset is a named set of routing settings. One preset can be in force
at a time. Switching to another one does not edit the routing rules: the
settings as written stay in the file, and the preset is laid over them.

```json
{
  "routing": {
    "mode": "standard",
    "preset": "small",
    "presets": {
      "small": {
        "description": "everything to the small model",
        "mode": "cascade",
        "cascade": { "models": ["claude-haiku-4-5"] }
      },
      "no-retry": { "retry": { "maxRetries": 0 } }
    }
  }
}
```

### What a preset may set

`mode`, `complexity`, `classifier`, `cascade`, `crossProviderCascade`,
`retry`, `downgrade` and `cooldown`, plus a `description`. These decide
which model a request goes to and how failures are handled.

A preset cannot set the rules that protect data and money: `dynamic`
(and with it live overflow), `eligibility`, `contentUse`, `dataRegion`,
`continuation`, `requestOverrides`, `session` and `policy`. A preset that
names one of them is refused when the configuration is read. Switching a
preset can therefore never loosen those rules.

### A preset for one client

A [local key](local-keys.md#a-routing-preset-per-key) can name a preset for
its own requests (`aipp key create LABEL --preset NAME`).

### How a preset is applied

Each setting of the preset is laid over the setting of the same name:
objects are merged key by key, and anything else (a value, a list)
replaces what was there. In the example, `small` changes `mode` and
`cascade.models` and leaves every other cascade setting as written.

Every preset is checked when the configuration is read, in force or not:
the routing settings must be valid with it applied. A broken preset is an
error at start, not when someone switches to it.

### Switching

```bash
aipp preset list          # the presets; * marks the one in force
aipp preset show small    # what a preset sets
aipp preset use small     # put it in force
aipp preset clear         # back to the settings as written
```

`use` and `clear` write `routing.preset` in the configuration file. A
running gateway notices the change and applies it without a restart,
within about two polls of `server.configReload.pollSeconds`; with
`server.configReload.enabled` off it needs a restart, and the command
says so. Like `aipp content-log on`, the command rewrites the file with
every setting spelled out and keeps the previous file as `config.json.bak`.

Sessions that are already pinned to a model are re-routed after a switch:
a pin is valid only under the routing settings it was taken with.

`aipp policy explain` routes with the preset in force and names it:

```
routing preset: small
```

### Settings

| Field             | Default | Meaning                                                                    |
| ----------------- | ------- | -------------------------------------------------------------------------- |
| `routing.presets` | `{}`    | Presets by name. A name is letters, digits, `-` and `_`, up to 40 characters. |
| `routing.preset`  | unset   | The preset in force. It must be one of `routing.presets`.                  |

## Session classes (shadow mode)

A coding agent sends several kinds of request under one model name: the
main conversation, short background calls (titles, summaries), subagents,
and turns with a very long context. A route per class could send the
cheap kinds to a cheap model. Before anything is moved, aipp can record
what such routes would do.

**This is shadow mode only. No request is moved.** A live mode is Task
134 and waits for a review of what the shadow log shows.

```json
{
  "routing": {
    "sessionClasses": {
      "mode": "shadow",
      "routes": {
        "background": "claude-haiku-4-5",
        "longContext": "claude-opus-4-6"
      }
    }
  }
}
```

### The classes

Tested in this order; the first that fits is the class. Messages surface
only (`/v1/messages`).

| Class         | Recognised by                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------- |
| `probe`       | `max_tokens` of 1: a connection or quota check.                                                 |
| `background`  | No tools, and `max_tokens` at or under `backgroundMaxOutputTokens`.                              |
| `subagent`    | A system prompt block that starts with one of `subagentMarkers`.                                |
| `longContext` | The estimated input is at or over `longContextTokens`.                                          |
| `main`        | Everything else.                                                                                |

A route can be set for `background`, `subagent` and `longContext`.

Limits of the recognition, so the numbers are read correctly:

- The signs are structural. The model name is not used: a background
  call is known by its shape, not by being sent to a small model.
- The default subagent marker, `You are a Claude agent`, is the opening
  line the Claude Agent SDK gives its agents. Claude Code subagents carry
  it; so does any other program built on that SDK. A subagent whose
  prompt starts differently is counted as `main`.
- The input estimate is the gateway's own (characters, not a tokenizer).
- A session's main conversation is classed once, at its first such
  request. A session that starts short and grows past the threshold
  stays `main`.

On the owner's recorded traffic (2,983 requests with a logged body) the
defaults gave: 194 `background` (all sent to the small model by the
client, median answer 174 tokens), 73 `probe`, 101 `subagent`, and the
rest `main` or `longContext`.

### What is recorded

One line per session and class, at the first request of that class, in
`session-classes.jsonl` in the data directory: the class and why, the
model asked for, where the request went, whether it was on a
subscription, and the outcome:

| Outcome                | Meaning                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| `no-route`             | No route is configured for the class.                                                    |
| `same`                 | The class route is where the request went anyway.                                        |
| `would-move`           | A live mode would have sent it to the class route.                                       |
| `refused-subscription` | The route leaves the provider of a subscription request. A class route never does that. |
| `unknown-model`        | The route names a model the gateway does not know.                                       |

Requests without a session id are not recorded. No request content is
written. The log follows `logs.retentionDays` like the other logs.

### Reading it

```bash
aipp policy classes            # the last 14 days
aipp policy classes --days 30
```

```
Session classes, last 14 days (shadow: nothing was moved):
  background     41 sessions  38 would move; 3 already on the class route
         38  anthropic/claude-haiku-5-5 -> anthropic/claude-haiku-4-5
  main           44 sessions  44 no route configured
```

`aipp policy explain` names the class of the request it explains:

```
session class: background (no tools and at most 2000 output tokens); shadow: would move (anthropic/claude-haiku-4-5)
```

### Settings

| Field                                              | Default                      | Meaning                                                        |
| -------------------------------------------------- | ---------------------------- | -------------------------------------------------------------- |
| `routing.sessionClasses.mode`                      | `off`                        | `off` or `shadow`. There is no live mode yet.                  |
| `routing.sessionClasses.backgroundMaxOutputTokens` | `4096`                       | The largest `max_tokens` of a background call.                 |
| `routing.sessionClasses.subagentMarkers`           | `["You are a Claude agent"]` | Openings of a subagent's system prompt.                        |
| `routing.sessionClasses.longContextTokens`         | `200000`                     | Estimated input tokens from which a turn is long-context.      |
| `routing.sessionClasses.routes`                    | `{}`                         | A model for `background`, `subagent` and `longContext`.        |

A change to these settings needs a gateway restart.
