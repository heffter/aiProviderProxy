# Provider balances

`aipp balance` shows how much money is left on each provider account aipp
uses. It only reads; it spends nothing.

```text
$ aipp balance
openai      ~$37.40 left  estimate: $40.00 on 2026-12-01 - $2.60 via aipp  aipp this month $2.60
openrouter  $8.60 left ($10.00 in, $1.40 used)  live: openrouter /credits  aipp this month $0.00
deepseek    $9.99 left  live: deepseek /user/balance  aipp this month $0.00
together    unknown  set providers.together.prepaid to estimate  aipp this month $0.00
```

Each line is one of three kinds:

- **Live.** The provider reported the balance itself, read with the
  configured key from the provider's own API host. Two providers offer this
  to an ordinary key: DeepSeek (`/user/balance`) and OpenRouter (`/credits`).
  With another `baseUrl` for the provider the key belongs to that server, so it is
  not sent to the vendor and the line is an estimate or unknown (Task 142).
- **Estimate (`~`).** You entered what was on the account and when. aipp
  subtracts the spend it recorded for that provider since then, counting a
  call of unknown cost at its full reserved amount. Spend made with the same
  key outside aipp is not seen, so check against the provider's dashboard
  from time to time and move the entry forward.
- **Unknown.** No balance endpoint and no prepaid entry.

Every line also shows what aipp spent on the provider this month.

## Prepaid entries

```jsonc
{
  "providers": {
    "together": { "prepaid": { "amountUsd": 50, "asOf": "2026-12-14" } },
    "openai": { "prepaid": { "amountUsd": 40, "asOf": "2026-12-01" } },
  },
}
```

`asOf` is a date or a date-time with offset. The budget ledger keeps
per-request rows for `budget.retentionDays` (90 by default), so an `asOf`
older than that undercounts.

## Why most providers are estimates

As of 2026-12-14, no balance endpoint usable with an inference key exists
for OpenAI, Anthropic, Google Gemini, Together, Perplexity, Fireworks,
Mistral or Amazon Bedrock. OpenAI and Anthropic report spend through admin
keys only, and Google and Bedrock through their cloud billing. Unofficial
console endpoints (Perplexity, Z.ai) are not used: they are undocumented and
would send the key to a host other than the API.

## When there is no estimate, or only an upper bound

An estimate is the prepaid amount minus the spend in the budget's ledger, so it
needs `budget.enabled`. While budgets are off nothing is recorded, and the line
says so instead of showing the full amount (Task 146). The report adds "at most
that" when calls without a known price are missing from the sum, or when the first
call on record is later than `asOf`: budgets were turned on later, or older rows
were compacted. A time without budgets in between cannot be seen in the ledger;
what was spent in it is missing without a note. "This month" is the UTC month, as for the
budget.
