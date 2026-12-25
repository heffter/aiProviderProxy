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

One exception: a body that names a top-level field twice is always sent in its
serialized form (Task 142). aipp checks the last value, and a provider that read
the first would act on one that was never checked.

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
| `<name>(dropped)` | A translated route left out a request control or content kind the upstream protocol has no place for: for example `response_format(dropped)`, `n(dropped)`, `top_k(dropped)`, `text.format(dropped)`, `document(dropped)`, `input_file(dropped)`. |
| `<name>(relaxed)` | A JSON schema was carried to Anthropic without its value constraints (ranges, lengths, patterns, formats), which Anthropic refuses. The answer has the asked-for shape; the client should still validate the values. |
| `remote_image(as_text)` | An image at a web address was written into the text as its address, because the target cannot fetch it (Ollama; Gemini 2.0; any Gemini for a plain `http` address). |
| `tool_result_documents(moved)` | A document inside a tool result was moved to the user message that follows, because the target's tool results are text only. |
| `stream_options(usage)` | A streamed chat request relayed to a chat provider did not ask for usage; the gateway added `stream_options.include_usage` to learn the cost, and removed the usage chunk from the stream again (Task 102, `protocols.chatStreamUsage`). The provider then also puts `"usage": null` on every other chunk, as it would for a client that asked; those chunks are relayed as they are. |
| `max_tokens(default)` | A chat request named no output cap, and `protocols.chatDefaultMaxTokens` was sent to Anthropic. |
| `stop_sequences(truncated)` | A Messages request had more than the four stop strings Chat Completions allows; the first four were sent. |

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

## Request controls on translated routes

Nothing a client asks for is dropped silently (Task 99). A control is either
mapped to the upstream's equivalent or named in `x-aipp-transform`.
[translation-matrix.md](translation-matrix.md) shows the outcome per feature
and route; a test suite generates it and fails when it is out of date
(Task 101, see "Conformance suite" below).

| Client surface   | Routed to        | Mapped                                                                                                                                                                                                                         | Declared as dropped                                                                                                                                                                                                                                   |
| ---------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat Completions | Anthropic        | `max_completion_tokens` (wins over `max_tokens`), `stop` to `stop_sequences`, `tool_choice` including `none`, `parallel_tool_calls: false`, images (data URL and remote URL)                                                   | `response_format` other than text, `n` above 1, `seed`, `logprobs`, `top_logprobs`, `logit_bias`, `frequency_penalty`, `presence_penalty`, `reasoning_effort`, `prediction`, `modalities`, `audio`, and content parts such as `input_audio` or `file` |
| Messages         | Chat Completions | `stop_sequences` to `stop` (first four), `top_p`, `tool_choice` including `none`, `disable_parallel_tool_use`                                                                                                                  | `top_k`, `output_config` (structured output), `context_management`, `mcp_servers`, `container`, and content blocks with no chat form such as `document` or `search_result`                                                                            |
| Chat Completions | Gemini           | `max_tokens`, `temperature`, `top_p`, `stop` to `stopSequences` (first five), `response_format` to `responseMimeType` and `responseJsonSchema`, `tool_choice` to the function calling mode, images and files sent as data URLs | `reasoning_effort`, `seed`, `n` above 1, `logprobs`, `logit_bias`, the penalties, `parallel_tool_calls: false`, `prediction`, `modalities`, `audio`, a file given by id, and content parts such as `input_audio`                                      |
| Chat Completions | Ollama           | `max_tokens` to `num_predict`, `temperature`, `top_p`, `stop`, `response_format` to `format`, images sent as data URLs                                                                                                         | the same list as Gemini, and also `tool_choice` other than `auto` and every `file` part                                                                                                                                                               |
| Responses        | Chat Completions | `max_output_tokens`, `temperature`, `top_p`, function tools, `tool_choice`, reasoning effort where the model has it                                                                                                            | `text.format` other than text, and content parts such as `input_file`                                                                                                                                                                                 |

Reasoning requests are declared the same way (Task 101). A Messages
`thinking` request is mapped for GLM (a budget becomes `reasoning_effort`)
and for Ergo on Bedrock; where the routed provider has no control for it,
including adaptive thinking on GLM, the response declares
`thinking_control(dropped)`. A Responses `reasoning.effort` the routed model
has no control for is declared as `reasoning.effort(dropped)`. A Messages or
Responses request routed to Gemini or Ollama also declares what that
provider's adapter leaves out, as in the Gemini and Ollama rows above.

A Responses request can also carry things that have no Chat Completions form
at all: a reasoning effort this gateway does not know (for example `xhigh`),
a client tool type (`custom`, `local_shell`, `shell`, `apply_patch`), or an
input item type other than messages, function calls, their outputs and
reasoning. Such a request is not rejected when it is parsed. A native OpenAI
route receives it as sent; translated hops are left out of the candidate
list, and when no native route remains the request fails with a 400
(`unsupported_on_translated_route`) that names what could not be translated.
A tool type the gateway does not know at all is treated as a hosted tool, so
it needs `protocols.openaiResponses.allowedHostedTools` like `web_search`.

`/v1/responses` has no route to a Claude model (Task 100). There is no
translation from the Responses API to the Messages API yet, so an Anthropic
hop is left out of the candidate list for this surface, and a request whose
only route is Anthropic fails with a 400 (`unsupported_on_translated_route`).
Use `/v1/messages` or `/v1/chat/completions` for Claude models. Before, the
request was sent to Anthropic in Chat Completions form and the answer came
back empty.

A function call output on `/v1/responses` may be a list of content parts
instead of a string; Codex sends that for a tool that returns an image
(Task 101). On a translated route the text parts become the tool message and
the images follow in a user message, declared as `tool_result_images(moved)`,
the same way as an image in a Messages tool result. Before, the whole list
was sent to the model as one JSON string.

On a chat route to Anthropic, `usage.prompt_tokens` is the whole prompt:
Anthropic's `input_tokens` plus cache reads plus cache writes, with
`prompt_tokens_details.cached_tokens` as a part of it, as OpenAI reports it.
The local ledger and Tokemetry keep Anthropic's own split.

## Upstream errors

On a native route an upstream error is relayed as the provider sent it, with
the same status and the same body. Before Task 35 aipp replaced it with its
own envelope, for example turning an Anthropic 500 into a 529
`overloaded_error`.

- The body goes through aipp's central secret redaction first. A provider may
  echo the key it was sent, and on a configured-key route that is the
  operator's key. The credential that was sent (by its exact value, Task 141) and
  credential-shaped strings are replaced with `<redacted:secret>`; everything else
  is unchanged. A relayed stream loses the credential in the same way.
- An answer with a success status that holds only an error gets an error status:
  the code it names, else 502 (Task 141). A Responses object with
  `status: "failed"` is relayed as it is.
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

## Conformance suite

`test/conformance` (Task 101) sends one request per feature down every
translated route and checks three things:

1. The request the provider would receive keeps that provider's rules
   (`test/conformance/rules.ts`): tool messages directly after the assistant
   message that made the calls, one function response per call and in call
   order for Gemini, no empty content, arguments in the form the provider
   takes, and so on. The rules are written from the providers' request
   formats, not from the translators, and `rules.test.ts` breaks a good
   request once per rule to show the rule fires.
2. The answer has the shape the client's SDK reads, unary and streamed: block
   and chunk order, tool-call argument fragments that add up to JSON, a stop
   reason that agrees with the content, usage on the final event.
3. Each feature is either found in the provider request or declared in
   `x-aipp-transform`. A request that is valid but left the feature out
   without saying so fails.

The outcomes are written to [translation-matrix.md](translation-matrix.md).
The suite compares that file with what it measured, so a change that alters
an outcome fails until the file is regenerated and the difference reviewed:

```
AIPP_UPDATE_MATRIX=1 npx vitest run --config vitest.gates.config.mts test/conformance --coverage.enabled=false
```

The suite also replays every request of the recorded corpus
(`test/fixtures`) down the translated routes. It runs in `npm run
test:gates`.

Limits: the providers are fakes that answer in each provider's documented
format, so the suite shows the gateway keeps the written rules, not that a
live provider accepts the request. The scenario requests are written by hand
in the shapes Claude Code, the OpenAI SDK and Codex send; the corpus holds no
recorded multi-turn tool session yet.
