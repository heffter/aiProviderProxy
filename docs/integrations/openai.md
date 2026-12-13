# OpenAI

aipp reaches OpenAI with the key `OPENAI_API_KEY`, or a `credential` set
under `providers.openai`. Codex signed in with ChatGPT is a separate path;
see [codex.md](codex.md).

## Claude Code requests to OpenAI models

A Messages request (Claude Code) routed to an OpenAI model is translated to
OpenAI's format. Two OpenAI rules shape the translation:

- **Output cap.** Current models refuse `max_tokens`, so the cap is sent as
  `max_completion_tokens` (Task 54.1).
- **Tools on GPT-6 models.** In Chat Completions, gpt-6.x refuses function
  tools at every reasoning effort, and refuses `reasoning_effort: "none"`.
  This was verified on 2026-12-13 against gpt-6.2-sol, gpt-6.2-astra and
  gpt-6.1-sol; gpt-5.4 and gpt-5.4-mini take tools there. Requests to these
  models therefore go to the Responses API (Task 75.4).

### The Responses route

For a model that matches `providers.openai.responsesModels`, aipp:

- builds the Chat Completions body as usual;
- re-shapes it into a Responses request: messages become `input` items,
  tool calls become `function_call` items, tool results become
  `function_call_output` items, and the cap becomes `max_output_tokens`;
- sends it to `/v1/responses` with `store: false`, so OpenAI keeps no
  conversation state; every request carries its full history, as the chat
  route does;
- re-shapes the reply, JSON or a stream, back into Chat Completions form
  before the usual translation to Anthropic. Text, tool calls with their
  argument deltas, the finish reason and the usage, including cached and
  reasoning tokens, are carried over.

Reasoning items and their summaries are not passed back to the client. A
failed Responses stream ends the client stream with an error.

```jsonc
{
  "providers": {
    "openai": {
      // Default ["gpt-6*"]. A trailing * matches any rest of the name; an
      // empty list keeps every model on Chat Completions.
      "responsesModels": ["gpt-6*"],
    },
  },
}
```

Requests from Chat Completions clients (`/v1/chat/completions`) and from
Codex (`/v1/responses`) are not changed by this setting.
