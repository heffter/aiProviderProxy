# Sessions and provider-bound state

Task 38 (PRD s7.3, s11) covers two related protections:

- **Session binding.** A conversation is not switched between models
  mid-session.
- **The continuation guard.** State that only the issuing provider can read is
  never silently dropped or replayed somewhere else.

## Session binding

A session is identified by one of these request headers, checked in this
order:

1. `x-aipp-session-id`
2. `x-claude-code-session-id` (Claude Code sends this one)
3. `session_id` (Codex CLI sends this one; observed with 0.114.0, Task 55)

Each binding belongs to one session, one API surface and one requested model.
If the client switches models itself (for example `/model` in Claude Code),
that starts a new binding. The origin of the session's bound state (below)
is kept per session and surface, not per model, so a model switch does not
forget which provider issued the state the conversation carries (Task 55).
Before, a Codex conversation switched from `gpt-5` to `ergo` had its
OpenAI-issued reasoning forwarded to Bedrock.

| Routing mode                    | Pinned? | Behaviour                                                                                 |
| ------------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `complexity`, `auto`, `cascade` | yes     | The model routing chose for the session's first served turn is used for every later turn. |
| `standard`, `passthrough`       | no      | Unchanged: the requested model is routed as before (OD-6).                                |

In every mode, aipp also remembers which provider and account served the
session's last turn:

- The next turn starts on that account (it is **sticky**), which keeps the
  provider's prompt cache warm.
- That account is the **origin** of any provider-bound state the next turn
  carries.

### What overrides a pin

Hard policies are checked on every request, pinned or not:

- **Routing policy.** A matching rule in the routing-policy file wins over
  the pin. A pin is never taken from a policy-selected model.
- **Eligibility.** Records are checked for every hop, as before.
- **Disabled providers.** A pin to a disabled provider is ignored.
- **Capabilities.** A turn that needs something the pinned model cannot do, such
  as an image, is routed afresh. The pin stays for the turns after it (Task 144).
- **Configuration changes.** Changing the routing configuration, model
  overrides or the policy file discards existing pins at the session's next
  turn.

### Failures and fallbacks

- If the pinned hop fails, the usual retry, rotation and fallback rules apply,
  still under the continuation guard below.
- A fallback that serves one turn does not move the pin.

### Compaction

`routing.session.breakOnCompaction` (default `false`) decides what happens
when a turn arrives with fewer messages than the previous one, which is what a
context compaction looks like:

- `false`: the pin is kept.
- `true`: the pin is discarded and the session is routed afresh.

### Storage

Bindings are kept in memory and expire after `routing.session.ttlMinutes`
(default 120) without a served turn. At most `routing.session.maxSessions`
(default 2000) are kept; the least recently used goes first. Each session
takes two entries in the store, its binding and its origin record.

A restart forgets all bindings. The next turn is routed afresh and pinned
again. The continuation guard still protects any bound state, but now with
the provider-level default origin, because the account is no longer known.

Separately, `sessions.db` in the aipp home keeps per-session totals: first
and last request, `request_count`, `input_tokens` and `output_tokens`. A
request whose provider did not report its input or output count is still
counted, in `unknown_usage_count`; the count that is missing adds nothing
to its total (a known one is still added), so a session with unknown usage
has totals that are a lower bound (Task 86). An older
`sessions.db` gains that column on the next start, keeping its rows.

## The continuation guard

| State                                                                | Found in                     | Bound to                                    |
| -------------------------------------------------------------------- | ---------------------------- | ------------------------------------------- |
| Signed thinking (`thinking` with a `signature`, `redacted_thinking`) | Messages, assistant turns    | Anthropic, and the account that issued it   |
| Encrypted reasoning (`reasoning` items with `encrypted_content`)     | Responses `input`            | OpenAI, and the organization that issued it |
| `cache_control`                                                      | Messages system/tools/blocks | Not state: only a cost when dropped         |

### When a hop is refused

Before any hop is dispatched (primary, retry, account rotation or fallback),
the guard checks whether that hop can carry the request's state. A hop is
compatible only when both of these hold:

- It speaks the client's protocol natively, on the issuing provider.
- It uses the account that served the session's last turn, when that account
  is known.
- It uses the same kind of credential that served that turn: the client's
  own key, the operator's configured key, or a subscription (Task 56). A
  client's own OpenAI key belongs to another organization than the
  operator's, and reasoning encrypted for one cannot be read by the other.
  Only the first hop can carry the client's key, so a same-model retry after
  a connection failure is not made when it would move such state onto the
  configured key; the client gets the connection error instead.

When the session's origin is unknown (no session id, or after a restart), any
account of the issuing provider is accepted. For encrypted reasoning with an
unknown origin (owner decision, Task 61.1):

- When OpenAI is the only provider that can issue it (Bedrock has no key or
  is disabled), it is forwarded to OpenAI as sent.
- When Bedrock is usable too, aipp cannot tell OpenAI ciphertext from
  Bedrock ciphertext. The reasoning items are stripped on every hop and
  declared as `reasoning(dropped)` in `x-aipp-transform`, whatever
  `onBoundState` says. Nothing is forwarded on a guess and nothing is
  refused; the model loses its earlier reasoning for that turn.

Codex sends `session_id`, so after its first turn the origin is known and
its reasoning is replayed as usual. Other clients should send
`x-aipp-session-id` to keep it.

### What happens to an incompatible hop

`routing.continuation.onBoundState` decides:

- `reject` (the default): the hop is never dispatched. aipp removes such hops
  from the fallback list before the first dispatch, and never rotates onto an
  incompatible account. A failure therefore returns the provider's own error
  instead of migrating the conversation. If no hop at all can carry the state,
  the request is refused before dispatch:
  - Messages: 400 `invalid_request_error`.
  - Responses: 400 with code `continuation_state_bound`.

  The message names the reason and the ways out.

- `transform`: the hop is dispatched with the state removed, and the removal
  is declared in `x-aipp-transform` (`thinking(dropped)`,
  `reasoning(dropped)`). A translated hop drops it in translation; a native
  hop on another account has it stripped from the body. The provider may then
  answer without the earlier reasoning.

Thinking that nobody signed is handled apart (Task 100). When a chat
upstream such as GLM reports its reasoning, aipp hands it to a Messages
client as a `thinking` block without a `signature`, and the client sends it
back with the next turn. No provider accepts such a block: Anthropic rejects
thinking without a valid signature. aipp removes it on every hop, whatever
`onBoundState` says, and declares `unsigned_thinking(dropped)`; signed
thinking in the same conversation is left alone. A signature is never made
up.

`cache_control` is never a reason to refuse. A translated hop drops it and
declares `cache_control(dropped)`.

Chat Completions carries no provider-bound state; only pinning and sticky
accounts apply there.

### Events

A refused hop is recorded like an eligibility exclusion:

- Its reason is added to `eligibility_exclusions` on later attempts.
- A replacement primary is linked with fallback trigger `eligibility`.

## Hop loop on every surface

`/v1/responses` and `/v1/chat/completions` now share the `/v1/messages` hop
loop. Every hop is a distinct attempt with its own attempt id, and each one
gets:

- the eligibility check;
- the cooldown check;
- the continuation check;
- budget admission (Task 36).

The loop covers same-model pre-stream retries, account rotation and
reliability fallbacks.

## Prompt-cache behaviour

Pinning and sticky accounts exist to keep the provider's prompt cache warm.
They are aipp's cache-aware no-switch rule: a session with a session id never
changes model mid-conversation in a model-switching mode, however its turns
classify. A request without a session id, the first turn after a restart, and
the first turn after a routing-configuration change are routed afresh; for
those the complexity classifier scores the last user message that carries
text, so a turn that only returns tool results is routed like the instruction
that started the tool loop (Task 65).
aipp makes no universal promise about hit rates. Measure them per workload
from Tokemetry data: compare `cache_read_input_tokens` over input tokens for
sessions through aipp against the same client talking to the provider
directly.
