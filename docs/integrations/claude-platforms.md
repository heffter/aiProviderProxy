# Claude on Amazon Bedrock and Google Vertex AI

Task 107. aipp can send a Messages request to the same Claude model on
another platform: Amazon Bedrock or Google Vertex AI. Nothing is translated:
both platforms take the Anthropic Messages body and answer in the Messages
format. This is what makes them the preferred place for a session that
leaves the subscription (see [dynamic-routing.md](../dynamic-routing.md)):
the model, and its behaviour with Claude Code's tools, stays the same.

## Verdict: built and tested against fixtures; not run live

- Covered by tests: the request each platform receives (URL, body,
  credential), the answer and the stream a client reads, errors, the
  credential rules, and the overflow preference.
- **No live call was made.** A live call spends money and needs cloud
  accounts, which is the owner's decision. The fixtures follow the
  documentation named below; the SigV4 signer and the event-stream decoder
  are checked against AWS's published examples and format.
- Overflow live mode stays off. Shadow mode will show these platforms as
  the choice once one has a credential.

## Facts used (read 2026-12-23)

Sources: Anthropic's pages "Claude on Amazon Bedrock" and "Claude models on
Google Cloud", its pricing and thinking pages, the source of the official
`@anthropic-ai/bedrock-sdk` and `@anthropic-ai/vertex-sdk`, the AWS API
reference for `InvokeModel` and `InvokeModelWithResponseStream`, the AWS
pages on Bedrock API keys and cross-Region inference, and Google's OAuth
service-account page.

| Topic          | Bedrock                                                                                      | Vertex                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Endpoint       | `https://bedrock-runtime.{region}.amazonaws.com/model/{id}/invoke` or `/invoke-with-response-stream` | `https://{host}/v1/projects/{project}/locations/{location}/publishers/anthropic/models/{id}:rawPredict` or `:streamRawPredict` |
| Body           | Messages body without `model` and `stream`, plus `anthropic_version: "bedrock-2023-05-31"`; beta flags in `anthropic_beta` | Messages body without `model`, plus `anthropic_version: "vertex-2023-10-16"`; `stream` stays; beta flags in the `anthropic-beta` header |
| Credential     | A Bedrock API key as a bearer token, or a SigV4 signature (service `bedrock`)                 | A Google OAuth access token as a bearer token                                                                       |
| Stream         | AWS event stream (binary); each message carries one Anthropic stream event, base64-encoded    | Anthropic server-sent events, unchanged                                                                              |
| Model id       | `<profile>.anthropic.<anthropic id>`; older models add a date and `-v1:0`                     | The Anthropic id; older models write the date after `@`                                                              |
| Price          | Anthropic's list price on a `global` profile; 10 percent more on a geographic one (Claude 4.5 and later) | The same rule: `global` against a region or multi-region                                                  |
| Thinking       | Signatures are accepted across platforms; several current models only honour blocks made in the same account and silently drop others | Same                                                                                 |
| Not available  | Server tools (web search, web fetch, code execution), Files API, URL image and document sources, MCP connector, Agent Skills, batches | Same, except that web search is available                                                     |

Not confirmed on any page read, and therefore not relied on: that a
`global` price equals Anthropic's list price to the cent; the names of
Bedrock's response headers for token counts; whether a 429 from either
platform carries `retry-after` (the gateway uses its default wait when it
does not).

## Model names

| To reach                    | Ask for                                 |
| --------------------------- | --------------------------------------- |
| Claude on Bedrock           | the inference-profile id, for example `us.anthropic.claude-sonnet-5-5` |
| Claude on Vertex            | `vertex/<id>`, for example `vertex/claude-sonnet-5-5`                    |

Overflow derives the id from the model the client asked for:
`providers.bedrock.inferenceProfile` (default `us`) plus
`anthropic.<id>` on Bedrock, the id itself on Vertex. Where the rule does
not fit (a model older than Claude 4.6, an application inference profile
ARN), name the id in `providers.bedrock.models` or
`providers.vertex.models`:

```json
{
  "providers": {
    "bedrock": {
      "region": "us-east-1",
      "inferenceProfile": "us",
      "models": {
        "claude-haiku-4-5-20251001": "us.anthropic.claude-haiku-4-5-20251001-v1:0"
      }
    },
    "vertex": { "project": "my-project-123", "location": "global" }
  }
}
```

## Credentials

Never in the config, and never the client's. Whatever the client sent (a
Claude subscription token, an Anthropic key) is removed before the request
leaves for AWS or Google; the hop is recorded with credential class
`configured`. The subscription token goes to Anthropic only, as before.

**Bedrock**, in this order:

1. `AWS_BEARER_TOKEN_BEDROCK` (or `providers.bedrock.credential`): a
   Bedrock API key, sent as a bearer token.
2. `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, for temporary keys,
   `AWS_SESSION_TOKEN`: the request is signed with SigV4.
3. A profile of the shared credentials file: `providers.bedrock.profile`,
   else `AWS_PROFILE`, else `default`, in `AWS_SHARED_CREDENTIALS_FILE` or
   `~/.aws/credentials`. The file is read again when it changes.

Profiles that exist only in `~/.aws/config` (SSO, an assumed role,
`credential_process`), the instance metadata service and web identity are
not read. `aws configure export-credentials --profile <name> --format env`
prints temporary keys for such a profile.

**Vertex**: a Google credentials file, in this order:
`providers.vertex.credentialsFile`, `GOOGLE_APPLICATION_CREDENTIALS`, the
file `gcloud auth application-default login` writes. A service-account key
and a gcloud user login are both understood; external-account and
impersonation files are not. aipp exchanges the file for an access token at
`https://oauth2.googleapis.com/token` (only there, whatever the file says),
keeps it in memory and renews it five minutes before it expires. The project
comes from `providers.vertex.project`, else `ANTHROPIC_VERTEX_PROJECT_ID`,
`GOOGLE_CLOUD_PROJECT` or `GCLOUD_PROJECT`, else the credentials file.

With no usable credential nothing is sent, the request fails with an
authentication error that says where aipp looked, and overflow never
proposes the platform.

## Where the data goes

- **Bedrock**: the inference profile decides. `us`, `eu`, `jp` and `au`
  keep processing inside that geography; `global` may use any commercial
  Region. aipp's data-region policy knows `us` (the default), `eu.` and
  `global.` ids; add a `routing.dataRegion.models` rule for another
  profile. Amazon states that Bedrock does not use prompts or completions
  to train models, which is the built-in `no-training` record.
- **Vertex**: the default location `global` may process anywhere and is
  recorded as region `global`. **Vertex has no built-in content-use
  record**, so it is refused until you add one to `routing.contentUse`
  with the evidence you checked: Google's terms for partner models were not
  verified for this work, and one current model is documented as needing
  data sharing switched on.

## What a client sees

- A successful answer, streamed or not, is the Anthropic message, as from
  Anthropic. Bedrock's binary stream is converted event by event; its own
  counters on the last event are removed. The `request-id` header carries
  the platform's request id.
- `x-aipp-transform` lists the body fields that changed (`model`,
  `anthropic_version`, on Bedrock also `stream` and `anthropic_beta`).
- A platform's error comes back in the Anthropic error format with the
  matching type and status, not as AWS's or Google's own JSON, and with
  `retry-after` when the platform named a time. A Bedrock stream that ends
  with an exception is reported as a failed stream.
- Beta flags the platforms do not know are not forwarded: the subscription
  marker, Claude Code's own flag, and the flags of features listed as not
  available above. `providers.<id>.dropBetas` replaces the list of
  prefixes.
- Requests that declare one of Anthropic's own tools (web search, bash,
  computer use and the like) are not sent to a platform. That is stricter
  than necessary for the client-side tools among them; it is the rule
  already used for translated routes and was kept until a live run shows
  which of them each platform accepts.
- `count_tokens` is answered for Anthropic models only, as before.

## Thinking blocks

A conversation whose earlier answers carry signed thinking blocks made by
Anthropic is handled by the continuation guard, as for any other change of
provider or account (`routing.continuation.onBoundState`): with `reject`
the platform hop is not used, with `transform` the blocks are removed and
the removal is declared in `x-aipp-transform`. Anthropic documents that the
platforms would accept or silently drop such blocks themselves; the guard
does not rely on it.

Overflow decides a session at its first turn, before any thinking exists,
and never moves it later, so this matters only for a session resumed from
an earlier one.

## Owner live run (open)

Before switching overflow to live with a platform as the target:

1. Set a spend limit on the cloud account (an AWS Budgets action, a Google
   Cloud budget alert) and use test content you approve.
2. Enable model access: on Bedrock, the Anthropic model in the Region and
   the inference profile; on Vertex, the Claude model in Model Garden.
3. Run one Claude Code turn with a tool call against each platform by
   asking for the model by name (see "Model names").

Then check:

- the event shows `provider: bedrock` or `vertex` with non-zero input and
  output tokens, and cache-read tokens on the second turn;
- a streamed answer ends normally (Bedrock's last event is `message_stop`);
- thinking is accepted with `anthropic_version: bedrock-2023-05-31` on the
  current models (Anthropic's own examples use it; AWS's reference still
  names it as the only value);
- which beta flags of your Claude Code version the platform refuses with a
  400, and add their prefixes to `dropBetas`;
- the price on the cloud bill against the estimate in `aipp usage`.
