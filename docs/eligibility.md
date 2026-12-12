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
  - `us`: anthropic, openai, google, bedrock, xai, openrouter, groq,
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

## Not yet wired

Multiple accounts for one provider (`TokenPool` / `accountsFor`) are not
composed into the runtime yet. That subtask starts when a second account is
configured. Until then the account is always `default`. The filter already
checks account labels and skips a disallowed account during rotation, which
the tests cover with an injected account list.
