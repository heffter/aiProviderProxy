# Dynamic routing (shadow mode)

Dynamic routing picks, for each new session, the cheapest model that is good
enough for the work (Task 68). It runs in **shadow mode** first: it records
where it would have sent each session and what that would have cost, and
moves nothing. You read the results with `aipp savings` and switch it on
later. Live mode is not built yet.

## How it decides

1. **Difficulty sets a quality floor.** The complexity classifier rates the
   session's request `simple`, `moderate` or `complex` (for an agent loop it
   rates the instruction that started the loop, not the tool results). That
   needs a `fast`, `strong` or `frontier` model respectively. Context the
   client injects into the user turn, such as Claude Code's
   `<system-reminder>` blocks carrying CLAUDE.md and memory, is not scored.
2. **Candidates.** A model is a candidate when it is rated (see below), its
   provider has a key and is enabled, it has a price in the Tokemetry
   snapshot, and it can take the request: tools when the request has tools,
   vision when it has images, and a context window that fits the input.
3. **Cost.** Each option is priced for this request: estimated input tokens
   plus `expectedOutputTokens` of output, at list prices. Cache discounts are
   left out, which favours staying where the cache already is.
4. **The subscription has a shadow price.** A request on your Claude
   subscription costs nothing extra while its windows have room, so it always
   wins then. As a window fills, the subscription is priced at its list price
   times a pressure factor:
   - each window's use is projected to its reset at the rate seen so far;
   - below `softLimit` (default 0.8, i.e. projected to end at 80%) the
     factor is 0;
   - it rises linearly to 1 at `hardLimit` (default 1.0);
   - a refused or used-up window makes the subscription unavailable.

   So as the 7-day window runs ahead of pace, simple work moves to cheap
   models first, and the window that is left goes to the work that needs it.

5. **Ties keep the requested model**, because moving loses the prompt cache.
6. **Once per session.** The decision is made on the session's first request
   and kept; a session is never moved mid-way.

Readings of the subscription windows come from the gateway's own
subscription responses ([subscription-windows.md](subscription-windows.md)).

## Quality ratings

aipp ships ratings only for model families its authors could vouch for when
they were written:

| Model                                                                        | Tier     |
| ---------------------------------------------------------------------------- | -------- |
| `anthropic/claude-fable-5-2`, `anthropic/claude-opus-5-5`                    | frontier |
| `anthropic/claude-sonnet-5-5`, `openai/gpt-5`, `google/gemini-2.5-pro`       | strong   |
| `anthropic/claude-haiku-5-5`, `openai/gpt-5-mini`, `google/gemini-2.5-flash` | fast     |

Every other model is never chosen until you rate it. Rate newer models (and
correct these) in config; `null` removes a built-in rating:

```jsonc
{
  "routing": {
    "dynamic": {
      "mode": "shadow",
      "softLimit": 0.8,
      "hardLimit": 1.0,
      "expectedOutputTokens": 1000,
      "qualityTiers": {
        "openai/gpt-6-sol": {
          "tier": "frontier",
          "tools": true,
          "vision": true,
          "contextTokens": 1000000,
        },
        "openai/gpt-5": null,
      },
    },
  },
}
```

## Shadow mode

With `routing.dynamic.mode` set to `shadow`, the gateway appends one line per
session to `dynamic-shadow.jsonl` in the aipp home: the difficulty, the
requested model, the choice, the window pressure, the reason and the cheapest
options it priced. Prices come from the Tokemetry snapshot, which the gateway
loads whenever dynamic routing is on (it needs
`integrations.tokemetry.baseUrl` and a credential).

`aipp savings` then adds a section:

```text
Dynamic routing (shadow): 42 session(s) decided, 9 would move.
  -> openai/gpt-5-mini: 7
  -> google/gemini-2.5-pro: 2
  off the subscription: 1830000 token(s) of window use freed ($9.4100 at list price) for $0.8200 of API spend
```

The figures are naive in the same way as the rest of `aipp savings`: the
chosen model is assumed to finish the same work with the same tokens. The
point of shadow mode is to check, on your own traffic, which sessions would
move and whether that is acceptable before any of them do.
