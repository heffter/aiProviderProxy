# API providers

Every API provider aipp can call with its own keys: where each key lives, how
a client names each provider's models, what the provider may do with the
content sent to it, and how to prove that all of them work. State as of
2026-12-16 (Task 88).

Claude subscription traffic is separate: it goes to Anthropic with the
client's own token ([subscription-credentials.md](subscription-credentials.md)).

## Status

| Provider   | Key (`secrets.env`)         | Content use   | Proven 2026-12-16                                                     |
| ---------- | --------------------------- | ------------- | --------------------------------------------------------------------- |
| Anthropic  | `ANTHROPIC_API_KEY`         | `no-training` | built in; used daily                                                  |
| OpenAI     | `OPENAI_API_KEY` (user env) | `no-training` | built in                                                              |
| Bedrock    | `AWS_BEARER_TOKEN_BEDROCK`  | `no-training` | built in ([integrations/bedrock.md](integrations/bedrock.md))         |
| Google     | `GOOGLE_API_KEY`            | `no-training` | `gemini-3.5-flash`: OK on both surfaces                               |
| Z.ai       | `ZAI_API_KEY`               | `no-training` | `glm-5-turbo`: OK on both surfaces                                    |
| OpenRouter | `OPENROUTER_API_KEY`        | `no-training` | `openrouter/openai/gpt-5-mini`: OK on both surfaces                   |
| Together   | `TOGETHER_API_KEY`          | `no-training` | `together/Qwen/Qwen3.5-9B`: OK on both surfaces                       |
| Perplexity | `PERPLEXITY_API_KEY`        | `no-training` | `perplexity/sonar`: OK on both surfaces                               |
| DeepSeek   | `DEEPSEEK_API_KEY`          | `training`    | refused on purpose; its models are served via Together and OpenRouter |
| xAI        | `XAI_API_KEY`               | `no-training` | `xai/grok-4.3`: OK on both surfaces (2026-12-17)                      |

"Both surfaces" means `POST /v1/chat/completions` and `POST /v1/messages`
through the live gateway. The proof is repeatable: see [Proof](#proof).

## Keys

All provider keys except OpenAI's live in one file that only your account
can read:

```
%USERPROFILE%\.aiproviderproxy\secrets.env
```

One `KEY=value` per line, a comment above each line saying where the key is
created. `config.json` references each line instead of holding the secret:

```jsonc
{
  "providers": {
    "perplexity": {
      "credential": {
        "type": "dotenv",
        "path": "C:\\Users\\<you>\\.aiproviderproxy\\secrets.env",
        "name": "PERPLEXITY_API_KEY",
      },
    },
  },
}
```

The gateway reads the file at startup, so restart it after a change. A
configured credential overrides the provider's environment variable
(`src/gateway/providers.ts`, `envWithCredentials`). An empty value means "no
key yet": the gateway warns, starts anyway, and the provider falls back to its
own environment variable, if any. See
[configuration.md](configuration.md) for the credential types.

`OPENAI_API_KEY` still comes from the Windows user environment.
`PERPLEXITY_API_KEY` moved into `secrets.env` on 2026-12-16; the copy in the
user environment is no longer needed and can be removed. That the gateway
reads it from the file was proven by starting a gateway with the variable
removed from its environment: Perplexity still answered.

xAI was added on 2026-12-17: `XAI_API_KEY` in `secrets.env` (the line must
not start with `#`), and
`"xai": { "credential": { "type": "dotenv", "path": "...", "name": "XAI_API_KEY" } }`
under `providers`. xAI's model list that day: `grok-4.3`, `grok-4.5`,
`grok-4.6`, `grok-4.7` and `grok-4.20-0309-reasoning` /
`-non-reasoning` / `multi-agent-0309`, plus image and video models. xAI
itself answers older names with a current model, shown in the response's
`model` field: `grok-4`, `grok-4-fast`, `grok-3` and `grok-3-mini` were
served by `grok-4.3`, and `grok-4.20` (aipp alias `grok-4.20-beta`) by
`grok-4.20-0309-reasoning`. `grok-4.1-fast` is retired: xAI answers 404.
Prices from third-party trackers (September 2026, not on xAI's page):
grok-4.3 $1.25 in / $2.50 out per million tokens, grok-4.7 $2 / $6.

## Several keys for one provider

A provider can have further API keys, for example a private and a company
one, or a second one for its separate rate limit:

```json
{
  "providers": {
    "xai": {
      "credential": { "type": "env", "name": "XAI_API_KEY" },
      "accounts": {
        "work": { "credential": { "type": "env", "name": "XAI_WORK_KEY" } }
      }
    }
  },
  "routing": {
    "contentUse": [
      {
        "provider": "xai",
        "account": "work",
        "use": "no-training",
        "date": "2026-12-24",
        "reviewer": "me",
        "evidence": "where you checked this account's terms"
      }
    ]
  }
}
```

- `credential` is the account `default` and is used first. When it is rate
  limited (429) or refused (401, 403), the next account is tried before any
  other provider, and a limited account is left alone for as long as the
  provider said.
- Give a key as a reference, never as text. An empty key, or a Claude
  subscription token, stops the gateway from starting.
- **A request on a subscription, or on a client's own key, never moves to an
  account.** Its limit is its own.
- Content-use and eligibility records apply per account. A record without
  `account` covers `default` only, so a further account needs its own (or
  `"account": "*"`). The built-in records of Anthropic, OpenAI and Bedrock
  cover every account. `aipp doctor` warns about an account without one.
- Budgets and `providers.<id>.limits` count all accounts together.
- Token counting, balance and health checks use the `default` key.

## Naming models

A client names a model; aipp resolves it to a provider and the provider's
model id (`src/models/aliases.ts`). In order:

1. `models.overrides` in `config.json` rewrites the name first.
2. Built-in catalogue names and aliases (the GLM models).
3. Prefix rules on the bare name:
   - `claude-*` -> Anthropic; `gpt-*`, `o1-*`, `o3-*`, ... -> OpenAI;
   - `gemini-*` -> Google; `grok-*` -> xAI; `glm-*` -> Z.ai;
   - `deepseek-*` -> DeepSeek's own API (until 2026-12-16 it went to
     OpenRouter, which rejects a bare DeepSeek id);
   - `groq-*` -> OpenRouter (legacy rule, unchanged);
   - Bedrock inference-profile ids (`us.`, `global.`, `eu.` ...) -> Bedrock.
4. `<provider>/<model>`: everything after the first slash is the provider's
   model id, so `together/Qwen/Qwen3.5-9B` and
   `openrouter/openai/gpt-5-mini` work as written. Together, Perplexity,
   Fireworks and Mistral have no prefix rule and are reachable only this way.

### A provider of your own

A service that speaks OpenAI Chat Completions and is not in the list above
needs no code change. Define it in `config.json`:

```json
{
  "providers": {
    "acme": {
      "kind": "openai-compatible",
      "baseUrl": "https://llm.acme.example/v1",
      "displayName": "Acme AI",
      "credential": { "type": "env", "name": "ACME_API_KEY" },
      "capabilities": { "vision": true }
    }
  },
  "routing": {
    "contentUse": [
      { "provider": "acme", "use": "no-training", "evidence": "contract of 2026-11-02" }
    ],
    "dataRegion": { "providers": { "acme": "eu" } }
  }
}
```

Its models are then named `acme/<model id>` on all three client surfaces,
in `models.overrides` and in the routing modes. What to know:

- The id is lower-case letters, digits, `-` and `_`, starts with a letter
  and is at most 32 characters. A built-in id cannot be redefined: `kind`
  on `openai`, say, is ignored with a warning.
- `baseUrl` is required and is where `/chat/completions` and `/models` are
  appended. It follows the same rules as any provider base URL: `https` and
  a public host, unless `allowPrivateNetwork` is set.
- The key comes from `credential`, or from the variable
  `AIPP_PROVIDER_<ID>_API_KEY` (`AIPP_PROVIDER_ACME_API_KEY`). Without
  either, requests are sent with no credential.
- A client's own credential is never forwarded to it unless
  `credentialMode` is set to `client-passthrough` in the entry. For the
  built-in providers that mode is the default; for an address typed into
  the configuration it has to be asked for.
- `capabilities` defaults to streaming and tools, without images, prompt
  caching or reasoning.
- Nothing about the provider is assumed. Until `routing.contentUse` says
  what it does with content and `routing.dataRegion.providers` says where
  it is, requests for it are refused with `route_not_eligible`, like any
  provider with no record. Dynamic overflow offers a model only when it has
  a catalogue record, a price and a quality rating, so a provider defined
  here is not chosen by overflow on its own; it is used when named.
- An entry for an unknown id without `kind` is still ignored, with a
  warning that says how to define it.

Current model ids change. As of 2026-12-16:

- DeepSeek's own API lists only `deepseek-flash` and `deepseek-v4-pro`
  (`deepseek-chat` is gone).
- Together no longer serves `meta-llama/Llama-3.3-70B-Instruct-Turbo`
  serverless (it needs a dedicated endpoint); `Qwen/Qwen3.5-9B` and
  `deepseek-ai/DeepSeek-V4.1-Flash` are serverless.
- Each provider's `GET /models` lists what it serves; the proof script uses
  the cheapest current model per provider.

## Content use

Every request carries session content, so aipp sends content on its own keys
only to providers recorded as not training on it (`routing.contentUse`,
Task 80; [eligibility.md](eligibility.md#content-use-task-80)). `unknown` is
refused like `training`. The records in the live `config.json`, with the
evidence behind them:

| Provider   | `use`         | Evidence (primary source)                                                                                                                                                                                                                 |
| ---------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google     | `no-training` | The key's project is billed (owner, 2026-12-16): `gemini-3.1-pro-preview`, rate-limited while unbilled on 2026-12-13, answers with `serviceTier: standard`. Gemini API Paid Services do not use prompts or responses to improve products. |
| Z.ai       | `no-training` | Privacy Policy 3.1.2 and Terms IV.7 (2026-12-05): API Services are Business Services; "We will not train models on End User Content except to the extent necessary to prevent abuse."                                                     |
| Together   | `no-training` | docs.together.ai/docs/privacy-and-security: "Using your prompts and responses to train models requires a separate opt-in, which is off by default."                                                                                       |
| Perplexity | `no-training` | docs.perplexity.ai/guides/privacy-security: "Under the API Terms of Service, Perplexity does not use Customer Content to train generative AI models."                                                                                     |
| xAI        | `no-training` | xAI API security FAQ: never trains on API inputs or outputs without explicit permission; requests are kept 30 days for abuse audits.                                                                                                      |
| OpenRouter | `no-training` | OpenRouter does not train on inputs or outputs (privacy policy, 2026-12-02), and aipp sends `provider.data_collection: "deny"` (below).                                                                                                   |
| DeepSeek   | `training`    | Privacy policy (2026-02-10) lists "to train and improve our technology, such as our machine learning models" as a purpose; no API setting opts out.                                                                                       |

The research was done on 2026-12-16 from each provider's own terms pages.
Terms change: re-read a page before relying on it, and update the record's
`evidence` and `date` when you do. Built-in records (Anthropic, OpenAI,
Bedrock) are in `src/routing/content-use.ts`.

### OpenRouter

OpenRouter itself does not train, but by default it may route a request to an
upstream provider that stores and trains on prompts. With aipp's key, every
OpenRouter request therefore carries `provider.data_collection: "deny"`, which
limits routing to providers that do not collect data
(`src/providers/openai-compatible.ts`, `providerPreferences`). A client's own
other `provider` preferences are kept; with the client's own OpenRouter key,
the client's choice stands and `deny` only fills a gap. Check the account's
own privacy settings on openrouter.ai as well.

### DeepSeek

DeepSeek's own API may train on content, so it stays refused (owner decision,
2026-12-16). The same models come from hosts that do not train, through
`models.overrides` in `config.json`:

| Client names      | Served by                                                            |
| ----------------- | -------------------------------------------------------------------- |
| `deepseek-flash`  | Together: `deepseek-ai/DeepSeek-V4.1-Flash`                          |
| `deepseek-chat`   | Together: `deepseek-ai/DeepSeek-V4.1-Flash` (the old name)           |
| `deepseek-v4-pro` | OpenRouter: `deepseek/deepseek-v4-pro`, with `data_collection: deny` |

`deepseek/deepseek-flash` names DeepSeek's own API explicitly and is answered
403 `content-use:training:deepseek/default`. DeepSeek is also China-hosted, so
even with a `no-training` record it would serve only projects whose data
regions allow `cn` ([eligibility.md](eligibility.md#data-regions-per-project)).

### Google

Until 2026-12-13 the key's project had no billing, which made Gemini calls
"Unpaid Services": content may be used to improve Google's products and read
by human reviewers. Two requests with Claude Code session content reached it
that day, which is what led to the content-use guard. The project is billed
now. If billing is ever switched off, change the Google record back to
`training`.

#### Tool calls and thought signatures

Gemini 3 models attach an opaque `thoughtSignature` to the function calls
they make and answer 400 ("Function call is missing a thought_signature in
functionCall parts") when a function call in the current turn's history
comes back without one. Clients such as Claude Code echo tool call ids, never
signatures, so the Google adapter keeps them (Task 89):

- When Gemini answers, each tool call's signature is stored under the tool
  call id the client receives, streamed or not. The store holds the 4096
  most recently used (`signatureCapacity`), in memory.
- When a request goes to Gemini, each function call in the history gets its
  stored signature. A call without one (made by another model, such as a
  Claude turn before an overflow; signed by Gemini only on the first call of
  a parallel batch; or forgotten after a gateway restart) gets the value
  Gemini accepts for calls it did not sign, `skip_thought_signature_validator`.

Measured against the live API on 2026-12-16 (`gemini-3.8-flash`,
`gemini-3.5-flash`, `gemini-3-flash-preview`, `gemini-3.1-pro-preview`): no
signature, 400; `skip_thought_signature_validator`, 200; a made-up value,
400 "Corrupted thought signature"; real signatures as returned, 200; one
model's signature sent to another Gemini model, 200. Google's current docs
(aistudio.google.com) do not describe the `generateContent` field, so these
measurements are the source.

#### Tool results, thinking tokens and refused answers

Changed in Task 98. None of this was measured against the live API (no
spending overnight); it follows Google's published request and response
format and is covered by unit tests only.

- **Tool results.** Gemini pairs a `functionResponse` with its call by
  function name and position. aipp looks the name up from the call with the
  same tool call id, and puts the results of one round of parallel calls into
  one turn, in the order of the calls. Before, the tool call id was sent as
  the name and each result was its own turn.
- **Images.** An image sent as a data URL goes to Gemini as `inlineData`. A
  public HTTPS address goes as `fileData`, and Google fetches it (15 MB per
  file; a PDF works the same way). Gemini 2.0 does not fetch, so there the
  address is kept as text (`[image: <url>]`) and declared as
  `remote_image(as_text)`.
- **Structured output.** A JSON schema goes as `responseJsonSchema`. Beside
  function tools it is sent from Gemini 3 on; for older models it is dropped
  and declared.
- **Thinking tokens.** `thoughtsTokenCount` is billed as output. It is added
  to the output tokens and reported as reasoning tokens, so budgets and
  Tokemetry see it. Before, thinking output was missing from both.
- **Refused or broken answers.** A blocked prompt (`promptFeedback.blockReason`)
  and every refusal finish reason (`SAFETY`, `PROHIBITED_CONTENT`,
  `BLOCKLIST`, `SPII`, ...) end the answer as `content_filter` (`refusal` on
  the Messages surface). A blocked prompt and a tool call Gemini could not
  format (`MALFORMED_FUNCTION_CALL`) also put one line of text into the
  answer, starting with `[aipp:`, so the client does not get an empty answer
  that looks finished.

Request controls (Task 101): `response_format` becomes
`generationConfig.responseMimeType` (`application/json`) and, for a JSON
schema, `responseJsonSchema`; `stop` becomes `stopSequences` (Gemini takes
five; more are cut and declared as `stop(truncated)`); `tool_choice` becomes
`toolConfig.functionCallingConfig` (`none` to `NONE`, `required` to `ANY`, a
named function to `ANY` with `allowedFunctionNames`). A file sent as a data
URL becomes `inlineData`, like an image. `reasoning_effort` is declared as
dropped: the thinking controls differ between Gemini generations
(`thinkingLevel` and `thinkingBudget`) and the gateway has no record of which
model takes which. These mappings are tested against the documented request
format, not against the live API.

### Ollama

Images sent as data URLs go in the message's `images` list, as Ollama takes
them; a remote image stays in the text as its address, because Ollama does
not fetch one (Task 101; before, images were left out without a word).
`response_format` becomes `format` (`json`, or the JSON schema itself) and
`stop` goes into `options.stop`. Ollama has no `tool_choice`, reasoning
effort or file input in this API; a request that sets one has it declared in
`x-aipp-transform`.

A streamed answer now keeps its tool calls and its token counts (Task 98).
Before, a tool call in a streamed Ollama answer never reached the client and
the answer was recorded with zero tokens.

## Proof

`scripts/provider-proof.mjs` sends one fixed prompt, "Reply with exactly:
OK", to every provider through a running gateway on both surfaces and checks
each result against its expectation (OK, or the refusal it must produce):

```
node scripts/provider-proof.mjs                      # the live gateway, 127.0.0.1:4100
node scripts/provider-proof.mjs --out proof.json     # also save the results
node scripts/provider-proof.mjs --only together      # one provider
node scripts/provider-proof.mjs --base http://127.0.0.1:4180
```

It exits 0 only when every case met its expectation. The prompt is not
session content, so the check is safe on any provider. The provider and model
that really served each request are in `~/.aiproviderproxy/routing-log.jsonl`
(`provider`, `routedModel`, `outcome`, and `eligibilityExclusions` for a
refusal). Off loopback, set `AIPP_ACCESS_TOKEN`.

Result on the live gateway, 2026-12-16 (all cases met their expectation):

| Case            | Model                          | Served by (routing log)                    | Chat   | Messages |
| --------------- | ------------------------------ | ------------------------------------------ | ------ | -------- |
| google          | `gemini-3.5-flash`             | google `gemini-3.5-flash`                  | 200 OK | 200 OK   |
| zai             | `glm-5-turbo`                  | zai `glm-5-turbo`                          | 200 OK | 200 OK   |
| openrouter      | `openrouter/openai/gpt-5-mini` | openrouter `openai/gpt-5-mini`             | 200 OK | 200 OK   |
| together        | `together/Qwen/Qwen3.5-9B`     | together `Qwen/Qwen3.5-9B`                 | 200 OK | 200 OK   |
| perplexity      | `perplexity/sonar`             | perplexity `sonar`                         | 200 OK | 200 OK   |
| deepseek-flash  | `deepseek-flash`               | together `deepseek-ai/DeepSeek-V4.1-Flash` | 200 OK | 200 OK   |
| deepseek-v4-pro | `deepseek-v4-pro`              | openrouter `deepseek/deepseek-v4-pro`      | 200 OK | 200 OK   |
| deepseek native | `deepseek/deepseek-flash`      | refused: `content-use:training`            | 403    | 403      |
| xai             | `xai/grok-4-fast`              | no key                                     | 401    | 401      |

### Testing a change without touching the live gateway

Run a second gateway from a copy of the config:

1. Copy `~/.aiproviderproxy/config.json` to a scratch folder; set
   `server.port` to e.g. 4180 and `proxy.enabled` to `false` (the Claude Code
   proxy port is already taken by the live gateway). Credentials point at
   absolute paths, so keys are not copied.
2. Start it with that folder as its home:
   `AIPP_HOME=<dir> AIPP_CONFIG_PATH=<dir>/config.json node dist/cli/aipp.js start`.
   Its history and routing log stay in `<dir>`.
3. `node scripts/provider-proof.mjs --base http://127.0.0.1:4180`.

## Troubleshooting

- **`fetch failed` at once, with `bad port`:** Node's fetch refuses the WHATWG
  "bad ports"; 4190 (ManageSieve) is one. Use another port.
- **curl to a provider hangs or fails with `CRYPT_E_REVOCATION_OFFLINE`:** a
  Claude Code session routed through aipp has `HTTPS_PROXY` set to the aipp
  proxy, which is not meant for other hosts. Use `--noproxy '*'` (and
  `--ssl-no-revoke` on Windows), or Node, which ignores `HTTPS_PROXY`.
- **403 `No eligible route ... content-use:<use>:<provider>/<account>`:** the
  provider has no `no-training` record. Add one with evidence, or name a host
  that has one.
- **403 `... region:denied:cn ...`:** a China-hosted provider (Z.ai,
  DeepSeek) and a project without `cn` in its regions; send
  `x-aipp-project` for an allowlisted project.
- **400 from Together, "Unable to access non-serverless model":** the model
  needs a dedicated endpoint; pick a serverless one from `GET /v1/models`.
- **400 from Google, "Function call is missing a thought_signature":** a
  gateway older than Task 89; see
  [Tool calls and thought signatures](#tool-calls-and-thought-signatures).
  "Corrupted thought signature" means a signature was altered on the way.
- **`x-aipp-transform: model(reliability)` on a success:** a retry after a
  connection error; the routing log shows whether the same model served it.

## Change log

- 2026-12-22: Gemini function responses are paired by name and grouped per
  turn; thinking tokens are counted; refused and malformed answers are
  visible; Ollama streams keep tool calls and usage; Gemini and Ollama errors
  502, 504 and 408 are retried and fall back like other providers' (Task 98).
- 2026-12-16: Gemini tool calls carry thought signatures (Task 89); before,
  any Gemini 3 request whose history had a tool call from the current turn
  failed with 400, including Claude Code sessions overflowing mid tool loop.

- 2026-12-16: Google billed; content-use records for Google, Z.ai, Together,
  Perplexity, xAI, OpenRouter (with `data_collection: deny`) and DeepSeek
  (`training`); DeepSeek models routed via Together and OpenRouter; bare
  `deepseek-*` ids resolve to DeepSeek; Perplexity key moved to
  `secrets.env`; `scripts/provider-proof.mjs` added. Config backups:
  `config.json.bak-20261216-contentuse`, `config.json.bak-20261216-perplexity`.
- 2026-12-15: content-use guard (Task 80); unknown providers refused until
  recorded.
