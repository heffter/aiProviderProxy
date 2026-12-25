# Tokemetry integration

Tokemetry is the optional usage-metrics backend. When enabled, the gateway
exports **content-free** usage metadata (model, token counts, cost estimate,
latency, routing) for each request to a single configured Tokemetry endpoint.
Prompts and responses are never included. Export is **off by default**.

## Enabling the exporter

```jsonc
{
  "integrations": {
    "tokemetry": {
      "enabled": true,
      "baseUrl": "https://tokemetry.example",
      "credential": { "type": "env", "name": "TOKEMETRY_API_KEY" },
      "machine": "my-laptop",
      "project": { "mode": "hash" },
    },
  },
}
```

- `baseUrl` — the Tokemetry ingest endpoint (the only export destination).
- `credential` — an env-var or file reference; never embedded in config.
- `machine` — the machine identity reported with each event (enrollment).
- `project.mode` — how the project dimension is reported: `raw`, `alias`,
  `hash` (default), or `omit`.

## How export works

- Every usage event is committed to a durable local **outbox** (SQLite) before
  any network attempt — commit-before-export, so nothing is lost on a crash.
- A batching exporter drains the outbox and POSTs the **v2 ingest envelope**
  (`{ "schema_version": 2, "events": [...] }`) to `POST <baseUrl>/api/v2/ingest/events`
  with a `Bearer` token. Each event is a `UsageEventV2` row (event kind, finality,
  sequence, provider request/response ids, routing, token counts); gateway-specific
  detail lives under the allowed `extra.gateway` namespace. The request path
  never blocks on export.
- **Retries (Task 103).** A failed export is retried with a delay that
  doubles from `retry.baseBackoffMs` (1 s) up to `retry.maxBackoffMs`
  (5 min). An event is given up, and moved to the dead-letter state, only
  after it has failed for `retry.maxAgeDays` (7 days): a Tokemetry outage of
  hours or days loses nothing, and the backlog is sent when the ingest is
  back. An outage, a rate limit, an expired token and an unknown error are
  all retried this way, and so is a 404 or 405, which comes from a proxy or a
  server being redeployed (Task 143). Only an event the server rejects as invalid
  on its own (poison: 400, 413 or 422) is dead-lettered at once; a rejected batch is split so that
  the valid events still go out. Before Task 103 an event was dead-lettered
  after five attempts, about half a minute of outage.
- **Dead events are kept, and can be sent again.** `aipp tokemetry redrive`
  lists the dead events per error; with `--apply` it puts them back in the
  queue with a fresh retry age.
- **Retention (Task 103).** Once an hour the exporter removes exported rows
  older than `retention.exportedDays` (7) and dead rows older than
  `retention.deadDays` (90) from the outbox; `0` keeps that kind forever.
  Pending rows are never removed. The request ids of removed exported rows
  are kept, so a later backfill still knows they were delivered. Removing a
  dead row gives up an event that was never delivered: the gateway logs how
  many, and `aipp tokemetry status` reports them as `expired`. Before, the
  outbox only grew.
- **Two gateways on one outbox (Task 103).** Rows claimed for an export are
  leased to the claiming process for `claimLeaseSeconds` (120), so a second
  process does not send them too. If a process dies mid-export, its rows are
  sent by another once the lease ends. An export that takes longer than the
  lease can be sent twice; Tokemetry upserts by event id, so that is a
  redundant request, not a double count.
- **Unknown usage (Task 32).** When a provider reports no usage, aipp records
  the attempt with null token counts and provenance `uncertain`, and prices it
  nowhere. Tokemetry's v2 counters cannot be null, so the wire still carries 0
  and `provenance: local_estimate`, exactly as before. The honest state travels
  as `extra.gateway.usage_provenance` (`observed`, `estimated`,
  `abort-estimated`, `uncertain` or `provider-billed`) and
  `extra.gateway.usage_uncertain`. A transcript-collector record for the same
  request id still wins under keep-max dedup. A complete upstream error (for
  example a 429) is not unknown: nothing was generated, so it goes out as zero
  tokens with provenance `estimated` and `usage_uncertain: false`, and does not
  count as a call with unknown usage. Whether Tokemetry should model
  unknown usage natively is its decision (PRD OQ-003).
- **Uncached input (Q9).** Tokemetry prices `input_tokens` and
  `cache_read_tokens` separately, so `input_tokens` is always the input
  without cache reads. Anthropic reports it that way. OpenAI, Z.ai, Bedrock,
  Google and OpenAI-compatible providers count cached tokens inside the prompt,
  so aipp subtracts the cache reads before export. Before this fix their cached
  tokens were billed twice in Tokemetry.
- **Advisor sub-inferences (Task 32.4).** With Anthropic's beta advisor tool,
  the top-level counters are the executor's tokens only. Advisor iterations
  are billed at the advisor model's rate, so they are not folded into the
  counters; they travel as `extra.gateway.sub_inferences` (one entry per
  model: `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`,
  `cache_write_tokens`).
- **Pricing snapshot (Task 25).** With budgets or anomaly alerts on, aipp reads
  Tokemetry's current rate cards from `GET /api/v2/pricing` (scope
  `pricing:read` or `query:read`) into a local, expiring snapshot used only for those estimates.
  Tokemetry stays the pricing authority. See [docs/budget.md](../budget.md).
- `aipp tokemetry status` shows exporter health: queue depth and the age of
  the oldest pending event, the exported total (rows removed by retention
  included), the dead-lettered count, and the expired count when it is not
  zero. `aipp tokemetry dlq` lists dead-lettered events; their stored error
  records are redacted.
- `aipp tokemetry backfill` (Task 91) rebuilds requests Tokemetry never
  received from `history.jsonl`: one final `attempt` event per request, with
  an event id derived from the history entry, queued in the outbox. It skips
  subscription traffic (the collector's), requests already in the outbox, and
  anything outside `--since`/`--until`. Dry run unless `--apply`. History
  records no protocols, streaming flag or tool calls, so those go out as
  `unknown`, `false` and `0`, and `extra.gateway.backfilled_from` is `history`.

## Size limits

Two settings bound what the exporter sends and stores (Task 127).

**`batchMaxBytes` (1 MB): the largest request.** One flush claims up to
`batchMaxEvents` events and sends them in as many requests as it takes
to keep each request body within the limit, in order. Each request
succeeds or fails on its own. An event that is larger than the limit by
itself is sent alone; the server's answer decides what happens to it.

**`queueMaxBytes` (50 MB): the largest outbox.** The size counted is the
database pages in use, not the file size: SQLite does not shrink a file
after rows are deleted, it reuses the freed pages. When a new event
arrives and the outbox is at the limit:

1. Exported rows are removed, whatever their age. They are finished; the
   request ids are kept, as with retention.
2. If the outbox is still at the limit, the event is refused. It is not
   stored, the refusal is counted, and the request that produced it is
   not affected.

Pending and dead rows are never removed to make room. This is the
OpenTelemetry Collector's default for a full queue (new data is refused);
dropping the oldest events would lose undelivered ones without a trace.

A refusal is reported: the gateway logs one warning each time the outbox
becomes full, and `aipp tokemetry status` shows the total:

```
  refused:  12 (the outbox was full; aipp tokemetry backfill queues them again from the request history)
```

A refused request is still in the request history. When the backlog has
been exported, `aipp tokemetry backfill --apply` queues what the outbox
does not have. Two limits: backfill leaves subscription requests out (the
collector reports them), and it can only queue what the history still
holds. `aipp tokemetry backfill` honours the limit too: it stops when
the outbox is full and says how many requests it queued.

As a rough guide, an event of 2 kB takes about 5 kB of pages, so the
default holds on the order of 10,000 such events.

## Window readings as limit snapshots (Task 67.3)

The subscription windows the gateway reads from responses
([subscription-windows.md](../subscription-windows.md)) can be pushed to
Tokemetry's `POST /api/v2/ingest/limits`. It is off by default and
independent of the usage export above:

```jsonc
"integrations": {
  "tokemetry": {
    "baseUrl": "http://127.0.0.1:8787",
    "limits": {
      "enabled": true,
      // A token with only the ingest:limits scope. Falls back to the
      // integration's credential when left out.
      "credential": { "type": "file", "path": "C:\\Users\\me\\.aiproviderproxy\\tokemetry-limits.token" }
    }
  }
}
```

Each record is a `LimitSnapshotV2`:

- `provider` is `anthropic` for the Claude plan and `openai` for a
  ChatGPT-login Codex (Task 47).
- `window_kind` uses the collector's names: `five_hour`, `seven_day` (and
  `seven_day_opus` and the like) for Claude, `primary` and `secondary` for
  Codex, so the two streams can be compared.
- `utilization_pct` is a percentage, `resets_at` the window's reset.
- `account` is aipp's one-way fingerprint of the organization or account id;
  no credential or raw id is sent.
- `source` is `{type: gateway, name: aiproviderproxy, version}` and
  `provenance` is `official`: the numbers are the provider's own headers. The
  gateway source keeps this stream apart from the collector's poll, which
  stays as a cross-check covering devices that do not use the gateway.

Only windows whose utilization or reset changed are sent, at most one batch
per export interval (5 s), plus a final flush on shutdown. Tokemetry also
drops snapshots that arrive faster than its per-source minimum interval. A
network error, 429 or 5xx keeps the batch for the next interval; any other
4xx drops it with a warning: for 401/403 it points at the token and its
`ingest:limits` scope, otherwise it quotes Tokemetry's first validation
error. The request body is `{ "schema_version": 2, "snapshots": [...] }`;
until 2026-12-17 the envelope lacked `schema_version` and Tokemetry answered
422 to every batch.

## Deduplication

`event_id` is the provider request id when available, else a deterministic hash
of the request identity, so the same logical request is counted once even when
both the proxy and a transcript collector observe it. Snapshots of one attempt
share the `event_id`; the final wins. See
[../architecture/tokemetry-dedup.md](../architecture/tokemetry-dedup.md).

Cache hits consume no provider tokens and are excluded from export entirely.

## Machine enrollment and exporter ops

1. Set `machine` to a stable identifier per host.
2. Provide the credential via env or file (owner-only).
3. Start the gateway; the exporter runs in-process.
4. Check `aipp tokemetry status` periodically; a growing queue or non-zero DLQ
   indicates the endpoint is unreachable or rejecting events.

## Live validation

Verified end to end against a running Tokemetry server. The harness
(`test/live/tokemetry-live.mjs`, not part of the gate) drives the real
gateway -> outbox -> batcher pipeline and checks ingest, server-side dedup, and
the mapper output:

```bash
npm run build
TOKEMETRY_URL=http://127.0.0.1:8787 TOKEMETRY_TOKEN=tkm_... \
  node test/live/tokemetry-live.mjs
```

The reconciliation to the real contract happened here: the exporter now targets
the **v2** ingest endpoint (`/api/v2/ingest/events`) with the `UsageEventV2`
shape and the `extra.gateway` namespace (the earlier v1-shaped payload was a
placeholder). Idempotency is by `event_id`: re-posting the same event returns
`duplicate: 1` (one `usage_events` row).

### Live run log

| Date       | Server                    | Surfaces                  | Result                            | Dedup                                                                                |
| ---------- | ------------------------- | ------------------------- | --------------------------------- | ------------------------------------------------------------------------------------ |
| 2026-07-27 | local v2 (migration 0027) | Messages, Chat, Responses | flush exported 3/3, dead 0        | re-post same `event_id`: accepted 1 then duplicate 1                                 |
| 2026-12-17 | local v2, live use        | Claude Code proxy         | 3 batches, 3 accepted, 0 rejected | all 3 merged with the collector's reports (`source_ids` [1, 4]); no request id twice |

Export was switched on for daily use on 2026-12-17 with a token labelled
`aipp-gateway`: scopes `ingest:events` and `pricing:read` (the same credential
fetches prices), source allowlist `aiproviderproxy`. Window readings use their
own `ingest:limits` token (`integrations.tokemetry.limits.credential`).

## Cross-source overlap check (AC-006)

The run above proves the dedup **mechanism**: one source posting the same event
twice yields `duplicate: 1`. It does not exercise the case the mechanism exists
for — the proxy **and** the Claude Code transcript collector independently
reporting the same upstream request (see
`docs/architecture/tokemetry-dedup.md`, D-002).

`test/live/tokemetry-overlap.mjs` covers that, in two modes:

```bash
npm run build

# Synthetic: the proxy report is real (driven through the actual
# gateway -> outbox -> batcher pipeline); the collector report is a stand-in
# posted with the same event_id. Needs only a server + token.
TOKEMETRY_URL=http://127.0.0.1:8787 TOKEMETRY_TOKEN=tkm_... \
  node test/live/tokemetry-overlap.mjs

# Real collector (the AC-006 run): nothing is synthesized. Run a Claude Code
# session through the gateway (export enabled, same machine name as the
# collector) with the transcript collector up, wait one collector poll, then:
AIPP_HOME=<the gateway home> \
  TOKEMETRY_URL=http://127.0.0.1:8787 TOKEMETRY_TOKEN=tkm_... \
  TOKEMETRY_MACHINE=<the machine id the session reported under> \
  node test/live/tokemetry-overlap.mjs --real-collector
```

Both modes assert the same invariant: **exactly one `usage_events` row per
shared `event_id`**. The real-collector mode takes the proxy's side from the
gateway's own outbox (every exported `event_id`), reads the server's rows
through `/api/v2/attempts`, and also requires that the collector reported at
least one of those events. The harness prints a ready-to-paste run-log row.

The parts that do not need a server are covered in the gate by
`test/integrations/tokemetry/cross-source-overlap.test.ts`: that a provider
request id survives end to end into `event_id` (so the two sources agree on the
key at all), that two differently-shaped reports sharing an id collapse to one
row, and that a fallback hash id cannot collide with a collector report.

### Overlap run log

| Date       | Mode           | Result | Notes                                                                                                                                                                                                                                                                                                                                                                 |
| ---------- | -------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-11 | real collector | PASS   | One `claude -p` request (Haiku 4.5, subscription passthrough) through the gateway. Gateway and collector both reported `event_id` `req_011Chv6q5GAJgd6YyAmEAwKi`; the server holds one row. The kept row is the collector's alone: the gateway's `logical_request_id`, `requested_model`, `routed_model` and latency are not coalesced in (OQ-001, server side open). |
