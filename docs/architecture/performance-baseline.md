# Performance baseline

Epic AIPP-13, subtask 13.1 (NFR-PERF-001..006). Numbers from the benchmark at
`test/perf/benchmark.test.ts`, which measures the gateway's own overhead and the
telemetry hot paths against a near-zero mock transport (so provider latency is
excluded). The benchmark is not part of the coverage gate; run it explicitly
with the default config (the gates config does not include `test/perf`, so
the command previously documented here found no test files):

```bash
npx vitest run test/perf/benchmark.test.ts --silent=false --reporter=verbose
```

## Results

Measured on the primary Windows development machine (Node.js, in-memory SQLite,
2000-iteration samples after a 200-iteration warm-up).

| Metric                                | Target (NFR-PERF)  | Measured (p95)          | Result |
| ------------------------------------- | ------------------ | ----------------------- | ------ |
| Non-streaming gateway overhead        | p95 < 50 ms        | **0.03 ms**             | pass   |
| Outbox insert (commit-before-export)  | p95 < 5 ms         | **0.02 ms**             | pass   |
| Exporter drain throughput (synthetic) | >= 1000 events/sec | **~160,000 events/sec** | pass   |

Representative single run:

```
[perf] non-streaming overhead p50=0.016ms p95=0.026ms p99=0.070ms
[perf] outbox insert          p50=0.010ms p95=0.020ms p99=0.064ms
[perf] exporter throughput    160726 events/sec (5000 in 0.031s)
```

## Measurement of 2026-12-23 (Task 108)

Taken before and after the three per-surface request loops became one, on
the same Windows machine, three alternating runs each:

| Metric                            | Before            | After             |
| --------------------------------- | ----------------- | ----------------- |
| Non-streaming overhead, p50       | 0.177 to 0.193 ms | 0.183 to 0.197 ms |
| Non-streaming overhead, p95       | 0.265 to 0.288 ms | 0.279 to 0.297 ms |
| Streaming relay (205 chunks), p50 | 2.48 to 2.84 ms   | 2.63 to 2.93 ms   |

The change is inside the spread between runs. Both columns are about ten
times the 0.03 ms recorded above when the benchmark was first written. That
difference predates this measurement and was not investigated here; the
request path has gained per-hop eligibility, cooldown, continuation and
session steps since. The figure remains far below the 50 ms target.

## Notes

- The gateway's per-request overhead (parse -> route -> translate -> emit) is
  three orders of magnitude under the 50 ms budget; provider round-trip time
  dominates real latency, as intended.
- Streaming TTFT overhead is bounded by the same parse/route path plus the
  per-frame decode/translate/encode cost. Since Task 17 no stream is buffered:
  a verbatim upstream is forwarded byte for byte as chunks arrive, and a
  translated upstream is decoded and re-encoded one frame at a time, so client
  TTFT tracks upstream TTFT rather than upstream completion. The gateway adds
  one SSE reframe plus one encode per event, far inside the 100 ms budget. A
  live TTFT measurement against a real upstream is part of the release
  acceptance run (AC).
- The two exceptions still reconstruct from a completed body, because they have
  no incremental translator: Gemini and Ollama chat upstreams. Their streaming
  clients see the whole transcript at completion.
- A streaming request's usage event is emitted when the stream ends, not when it
  is dispatched: the token counts arrive in the upstream's trailing frames. The
  event therefore lands after the response body has been fully written, which is
  the correct ordering for telemetry but means a streamed request's usage is not
  observable mid-flight.
- The outbox is a synchronous commit-before-export SQLite insert; its p95 is far
  under the 5 ms budget, so telemetry never gates the request path.

Re-run this benchmark and update the table if the request path or the outbox
schema changes materially.

## Streaming relay (Task 104)

Task 104 added a streaming benchmark (`streaming relay overhead` in
`test/perf/benchmark.test.ts`): one native Messages stream of 205 chunks
through the gateway, with an upstream that answers at once. It was measured
before and after the task's changes to the stream path (a wrapper that
reports failures and the first chunk, success recorded at the end of the
stream, the truncation check), on the same machine, 2026-12-23, two runs each:

| Metric                           | Before         | After            |
| -------------------------------- | -------------- | ---------------- |
| Streaming relay, 205 chunks, p50 | 1.78 – 2.65 ms | 2.78 – 2.86 ms   |
| Streaming relay, 205 chunks, p95 | 2.75 – 3.34 ms | 3.34 – 3.41 ms   |
| Per chunk, p50                   | 9 – 13 us      | 13.6 – 13.9 us   |
| Non-streaming overhead, p50      | 0.169 ms       | 0.168 – 0.169 ms |
| Non-streaming overhead, p95      | 0.24 – 0.25 ms | 0.26 – 0.27 ms   |

The "before" runs varied by half between themselves, so the cost of the
change cannot be read more precisely than this: at most about one millisecond
on a 205-chunk stream, a few microseconds per chunk. The non-streaming
numbers in this table are from the same runs and are higher than the table at
the top of this page, which was measured earlier on another build; they are
comparable with each other, not with that table.

The reframer's cost for one large frame is covered by a test instead of a
benchmark (`does not rescan a long frame for every chunk` in
`test/gateway/sse.test.ts`): a 4 MB frame in 4000 chunks took 5.9 s when
every chunk rescanned the whole frame, and passes a one-second bound now.

## Outbound secret scan (Task 120)

Measured 2026-12-23 with a scratch build, median of 15 runs, on request
bodies built from this repository's sources. The scan runs only for a
hop that leaves the provider the request named, once per request.

| Body    | Built-in rules | With the generic rule |
| ------- | -------------- | --------------------- |
| 20 kB   | 0.15 ms        | 0.7 ms                |
| 210 kB  | 1.4 ms         | 7.4 ms                |
| 1.24 MB | 8.4 ms         | 38 ms                 |
| 2.87 MB | 18 ms          | 91 ms                 |

- The first version ran one regular expression per rule: 22 ms at 1.24
  MB. Joining the rules into one expression brought it to 8.4 ms. A
  substring check per rule before its expression was not faster.
- Against the 50 ms overhead budget the built-in rules leave room for
  bodies of several megabytes. The generic rule, off by default, uses
  most of the budget at 1.24 MB.
- A request that stays with its provider is not scanned and pays
  nothing.

## Spend admission (Task 36)

`test/perf/admission.test.ts` measures the per-hop cost of soft admission on a
file database (WAL). Each admission is one `BEGIN IMMEDIATE` transaction that
also commits the dispatch intent. better-sqlite3 runs it on the event loop, so
the event-loop lag below is the real cost to other requests.

```bash
npx vitest run test/perf/admission.test.ts --silent=false --reporter=verbose
AIPP_PERF_SYNC=normal npx vitest run test/perf/admission.test.ts --silent=false --reporter=verbose
```

Measured 2026-12-09 on the Windows development machine (Intel i7-1355U, Node
22.21, NVMe). 500 sequential admissions after 50 warm-up admissions, then 20
rounds of 32 parallel admissions.

| `storage.sqlite.synchronous` | Admission p50 | p95          | p99        | Loop lag p99, 32 parallel | Admissions/sec |
| ---------------------------- | ------------- | ------------ | ---------- | ------------------------- | -------------- |
| `full` (default, durable)    | 3.5-3.7 ms    | 3.8-4.2 ms   | 4.8-7.7 ms | 132-202 ms                | ~250           |
| `normal` (opt-in)            | 0.30 ms       | 0.48-0.55 ms | 3.2-3.3 ms | ~28 ms                    | ~1,650         |

- The cost is the fsync. With intent and admission committed separately (the
  first implementation) it was p95 10.0 ms and 307 ms lag. Merging them
  halved it.
- Reconciling the usage event is one more commit per hop. It runs in the
  budget sink, after the response, so it does not delay the request, but it
  does occupy the event loop.
- **DF1 trigger.** At the durable default, a burst of 32 simultaneous hops
  stalls the event loop for up to ~200 ms. A personal gateway rarely sees that
  burst, but parallel subagents can come close. If it shows up in practice,
  move the ledger to a worker thread (the `LedgerStore` interface is already
  Promise-based for this) or opt into `normal`.
- **Not measured yet:** the Jetson. These numbers come from the development
  machine. The Jetson run needs the device and is left to the owner (see the
  overnight notes).
