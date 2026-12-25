# Streaming architecture

Task 17 (PRD deferral: incremental client-side streaming). Describes how a
`stream: true` request is served on each of the three client surfaces, and which
invariants the implementation is required to hold.

Before Task 17, translated streams were **buffered**: the gateway dispatched the
upstream non-streaming, reconstructed a complete result, synthesized the whole
SSE transcript, and returned it as one body. A streaming client therefore
received the entire stream at completion — correct bytes, no incrementality, and
no meaningful time-to-first-token. Streaming is now incremental end to end.

## The path a streamed byte takes

```
upstream bytes
  -> httpTransport            (exposes the body as an async iterable)
  -> SseFrameSplitter         (reassembles whole SSE blocks across chunk boundaries)
  -> adapter.parseStreamEvent (per-provider SSE framing -> {event, data})
  -> decode                   (wire shape -> typed upstream vocabulary)
  -> translate                (upstream vocabulary -> client vocabulary)
  -> client SSE encoder       (stateful, already existed)
  -> writeResponse            (res.write per chunk, backpressure-aware)
```

Every stage is incremental. A verbatim path skips decode/translate/encode
entirely and forwards the upstream's bytes unaltered.

Key modules:

| Module                                    | Role                                                           |
| ----------------------------------------- | -------------------------------------------------------------- |
| `gateway/sse.ts`                          | `SseFrameSplitter`, `sseFrames` — chunk stream to whole frames |
| `gateway/transport.ts`                    | streaming `httpTransport`                                      |
| `gateway/stream-pipeline.ts`              | composition + verbatim usage observation                       |
| `protocols/anthropic/stream-decoder.ts`   | Anthropic upstream SSE -> typed events                         |
| `protocols/openai-chat/stream-decoder.ts` | chat upstream SSE -> typed events                              |
| `protocols/*/stream-translate.ts`         | one translator per direction                                   |
| `protocols/*/stream-encoder.ts`           | client wire format (pre-existing, unchanged)                   |

## Per-surface behaviour

| Client surface   | Upstream         | Mode                                     |
| ---------------- | ---------------- | ---------------------------------------- |
| Messages         | Anthropic        | verbatim pass-through                    |
| Messages         | OpenAI chat      | incremental translation                  |
| Messages         | Gemini           | incremental translation                  |
| Chat Completions | OpenAI chat      | verbatim pass-through                    |
| Chat Completions | Anthropic        | incremental translation                  |
| Chat Completions | Gemini, Ollama   | **buffered** (no incremental translator) |
| Responses        | OpenAI Responses | verbatim pass-through                    |
| Responses        | OpenAI chat      | incremental translation                  |

Gemini and Ollama chat upstreams are the only remaining buffered streaming
paths: their transcript is still synthesized from a completed body. They are
correct, just not incremental.

On the Messages surface the Google adapter asks for
`:streamGenerateContent?alt=sse`. Without `alt=sse` Gemini streams one JSON
array, not SSE frames, and every streamed answer arrived empty (Task 75.6).
It turns each Gemini SSE chunk into a chat chunk: text parts become content, and each `functionCall` part becomes a
complete tool call (Gemini sends a call whole, never in argument fragments)
with its own `call_` id. The final chunk's `usageMetadata` becomes the chunk's
`usage`, so streamed Gemini answers are priced and logged (Task 75.5).

**A stream that called a tool ends as `tool_use`.** Gemini reports `STOP`, not
a tool reason, and may send it on a later chunk than the call; some
OpenAI-compatible servers send `stop` with tool calls. The Messages translator
therefore reports `tool_use` whenever it opened a tool block and the upstream
finished normally, so Claude Code runs the tools.

## Invariants

**Post-stream retry is forbidden.** Once a byte has been written to the client
the response is committed: no retry, no fallback, no status change. This is
structural rather than defensive — the transport only exposes a stream for a
`2xx` event-stream response, so every error status arrives fully buffered and is
classified and retried before any byte is emitted.

**A stream that fails is reported as failed (Task 104).** The upstream can
fail after streaming has begun in three ways: the connection breaks, it goes
silent for longer than `streamIdleMs`, or it closes the body without the
event that ends an answer. In each case the gateway writes one last frame, the
client surface's own error event, and then destroys the socket instead of
ending the body:

| Surface                | Last frame                                                              |
| ---------------------- | ----------------------------------------------------------------------- |
| `/v1/messages`         | `event: error` with `{"type":"error","error":{"type":"api_error",...}}` |
| `/v1/chat/completions` | `data: {"error":{"type":"server_error",...}}`, and no `[DONE]`          |
| `/v1/responses`        | `event: response.failed` with a response whose `status` is `failed`     |

A timeout is named as one (`timeout_error` on Messages, code
`provider_timeout` on chat). The frame says what kind of failure it was and
nothing else: the upstream's error text can hold hosts and addresses and is
never repeated. A client that reads the error event reports the failure; one
that does not still sees a response cut short, because the body never gets
its final chunk marker. An upstream that sends its own error event and then
closes is relayed as it is, with no second frame.

"Without the event that ends an answer" means: no `message_stop` on an
Anthropic stream; neither a `finish_reason` nor `[DONE]` on a chat stream;
no `response.completed`, `response.incomplete` or `response.failed` on a
Responses stream. A translated stream that received the stop reason but not
the very last record is complete, and the translator's `end()` writes the
terminal event for it. Before Task 104 `end()` also closed a stream that had
no stop reason, with a normal finish, so a partial answer looked complete to
the client and was recorded as a success.

**A hop succeeds when its stream ends, not when its headers arrive (Task
104).** The attempt's latency, the session's "served by" record and the
provider's cooldown counter are all settled by the stream's end: a complete
stream counts as a success, a failed one counts against the provider like any
failed call, and one the client abandoned counts neither way. The time to the
first relayed chunk is recorded as the attempt's time to first token.

**Ordering is enforced by the encoders.** The client-surface encoders are state
machines that throw on an illegal transition rather than emitting a malformed
transcript. Translators are written to satisfy them — for example a thinking
block is suppressed entirely on the Responses surface rather than opening an
output item that would then be empty.

**Bytes are verbatim where verbatim is claimed.** The usage observer on a
pass-through stream reframes the bytes only to read them; it yields the original
chunks, so the client receives exactly what the upstream sent.

## Usage and telemetry

A streaming request's token counts do not exist until the upstream's trailing
frames arrive, long after the response status was committed. The usage event is
therefore emitted when the stream **ends**, via the pipeline's `onComplete`
callback, not when the response is dispatched. The callback runs in a `finally`,
so a client that disconnects mid-stream still produces exactly one usage event
carrying whatever the upstream had reported by then.

That event is not a success (Task 32.3, errata E-01). The pipeline reports how
the stream ended (`complete`, `cancelled` or `error`) and how many output
characters it relayed. A client that leaves aborts the upstream fetch, so the
pipeline then sees a failed read and reports `error`; when the client's abort
signal had fired, the gateway still counts it as cancelled (Task 54.3). A
client that leaves after it received the protocol's final event
(`message_stop`, `response.completed`, `[DONE]`) got the whole response, and
the stream counts as complete with observed usage (Task 54.14): Codex hangs
up on `response.completed`, before the upstream body ends. A cancelled stream
is recorded with outcome `client_cancelled` and:

- provenance `abort-estimated` when the upstream had reported input tokens. The
  output count is the larger of the last reported value and the relayed
  characters divided by `budget.admission.charsPerToken` (default 3; the same
  setting admission uses, and it applies even with budgets off). It is an
  estimate, not a bound: the provider bills hidden reasoning and tokens it
  generated but never relayed.
- provenance `uncertain` with null counts when nothing was reported, as with a
  Chat Completions stream, whose usage arrives only in the last chunk.

A client that leaves before the first byte is written still produces the
event. `writeResponse` steps the unread stream once and closes it, because an
async generator that never started skips its `finally` on `return()`.

A stream that fails upstream (`error`, Task 32.6) is recorded the same way with
outcome `provider_stream_error`. That covers an upstream that throws mid-stream
(socket reset, idle timeout) and an upstream that sends an in-stream error
frame and then closes normally: Anthropic `event: error` (for example
`overloaded_error`) and Responses `response.failed`. Chat Completions has no
standard error frame, so only a thrown error counts there.

The same callback carries the **response content** for the local history log.
Streaming buffers nothing, so there is no response body to record at dispatch
time; instead the assistant text and tool calls are rebuilt from the deltas as
they pass by, capped at 128 KiB and marked `truncated` beyond that. Content is
recorded just before the usage event, because the history sink drains the
content buffer as part of that event. Thinking and reasoning deltas are
deliberately not recorded.

Where the counts come from, per upstream protocol:

- **Anthropic** — input and cache counts on `message_start`, final output count
  on `message_delta`; merged.
- **Chat** — one trailing, choice-less chunk carrying `usage`.
- **Responses** — the `usage` block on the terminal event's response snapshot.

The usage event keeps these counts as the upstream reported them. What an
Anthropic client sees from a chat upstream differs (Task 53): a chat prompt
count includes cached tokens, while Anthropic `input_tokens` excludes them, so
the client gets `input_tokens` = prompt minus cached, plus
`cache_read_input_tokens`. The final `message_delta` carries the cache counts,
since a chat upstream reports usage only at the end. Non-streamed translated
responses follow the same rule. Before this, Claude Code counted cached tokens
twice on streamed GLM answers and saw no cache reads on non-streamed ones.

## Transport contract

`TransportResponse.stream` is present **only** when the caller passed
`TransportOptions.stream` _and_ the upstream answered `2xx` with a
`text/event-stream` content type. Anything else — every error status, every
non-event-stream body — is fully buffered into `TransportResponse.body`, which
is what keeps error classification and pre-stream retry unchanged. When `stream`
is set, `body` is empty and the stream may be consumed at most once.

A consumer that stops early (the client disconnected, or a later stage threw)
cancels the upstream body before releasing it, so the provider's connection
is closed instead of left generating into a socket nobody reads.

### Timeouts

Each request carries four timeouts, from the provider adapter with
`providers.<id>.timeouts` on top (see
[configuration](../configuration.md#providers)):

| Timeout        | Applies to                                         | Default                  |
| -------------- | -------------------------------------------------- | ------------------------ |
| `connectMs`    | Opening the connection, TLS included               | 10 s                     |
| `firstByteMs`  | A streamed request, until the response headers     | 300 s (Ollama: 600 s)    |
| `requestMs`    | A request that is not streamed, until the answer   | 600 s                    |
| `streamIdleMs` | The longest silence between two chunks of a stream | 300 s (Anthropic: 120 s) |

They are enforced by the HTTP client (undici) on the socket, not by a timer
per chunk in the gateway. undici sets timeouts per connection pool, so the
gateway keeps one pool per distinct set of values. undici checks its header
and body timers about twice a second: a timeout fires up to a second late,
which does not matter at these sizes and does mean values under a second are
not honoured exactly.

A request that times out while connecting was never sent and is retried like
any connection failure. A request that times out **after it was sent** is not
retried and does not fall back to another model: the provider may still be
generating, and billing, the answer, and a second call would be paid on top
of it. The client gets the surface's error with status 500.

### Frame size

The SSE reframer holds at most 32 MiB of text for one unfinished frame
(`DEFAULT_MAX_FRAME_CHARS`). A stream that never sends a blank line would
otherwise grow the buffer until the process ran out of memory; past the limit
the stream fails as described above. The reframer searches only the text that
just arrived, so a large frame delivered in many chunks costs time in
proportion to its size.

## Order of tool calls (Task 144)

A chat provider may open several tool calls and send their arguments mixed. A
Messages or Responses stream has one open block at a time, so `ToolCallOrder`
(`src/protocols/openai-chat/tool-call-order.ts`) stands between the decoder and
the translators. The first call passes through as it arrives. What belongs to a
later call waits until the arguments before it are complete JSON, which for calls
that arrive in order is at once. Ollama's line-by-line stream is given the same
framing as server-sent events in the transport (Task 141).
