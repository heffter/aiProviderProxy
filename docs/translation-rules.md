# Translation rules

What aipp does when the client and the provider speak different formats, beside
the measured [translation matrix](translation-matrix.md). Added by the review of
2026-12-25 (Tasks 141 and 144).

- **Parallel tool calls** in a chat stream may arrive mixed. They reach a
  Messages or Responses client one after another, each with its own arguments;
  a call without arguments has `{}`. Text that comes in the middle of a call's
  arguments waits until the calls are complete (Task 145). Of calls without ids,
  a new name begins another one when the arguments before are complete.
- **An error** that a provider sends inside a stream, or with a success status,
  is an error for the client (Task 141), never an answer that ended normally.
- **A call cut off** by the token limit ends with `max_tokens` or `length`, not
  as a finished tool turn. The end of the context window counts as a limit too.
- **A refusal** (`message.refusal`, a `refusal` part) reaches the client as text
  with the stop reason `refusal` or `content_filter`.
- **Chat to Anthropic**: a tool without parameters gets an empty object schema;
  custom tools are left out and declared; the temperature is cut to 1 and
  declared (`temperature(clamped)`); characters Anthropic does not take in a
  call's id become `_`, in the call and in its result; blank text blocks are
  left out.
- **Left out and declared** in `x-aipp-transform`: `stop_sequences` on the way to
  the Responses API, images known only by a file id, and on translated routes
  `text.verbosity`, `truncation`, `top_logprobs`, `web_search_options`,
  `verbosity`, `functions` and a `tool_choice` of type `allowed_tools`.
- **Kept to OpenAI**: a Responses request that names a `conversation` or a stored
  `prompt`, which only OpenAI holds.
- **`null`** in a Chat or Responses request means that the field is not set.
- **Claude on Bedrock** serves chat requests through the Messages format. It
  cannot serve `/v1/responses`, like Anthropic itself.
