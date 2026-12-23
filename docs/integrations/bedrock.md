# Amazon Bedrock and Amazon Ergo

Task 39 (PRD s8.2, M1). aipp relays OpenAI Responses and Chat Completions
traffic to Bedrock's OpenAI-compatible endpoint, so Codex can use Amazon Ergo
with no translation. Claude Code reaches Ergo through aipp's Anthropic to Chat
Completions translation (Task 53, which replaced task 40's AI SDK executor by
owner decision Q15).

## Verdict: go, pending one live run

- The relay is enabled and covered by fixtures: text, tools, streaming,
  cancellation, a malformed stream and a throttling error.
- The fixtures are **synthesized from the documented OpenAI wire formats.
  They were not recorded from Bedrock**: no live call was made, because no
  approved test content or provider-side spend limit exists yet.
- The decision becomes final after the owner's live run (below). If that run
  fails, the fallback is the translated path of task 40.

## Facts used (revalidated 2026-12-10)

Sources: the Bedrock model card for Amazon Ergo
(`model-card-amazon-ergo-1-0.html`), the Bedrock user-guide pages on the
Responses API and Chat Completions, and the Ergo product page.

| Topic          | Fact                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Endpoint       | `https://bedrock-runtime.{region}.amazonaws.com/openai/v1`, marked "recommended". Ergo is listed on `bedrock-runtime` only.                |
| APIs           | Responses, Chat Completions (also Converse and InvokeModel, which aipp does not use).                                                      |
| Model ids      | `us.amazon.ergo-1.0` (US Regions only), `global.amazon.ergo-1.0`. In-Region inference (`amazon.ergo-1.0`) is not supported.                |
| Auth           | A Bedrock API key as `Authorization: Bearer`, from `AWS_BEARER_TOKEN_BEDROCK`. SigV4 also works, and aipp signs with it when no API key is set (Task 107). |
| `store`        | Defaults to `true`, which keeps input and output for 30 days in the serving Region. A global profile may store in any Region it routes to. |
| Data retention | The model card says Ergo runs with zero data retention. It does not say whether that overrides `store: true`.                              |
| Limits         | 1M-token context, 131,072 output tokens. Reasoning cannot be turned off: `reasoning_effort: "none"` returns 400.                           |
| Prompt caching | Implicit and explicit caching; cache writes have a 30-minute TTL.                                                                          |

Prices per 1M tokens (Standard tier; Flex and Batch are the same):

| Profile  | Input | Output | Cache read | Cache write |
| -------- | ----- | ------ | ---------- | ----------- |
| `global` | $1.00 | $3.00  | $0.03      | $1.25       |
| `us`     | $1.10 | $3.30  | $0.033     | $1.375      |

## What aipp does

- **Model names.**
  - `ergo`, `ergo-1.0` and `amazon.ergo-1.0` resolve to `us.amazon.ergo-1.0`.
  - `ergo-global` resolves to the global profile.
  - Any inference-profile id (`us.…`, `global.…`) or `bedrock/<id>` goes to
    Bedrock as written.
- **Region choice.** The US profile is the default: its data stays in US
  Regions. The global profile is about 10% cheaper and may serve, and with
  `store: true` keep, data in any commercial Region. There is no EU profile,
  so aipp offers no EU-only Ergo route.
- **`store: false` on every Responses request.** Even if the client asks to
  store, aipp sends `false` and declares the change in `x-aipp-transform`.
  The consequence is that `previous_response_id` cannot be used, and aipp
  already rejects it. Codex sends full input with encrypted reasoning items, so
  it needs neither.
- **Credentials.**
  - Only the configured Bedrock key is sent.
  - The client's own credential (for example Codex's OpenAI key) never
    travels to AWS, in any credential mode, so the hop is recorded as
    `configured`.
  - Configure the key with `AWS_BEARER_TOKEN_BEDROCK` or
    `providers.bedrock.credential`.
- **Region config.** Use `providers.bedrock.region`. Otherwise `AWS_REGION` or
  `AWS_DEFAULT_REGION` is used, and failing those `us-east-1`. A malformed env
  Region is ignored. `providers.bedrock.baseUrl` overrides the URL, for
  example for a VPC endpoint.
- **Usage.**
  - Usage follows the OpenAI shape: cached tokens are a subset of the input
    count.
  - Pricing subtracts them once (fresh input is input minus cached).
  - Reasoning tokens are recorded.
  - A stream that ends without a usage report is recorded as `uncertain`,
    never as zero.
- **Continuation guard.** Encrypted reasoning that Ergo returned is replayed
  to Bedrock on the next turn. It is never replayed to OpenAI or translated
  elsewhere; see [sessions.md](../sessions.md).
- **Errors.** Bedrock's own error status, body and `retry-after` are relayed
  to the client.

## Codex configuration

```toml
# ~/.codex/config.toml
model          = "ergo"
model_provider = "aipp"

[model_providers.aipp]
name     = "aiproviderproxy"
base_url = "http://127.0.0.1:4100/v1"
wire_api = "responses"
env_key  = "OPENAI_API_KEY"   # any value; aipp sends its own Bedrock key
```

```bash
export AWS_BEARER_TOKEN_BEDROCK=...   # a Bedrock API key
aipp start
```

## Owner live run (open)

This run decides the final go or no-go. Before it:

1. Set a provider-side spend limit (an AWS Budgets action) and use test content
   you approve.
2. With Codex configured as above, run one short task that uses a tool.

Then check:

- The aipp event shows `provider: bedrock` with non-zero `inputTokens` and
  `outputTokens`, and `cacheReadTokens` on a repeated turn.
- The second turn succeeds with Ergo's encrypted reasoning replayed. Bedrock
  must accept `encrypted_content` with `store: false`; the docs do not say so
  explicitly, and this is the main open risk.
- From Claude Code with `model: "ergo"` and extended thinking on, Bedrock
  accepts the `reasoning_effort` aipp sends (`low`, `medium` or `high`, from
  the thinking budget). The model card lists only that `none` is refused.
- The usage field names match the OpenAI shape. The Bedrock pages show no
  usage example.
- The streamed events match the fixtures in
  `test/gateway/bedrock-relay.test.ts`; record the real stream to replace
  them.

## Claude Code with Ergo (Task 53)

Point Claude Code at aipp as usual and select `ergo` (or `ergo-global`) as the
model. aipp translates Messages to Bedrock's Chat Completions:

- A `thinking` budget becomes `reasoning_effort`: under 4,000 tokens `low`,
  under 16,000 `medium`, otherwise `high` (the buckets used for GLM). Without
  thinking, nothing is sent and Ergo keeps its default; `none` is never sent,
  because Ergo rejects it.
- In a streamed answer, reasoning text that Bedrock sends as
  `reasoning_content` (or `reasoning`) reaches Claude Code as an unsigned
  thinking block; aipp never fabricates an Anthropic signature. A non-streamed
  answer carries no reasoning text. Whether Bedrock streams Ergo's reasoning
  at all is not documented; the live run shows it.
- Usage comes back in Anthropic form: cached prompt tokens as
  `cache_read_input_tokens`, with `input_tokens` excluding them, so Claude
  Code's cost display is right.
- Fixtures: `test/gateway/ergo-claude-code.test.ts` (synthesized, like the
  Codex ones).

## Deferred

- `previous_response_id` binding (DF7). SigV4 signing was added in Task 107; see [claude-platforms.md](claude-platforms.md) for Claude models on Bedrock.
- Pricing comes from the Tokemetry rate-card snapshot. Tokemetry's curated
  official prices list `bedrock/us.amazon.ergo-1.0` and
  `bedrock/global.amazon.ergo-1.0` (input, output and cache read) since
  2026-12-10. They reach a running Tokemetry through its price import
  (`POST /api/v2/pricing/import`, dry run then apply); until then budgets
  treat Ergo as unpriced. Cache writes are not priced, because the
  OpenAI-compatible API reports no cache-write count.
