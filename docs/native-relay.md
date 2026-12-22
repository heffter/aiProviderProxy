# Native relay fidelity

A native route is one where the client and the upstream speak the same
protocol:

- Anthropic Messages to Anthropic (`/v1/messages` and `count_tokens`);
- Responses to OpenAI (`/v1/responses`);
- Chat Completions to an OpenAI-compatible provider (`/v1/chat/completions`).

On a native route aipp keeps the request and the upstream's answer as close to
the original as it can (Task 35; PRD v2.3 section 6.1).

## Request bodies

When aipp changes nothing in the body, the upstream receives the client's
exact bytes. Unknown fields, key order, whitespace and number spelling all
survive.

"Changes nothing" is decided by comparing, not by a list of known rewrites.
After the provider adapter serializes the outbound body, aipp compares it
structurally with the parsed original. If they are equal, the original bytes
are sent. If they differ for any reason, the serialized body is sent and the
route counts as transformed. A rewrite nobody declared cannot slip through as
byte-preserving.

## The `x-aipp-transform` header

Every transformed route sets `x-aipp-transform` on the response. It lists the
changed top-level fields, with the cause where aipp knows it:

| Value                                                                             | Meaning                                                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `model(alias)`                                                                    | The requested model id was resolved to a different provider id, for example `sonnet` to `claude-sonnet-4-6`. |
| `model(downgrade)`, `model(reliability)`, `model(rotation)`, `model(eligibility)` | A later hop changed the model (budget downgrade, fallback, account rotation, eligibility skip).              |
| `tools(policy)`                                                                   | The tool policy stripped denied tools.                                                                       |
| `<field>`                                                                         | Any other changed field, named as it is.                                                                     |
| `protocol(<from>-><to>)`                                                          | A translated route, for example `protocol(anthropic->openai_chat)`. Always set on translated routes.         |

| `tool_result_images(moved)` | A translated Messages route moved the images of a tool result into the user message that follows it (see below). |

An untransformed native route has no `x-aipp-transform` header.

## Tool calls on translated routes

A Chat Completions upstream is stricter about tool calls than the Messages
and Responses APIs. aipp reshapes the conversation so that such an upstream
accepts it (Task 97):

- **Tool results come first.** Claude Code puts tool results and its own
  reminder text into one user turn. A chat upstream requires every `tool`
  message directly after the assistant message that made the calls, so the
  `tool` messages are sent first and the rest of the turn after them as a
  `user` message.
- **One assistant message per turn.** Codex sends parallel calls as separate
  `function_call` items. They become one assistant message with several
  `tool_calls`, attached to the assistant text that precedes them, if any.
- **Tool result content.** Text blocks are joined with a line break. A `tool`
  message can hold text only, so an image in a tool result moves to the
  following `user` message; the `tool` message says so, and the response
  carries `tool_result_images(moved)`. A result marked `is_error` starts with
  `[tool error]`, because chat has no error flag. A block of another kind is
  kept as JSON text.
- **Tools only Anthropic has.** A tool with a `type` other than `custom`
  (`web_search_20250305`, `code_execution_...`, `bash_20250124`,
  `computer_...`) is defined or run by Anthropic and has no schema to give
  another vendor's model. A request that carries one is served only by a
  direct Anthropic route: translated hops are left out of the fallback list,
  and when no Anthropic route remains the request fails with a 400 that names
  the tool. aipp does not drop the tool silently, because the model would
  then answer as if it had searched. This matches hosted tools on
  `/v1/responses`, which are never emulated either.

## Upstream errors

On a native route an upstream error is relayed as the provider sent it, with
the same status and the same body. Before Task 35 aipp replaced it with its
own envelope, for example turning an Anthropic 500 into a 529
`overloaded_error`.

- The body goes through aipp's central secret redaction first. A provider may
  echo the key it was sent, and on a configured-key route that is the
  operator's key. Credential-shaped strings are replaced with
  `<redacted:secret>`; everything else is unchanged.
- The content type is `application/json` when the body is JSON.
- An event-stream label is never relayed, because an error is always
  returned whole.

Translated routes keep the gateway's error envelope in the client's protocol.
A provider's error format means nothing to a client that speaks a different
protocol. The provider's message is carried in it, redacted the same way and
cut at 500 characters: `Upstream error 404: The model ... has been
deprecated` (Task 54.6). Before, only the status number reached the client.

## Relayed headers

On native routes these upstream headers are passed to the client, on success
and on error:

- `anthropic-ratelimit-*` and `x-ratelimit-*`;
- `retry-after` and `retry-after-ms`;
- `request-id` and `x-request-id`;
- `openai-processing-ms`.

Nothing else is relayed. Cookies and internal routing headers stay behind.

## Proving preservation in fixtures

The fixture recorder has a raw-byte mode. A capture can carry the inbound and
outbound body bytes (`bytes: { inbound, outbound }`). The fixture then stores
only their SHA-256 and length, plus `identical`. This proves byte preservation
without storing any content. The field is additive and appears only in
raw-byte captures, so existing fixtures and `schemaVersion` 1 are unchanged.

## Not covered

Response bodies are not relayed as raw bytes. Streams are passed through as
text, and a non-streamed native success body is returned as received.
Handling signed thinking blocks on fallback is a separate task.
