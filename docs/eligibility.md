# Eligibility records

An eligibility record says whether aipp may send a request as a given tuple:
provider, account and credential class (Task 34; PRD v2.3 sections 7.2 and
11). The records are hard filters. aipp checks every hop before dispatch,
including same-model retries, account rotations, downgrades and cross-provider
fallbacks. Only `allowed` is ever sent. `disallowed` and `unknown` are both
refused: an unknown is never a permissive default.

## The tuple

| Part         | Values                                                                                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `provider`   | A provider id, or `*` for any provider in a record.                                                                                                                                                                            |
| `account`    | The account label. `default` is the provider's single configured account. In a record, omitted means `default` and `*` means any account.                                                                                      |
| `credential` | `configured` (the operator's key), `client` (the caller's own key, forwarded only on a native primary route, see [subscription-credentials.md](subscription-credentials.md)), or `subscription` (a Claude subscription token). |

## Built-in records

With no configuration, aipp behaves as before, because three tuples are
allowed by earlier decisions:

- any provider, any account, `configured` credential (Task 24: an account
  exists only because the operator configured it);
- any provider, `default` account, `client` credential (Task 33);
- `anthropic`, `default` account, `subscription` credential (D-012, OD-2).

Anything else has no record and is `unknown`, for example a subscription
token sent to another provider, or a client key on a non-default account.

## Configuring records

Records in `routing.eligibility` override the built-in ones. The most
specific match wins: an exact provider beats `*`, then an exact account beats
`*`. Among equally specific records the first one wins.

```jsonc
{
  "routing": {
    "eligibility": [
      {
        "provider": "anthropic",
        "credential": "subscription",
        "status": "disallowed",
        "evidence": "company policy: no personal plans on work traffic",
        "reviewer": "owner",
        "date": "2026-12-09",
        "billingPool": "subscription",
      },
      {
        "provider": "anthropic",
        "account": "work",
        "credential": "configured",
        "status": "allowed",
        "evidence": "company API contract",
        "billingPool": "company-api",
      },
    ],
  },
}
```

`evidence`, `reviewer`, `date` and `billingPool` are recorded for audit and do
not affect the decision. An unknown field is a config error.

## Data regions per project

Task 69, owner decision of 2026-12-12: a hop is also checked against the data
region of its provider and model. China-hosted providers are refused unless
the request's project is allowlisted. The check runs with the eligibility
records on every hop, so a refused region is an exclusion like any other:

- it is recorded in `eligibility_exclusions`;
- a refused fallback is skipped;
- a request with no allowed hop gets a 403 naming
  `region:denied:<region>:project=<name>:<provider>`.

- **Project.** The `x-aipp-project` request header, which
  `aipp connect claude --project` writes. A missing or malformed value
  means no project, and the `default` list applies. The header is never
  forwarded upstream.
- **Regions.** Built in:
  - `us`: anthropic, openai, google, bedrock, xai, groq,
    together, fireworks, perplexity;
  - `eu`: mistral;
  - `cn`: deepseek, zai, moonshot, minimax, dashscope;
  - `local`: ollama.

  Some models need their own rule:
  - OpenRouter models of China-hosted vendors are `cn` (`deepseek/`,
    `moonshotai/`, `qwen/`, `z-ai/`, `thudm/`, `minimax/`, `baidu/`,
    `bytedance/`);
  - Bedrock `global.` inference profiles are `global`, meaning any commercial
    AWS Region.

- **OpenRouter** has no region of its own (Task 142). Models of the vendors aipp
  knows are `us` or `cn`; any other vendor, and `openrouter/auto`, is unknown and
  refused. Give one a region with a `models` entry.
- **Bedrock** has the region of its inference profile (`us.`, `eu.`, `apac.`,
  `jp.`, `au.`, `ca.`), else that of the AWS Region it is called in:
  `eu-central-1` is `eu` (Task 142).
- **Unknown region.** A provider with no known region is refused. Give a
  custom provider its region in `providers`.
- **Scope of the guard.** The project name is chosen on your own machine. The
  rule guards against accidents, such as client code reaching a provider it
  should not, not against a deliberate bypass.

```jsonc
{
  "routing": {
    "dataRegion": {
      "default": ["us", "eu", "global", "local"], // no project, or not listed
      "projects": {
        "aiProviderProxy": ["us", "eu", "global", "local", "cn"],
      },
      "providers": { "my-vllm": "local" }, // custom providers
      "models": [
        { "provider": "openrouter", "modelPrefix": "qwen/", "region": "us" },
      ],
    },
  },
}
```

A project's list replaces the default list. It does not add to it.

## Content use (Task 80)

Every request carries session content: prompts, files, tool output. Some
provider endpoints may use that content to improve their products and let
people read it, for example the Gemini API on a project without Cloud Billing
("Unpaid Services"). A content-use record states what a provider does with
content sent with aipp's configured key:

| `use`         | Meaning                                   | Dispatched |
| ------------- | ----------------------------------------- | ---------- |
| `no-training` | Not used for training (paid API terms).   | yes        |
| `training`    | May be used for training or human review. | no         |
| `unknown`     | Nobody has checked.                       | no         |

A provider without a record is `unknown`, and `unknown` is refused like
`training`: a provider whose policy is not known is assumed to train (owner
decision, 2026-12-15; Vercel AI Gateway's "disallow prompt training" uses the
same default). Built-in records:

| Provider    | `use`         | Evidence                                                          |
| ----------- | ------------- | ----------------------------------------------------------------- |
| `anthropic` | `no-training` | Commercial Terms: API content is not used to train models.        |
| `openai`    | `no-training` | API data is not used for training unless the organization opts in. |
| `bedrock`   | `no-training` | Bedrock does not use prompts or completions to train models.      |
| `google`    | `training`    | The key's project had no Cloud Billing on 2026-12-13.             |

Every other provider (DeepSeek, Z.ai, OpenRouter, Together, Perplexity, xAI,
...) is refused until a record says otherwise. To accept one, add a record
that states its policy and why:

```jsonc
{
  "routing": {
    "contentUse": [
      {
        "provider": "google",
        "use": "no-training",
        "evidence": "Cloud Billing enabled on the key's project",
        "date": "2026-12-16",
      },
    ],
  },
}
```

The current record per provider, with its evidence, is in
[providers.md](providers.md#content-use).

OpenRouter does not train on content itself, but by default it may route to
upstream providers that do. On aipp's key, aipp therefore sends
`provider.data_collection: "deny"` with every OpenRouter request, which limits
routing to providers that do not collect data; that is what makes a
`no-training` record for OpenRouter true. With the client's own OpenRouter key,
the client's own `provider` preferences are kept and `deny` only fills a gap.

DeepSeek's own API may train on content (its privacy policy lists training as
a purpose). The owner's choice (2026-12-16) is to keep it refused and reach
DeepSeek models through hosts that do not train: `models.overrides` maps
`deepseek-flash` to `together/deepseek-ai/DeepSeek-V4.1-Flash` and
`deepseek-v4-pro` to `openrouter/deepseek/deepseek-v4-pro`. A bare `deepseek-*`
name otherwise resolves to DeepSeek's own API.

Records match like eligibility records: `provider` and `account` may be `*`,
an omitted `account` means `default`, the most specific match wins and a
configured record overrides a built-in one, so a record can also withdraw a
built-in provider (`"use": "unknown"`).

The check covers hops on aipp's configured keys, which is where aipp decides
where content goes: routing, fallbacks, retries, the replay harness and the
council (both go through the gateway), and the candidates dynamic routing
proposes. A client's own credential is forwarded only to the provider it
belongs to, and the Claude subscription only to Anthropic, so that content
goes where the client was already sending it, under the client's own account
terms; those hops are exempt. A refused hop is excluded like any other, with
the reason `content-use:<use>:<provider>/<account>`.

## What happens to an excluded hop

- **Messages, Responses and Chat Completions** (`/v1/messages`,
  `/v1/responses`, `/v1/chat/completions`): the hop is skipped without an
  upstream call, like a cooling provider. A skipped account moves on to the
  provider's next account, as an auth failure would. Otherwise the next
  candidate is marked as a fallback from it with trigger `eligibility`. When no
  candidate remains, a not-dispatched `policy_rejected` event is recorded and:
  - if an earlier hop failed upstream (for example a 429 or a 5xx), the client
    gets that upstream error, as it would have without the fallback, with
    `retry-after` where the provider sent one. The response adds the header
    `x-aipp-eligibility-excluded` listing the excluded tuples. Clients retry a
    429 or 5xx but stop on a 403, so a short rate limit stays recoverable
    (owner decision Q10);
  - if nothing was sent upstream, the request fails with HTTP 403
    `permission_error` naming every excluded tuple. The OpenAI surfaces use the
    code `route_not_eligible`.
- **count_tokens** has a single hop. An excluded hop is refused with HTTP 403
  before dispatch.

Every attempt that follows a skipped hop carries the reasons, in the form
`eligibility:<status>:<provider>/<account>/<credential>`. They appear in:

- `routing.eligibilityExclusions` on the usage event;
- `extra.gateway.eligibility_exclusions` in the Tokemetry export;
- `eligibilityExclusions` in the routing log, for replay.

## Several accounts of one provider

Further API keys of a provider are configured under
`providers.<id>.accounts` (see [providers.md](providers.md#several-keys-for-one-provider)).
`providers.<id>.credential` is the account `default`; the others have the
label they are configured under, and records match them by it. A request on
the client's own credential is always on `default`.
