# D-024: Translation goes through aipp's own canonical model

- **Status:** accepted, 2026-12-22; request side built 2026-12-23, response and stream sides staged (see "Stages")
- **Owner decision:** "Fix now, canonical model later" (2026-12-22, after the codebase review of that day, section 5 item A3.13)
- **Tasks:** 110 (this record and the model), 125 (the features it makes possible)
- **Relation:** Replaces the Chat Completions shape as the form every translation passes through. Keeps native relay (D-003) as it is. Task 45 (adopting a translation library) stays deferred.

## Context

aipp translates between three client protocols (Anthropic Messages, OpenAI
Chat Completions, OpenAI Responses) and four upstream protocols (the same
three, plus Gemini and Ollama). Until now every translated request was first
turned into a Chat Completions body, and the Gemini and Ollama adapters took
that body as their input:

```
Messages  ─┐                      ┌─ chat upstream
Responses ─┼─>  Chat Completions ─┼─ Gemini
Chat      ─┘        (the hub)     └─ Ollama
```

The chat body aipp built for a translated request had no place for several
things the protocols on both sides of it have. "In the hub" below is what
that body carried, read from the translators as they were; the other
columns are what the translators and the conformance suite show each
protocol takes. "Not checked" means aipp has no code or measurement for it.

| What                            | Messages | Responses | Gemini      | In the hub                      |
| ------------------------------- | -------- | --------- | ----------- | ------------------------------- |
| A document (PDF) in a user turn | yes      | yes       | yes         | no                              |
| An image inside a tool result   | yes      | yes       | not checked | no; moved to the next user turn |
| An error flag on a tool result  | yes      | no        | not checked | no; written into the text       |
| Thinking with its signature     | yes      | yes       | yes         | no                              |
| A cache hint on a block         | yes      | no        | no          | no                              |
| A JSON schema for the answer    | yes      | yes       | yes         | only from a Chat client         |
| A reasoning setting             | yes      | yes       | not checked | effort only, from Responses     |

So a document sent on `/v1/messages` to a Gemini model was dropped even
though Gemini takes documents, because it had to pass through a shape that
cannot hold it. The translators also had to rediscover from the chat body
what the client's request had said in clearer terms: the Gemini translator
pairs tool results with calls again by id, although the Messages request
already had them paired.

The review of 2026-12-22 found most of the gateway's serious defects in this
translation layer. They were fixed first, in the hub design (Tasks 97 to
101), and a conformance suite now measures every client and upstream pair
(`docs/translation-matrix.md`). With that in place the hub can be replaced
without guessing.

## Decision

1. **One canonical request model, owned by aipp**
   (`src/protocols/canonical/`). It is a superset of what the three client
   protocols can say: system text, turns of typed parts (text, image,
   document, tool call, tool result with its own parts and error flag,
   thinking with its issuer and signature, and "other" for anything the
   model does not know), tools (functions, and tools a vendor defines
   itself), tool choice, sampling settings, stop strings, a reasoning
   setting, an answer format, and cache hints on the parts that carried
   them.
2. **Each protocol has a reader and a writer and nothing else.** A reader
   turns a parsed client request into the canonical model. A writer turns
   the canonical model into one upstream protocol's body. No translator
   knows about any protocol but its own.

   ```
   Messages  ─┐                    ┌─ chat upstream
   Responses ─┼─>  canonical model ─┼─ Anthropic
   Chat      ─┘                    ├─ Gemini
                                   └─ Ollama
   ```

3. **A writer declares everything it cannot carry.** Each writer returns
   the body and the list of losses, and the gateway reports the list in
   `x-aipp-transform`. A loss is named by the client's own field or block
   name (`output_config(dropped)` to a Messages client,
   `response_format(dropped)` to a Chat client), because the client is who
   reads it. Nothing is dropped silently: a part or control the model does
   not know is kept as "other" with its original name, so a writer that has
   no place for it still names it. Two exceptions, both because the name
   was already in use: a Messages `thinking` setting is reported as
   `thinking_control(dropped)`, since `thinking(dropped)` says that
   thinking blocks of an earlier turn were left out; and those blocks and
   cache hints are not declared by a writer at all, because the
   continuation guard (Task 38) decides whether a request that carries
   them may be translated and declares them itself.
4. **The reader keeps what the client said, not what one target needs.**
   Target rules live in the writers: that a chat upstream wants tool
   messages directly after the assistant turn, that Anthropic wants one
   turn per role, that Gemini pairs results with calls by name and order.
5. **Native relay is not touched.** A request whose client protocol the
   upstream speaks is still forwarded as the client's bytes with the model
   name replaced. The canonical model is used only where the body must be
   rewritten anyway.
6. **No translation library.** The model is about 300 lines of types. The
   libraries looked at in the review (LiteLLM's translation layer, the
   Vercel AI SDK's provider interface) bring their own request model, their
   own release rhythm and, for LiteLLM, another language runtime; none of
   them reports losses per request. Task 45 stays deferred.
7. **The conformance suite is the acceptance test.** No cell of
   `docs/translation-matrix.md` may get worse: an `ok` cell stays `ok`, a
   lossy cell loses nothing more, a served cell is not refused. Labels may
   change where the old label was the hub's name for a client's field.

## Stages

| Stage | What                                                                                                                                                                   | State           |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1     | Canonical request model; readers for Messages, Chat and Responses; writers for chat, Anthropic, Gemini and Ollama; the gateway's request translation goes through them | built, Task 110 |
| 2     | Canonical response model for complete (non-streamed) answers                                                                                                           | Task 131        |
| 3     | Canonical stream events in place of chat chunks between upstream decoders and client encoders                                                                          | Task 132        |
| 4     | Use it: documents, structured output, thinking and cache hints on the pairs that can carry them                                                                        | Task 125        |

The request side is first because every loss in the table above is on the
request side.

### What stage 1 built

- `src/protocols/canonical/model.ts`: the model. `read-messages.ts`,
  `read-chat.ts`, `read-responses.ts`: the readers. `write-chat.ts`,
  `write-anthropic.ts`: the writers for the two protocols several
  providers speak. The Gemini and Ollama writers (`writeGemini`,
  `writeOllama`) stand next to those providers' wire types in
  `src/providers/google/translate.ts` and
  `src/providers/ollama/translate.ts`.
- `normalize.ts`: `flattenToolResults`, the one rule three writers share
  (a tool result is text; its images move to the user turn that follows;
  an error flag becomes a prefix). It was written three times before.
- The five pairwise request translators (`anthropicToOpenAIRequest`,
  `translateChatRequest`, `responsesToChatBody`, `translateChatToGemini`,
  `translateChatToOllama`) are a reader and a writer each. Their tests were
  not changed and pass.
- A provider request carries the canonical request (`canonical`) to an
  adapter that writes its own protocol. A Messages or Responses request
  for a Gemini or Ollama model no longer passes through a chat body.
- Not yet read into their canonical fields, and therefore still declared as
  dropped where they were before: a Messages `document` block and
  `output_config`, a Responses `input_file` and `text.format`. Reading
  them is the first step of Task 125, because carrying them is a feature
  that the model catalogue must gate.
- The response side is unchanged: a translated answer still becomes a
  `chat.completion` object, and streams are still translated pairwise.

## Consequences

- A new upstream protocol needs one writer (and, later, one response
  reader), not one translator per client protocol.
- A new field of a client protocol is added to one reader and the model;
  every writer either carries it or the type checker makes it declare the
  loss.
- The Gemini and Ollama adapters take the canonical request, not a chat
  body. Their chat-body entry points remain as a reader plus a writer, for
  callers that hold a chat body.
- Labels in `x-aipp-transform` can differ from before on pairs where the
  old label named a chat field the client never sent. The matrix shows the
  current ones.
- The model is aipp's to keep current with three client protocols. That
  cost exists today in five pairwise translators.

## Not decided here

- Which of the newly possible features are switched on, and for which
  models: Task 125, by the model catalogue (Task 109).
- A canonical form for Anthropic-defined and OpenAI-hosted tools on other
  vendors' models. They have no schema to send and nobody to run them; the
  gateway keeps such requests off translated routes, as before.

## Update 2026-12-23: responses (Task 131)

Complete answers go through a canonical response as well
(`src/protocols/canonical/response.ts`): text, tool calls and reasoning
with its issuer, a stop reason, and usage whose totals include cached and
reasoning tokens. There is one reader per upstream protocol and one writer
per client protocol. Streams still pass through chat chunks (Task 132).
