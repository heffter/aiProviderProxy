# Budgets and cost estimates

aipp can enforce spend ceilings (`budget`) and alert on cost anomalies
(`anomaly`, `alerts`). Both need a price per token. Tokemetry is the pricing
authority ([D-013](architecture/decisions/D-013-pricing-authority.md)). aipp
keeps a local, versioned snapshot of Tokemetry's current rate cards and uses
it only to estimate cost for these decisions (Task 25). Tokemetry reprices
every exported event itself.

## Configuration

```jsonc
{
  "budget": {
    "enabled": true,
    "dailyUsd": 50,
    "hourlyUsd": 10,
    "perRequestUsd": 2,
    "onBreach": "downgrade",
    // Fetch prices from Tokemetry (default true), refreshed every hour.
    "useTokemetryPricing": true,
    "pricingTtlMinutes": 60,
  },
  "integrations": {
    "tokemetry": {
      "enabled": true,
      "baseUrl": "http://127.0.0.1:8787",
      "allowPrivateNetwork": true,
      // The token needs the query:read scope for pricing (and ingest scopes
      // for export).
      "credential": { "type": "env", "name": "TOKEMETRY_TOKEN" },
    },
  },
}
```

The snapshot is fetched only when budgets or anomaly alerts are on. It needs
`integrations.tokemetry.baseUrl` and a credential. A loopback Tokemetry also
needs `allowPrivateNetwork`, because every outbound call goes through the
egress guard.

## How the snapshot works

- aipp fetches `GET <baseUrl>/api/v2/pricing?active_on=<today>` with the bearer
  token. From the rate cards it keeps the base price for each model: USD,
  realtime mode, no region, service tier or context bracket.
- It saves the result to `~/.aiproviderproxy/pricing-snapshot.json`, so a
  restart has prices at once.
- When the snapshot expires (`pricingTtlMinutes`), it is refreshed in the
  background. A failed refresh keeps the previous snapshot and records the
  error. No request ever waits for pricing.
- Prices per category are input, output, cache read, and the two Anthropic
  cache-write tiers.
  - Anthropic reports input excluding the cache, so the categories add up.
  - OpenAI-format providers report cached tokens inside the prompt count, so
    fresh input is the prompt minus the cache reads.
  - Advisor sub-inferences are priced at the advisor model.

## Unpriced is not free

There is no built-in price table. A model that is not in the snapshot is
unpriced, as is a cost category that has tokens but no price. Such an event is
counted as `unpricedEvents` in the budget status and is not added to spend. It
is never booked as $0. Anomaly detection skips it.

Two other cases are kept out of spend:

- Unknown usage (Task 32) is counted as `uncertainEvents`.
- Traffic on a Claude subscription (Task 33) is counted as
  `subscriptionEvents`. Its API-price equivalent is kept apart as
  `subscriptionEquivalentUsd`, because it is not API spend.

The budget status includes `pricing`: `knownModels`, `fetchedAt`, `expiresAt`,
`stale` and the last refresh error.

## Pre-flight estimates

`POST /v1/estimate` uses the snapshot price when it has the model, and an
advisory built-in table otherwise. The response says which one it used in
`pricing_source` (`tokemetry` or `advisory`).
