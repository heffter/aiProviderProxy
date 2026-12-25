# Per-provider limits and subscription settings

Owner decision, 2026-12-12 (Task 77). Settings for each provider and each
subscription live in `config.json`, next to the provider entry they belong
to. Keys stay out of it: they are referenced from `secrets.env` (see the
README, `credential`).

## Provider limits

```jsonc
{
  "$schema": "C:/devel/aiProviderProxy/assets/config.schema.json",
  "providers": {
    "zai": {
      "credential": {
        "type": "dotenv",
        "path": "C:/Users/me/.aiproviderproxy/secrets.env",
        "name": "ZAI_API_KEY",
      },
      "limits": {
        "budgetUsd": 20, // USD per period
        "period": "1mo", // 1d | 7d | 30d | 1mo (default 1mo)
        "rpm": 60, // requests per minute
        "tpm": 400000, // tokens per minute, cached input included
        "models": ["glm-5.3", "glm-flash*"], // trailing * matches a prefix
        "alertThresholds": [50, 80, 95], // percent of budgetUsd (default)
      },
    },
  },
}
```

Every field except `period` and `alertThresholds` is optional; leave one out
and that limit does not apply.

- **Over a limit, the provider is skipped, not failed.** The hop is removed
  from routing like any ineligible hop, so a cascade or fallback still
  answers. The skip is listed in `x-aipp-eligibility-excluded` as
  `limits:<budget|rpm|tpm|model>:<provider>`. Only when no hop is left is the
  request refused (403, the reason in the body), and nothing is sent. This
  is how Bifrost treats provider-level budgets; LiteLLM's
  `provider_budget_config` is the same idea.
- **Periods.** `1d` is the UTC day and `1mo` the UTC calendar month; both
  start from zero when the next one begins. `7d` and `30d` roll: they cover
  today and the days before it, by UTC day.
- **Only API spend counts.** A request on your Claude subscription costs
  nothing extra and is never limited or booked here; subscriptions have
  their own windows (below). Spend is priced from the Tokemetry rate-card
  snapshot. An unpriced call books nothing but still counts as a request and
  its tokens.
- **Per-minute limits are counted when an attempt finishes**, so requests
  already in flight can carry a burst past `rpm` or `tpm` by their number.
  `budgetUsd` counts them at their estimated cost (Task 143), and an answer that
  ended without usage is booked at that estimate.
- **Alerts.** Crossing a threshold raises one alert per provider, period
  and threshold: the highest one crossed, through the usual alert channels
  (`aipp alerts`, webhook), and a line in the gateway log.
- **State.** Spend is kept per UTC day in `provider-limits.json` in the aipp
  home, so a restart keeps it. Days older than 62 days are dropped. Deleting
  the file resets the spend.

## Subscription settings

```jsonc
{
  "subscriptions": {
    "claude": {
      "softLimit": 0.7, // overrides routing.dynamic.softLimit
      "hardLimit": 0.95, // overrides routing.dynamic.hardLimit
      "alertThresholds": [70, 90], // overrides subscriptionWindows.thresholds
    },
  },
}
```

`claude` is the Claude plan used through OAuth passthrough. `codex` is the
ChatGPT plan behind the Codex pass-through (Task 47); only its
`alertThresholds` applies today, because Codex traffic is never routed.
Each field overrides the global setting named in its comment; leave it out
to keep the global one.

## Editor support

`assets/config.schema.json` is the JSON Schema of `config.json`, generated
from the schema aipp validates with, so it cannot disagree with it. Point
`"$schema"` at it, as above, and VS Code (and other editors) autocomplete and
check every key, including these. `aipp config schema` prints the current
schema; a test fails when the committed copy is out of date.

`tpm` counts every token once: input, cached input and output. Most providers count
cached tokens into the input they report, and aipp does not add them again
(Task 146).
