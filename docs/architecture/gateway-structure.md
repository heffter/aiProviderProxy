# How the gateway is put together

Task 108 (2026-12-23). Until then one class, `Gateway` in
`src/gateway/server.ts`, held everything: the HTTP listener, the dashboard,
route planning, and three copies of the loop that sends a request to a
provider, one per client surface. A fix made in one copy was missing from the
other two; the review of 2026-12-22 lists the gaps that came from that.

## The parts

| Part                 | File                                                         | What it owns                                                                                                                |
| -------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| HTTP front           | `src/gateway/http-front.ts`                                  | The node:http server, the browser guard, the bounded body intake, writing a response (streamed or not), the orderly stop.   |
| Access token rule    | `src/gateway/gateway-auth.ts`                                | Who may call the gateway off loopback; removing the gateway token before anything is forwarded.                             |
| Management endpoints | `src/gateway/management-api.ts`                              | Dashboard page and API, memory views, cost estimate, council. None of them calls a provider directly.                       |
| Route planner        | `src/gateway/route-planner.ts`                               | The route and its fallbacks, session pins, what a hop may carry, eligibility, the budget downgrade, the dynamic choice.     |
| Telemetry            | `src/gateway/telemetry.ts`                                   | Usage events (one per request, one per superseded hop), settling the hop that answered, the local content log.              |
| Surface codec        | `src/gateway/surface-codec.ts`                               | The interface a client surface implements: build a hop's upstream body, write errors in its envelope, render the answer.    |
| Gateway              | `src/gateway/server.ts`                                      | Request dispatch, the attempt loop (`runAttempts`), budget admission, retry and rotation, and the three surfaces' handlers. |
| Small shared modules | `error-categories.ts`, `request-util.ts`, `surface-error.ts` | Error-category mappings per surface, header and JSON helpers, error bodies for failures before a handler runs.              |

`server.ts` went from 6315 to about 3960 lines. What is left in it is the
attempt loop and the three surface handlers, each of which is now a
request-specific preparation (parse, plan, tool policy, cache) followed by
its codec. The codecs still live in that file; a later step can give each
surface its own file without touching the loop.

## Translation

A request that must be rewritten for its upstream goes through aipp's own
canonical request model (decision D-024, Task 110):

```
Messages  ─┐                     ┌─ chat upstream     (write-chat.ts)
Responses ─┼─>  CanonRequest   ──┼─ Anthropic         (write-anthropic.ts)
Chat      ─┘  (one reader each)  ├─ Gemini            (providers/google/translate.ts)
                                 └─ Ollama            (providers/ollama/translate.ts)
```

- A reader (`src/protocols/canonical/read-*.ts`) keeps what the client
  said, in its order and under its names. A part or control the model has
  no field for is kept as `other` or in `extras`.
- A writer applies the rules of its target and returns the body together
  with the list of what it could not carry; the codec puts that list in
  `x-aipp-transform`.
- For a chat or Anthropic upstream the codec calls the writer itself. For
  Gemini and Ollama it puts the canonical request on the provider request
  (`canonical`) and the adapter writes from it; `adapterDropsOf` asks the
  same writer what it leaves out.
- A request the upstream understands as sent is relayed as the client's
  bytes and never enters the model.
- Answers and streams do not use the model yet (Tasks 131 and 132).

## One attempt loop

`Gateway.runAttempts` takes a route's hops in order. For each hop:

1. decide which credential it may carry (only the first hop, and only when
   served in the client's own protocol, may carry the client's);
2. check eligibility, then the cooldown; a hop that fails either is skipped
   without a call;
3. ask the surface's codec to build the upstream body;
4. reserve budget and record the dispatch intent;
5. send; on a transient failure retry, rotate to the provider's next account,
   or move to the next hop, with one attempt event per superseded hop;
6. on an answer, settle the hop (latency, session, provider health) and ask
   the codec to render it.

Each surface passes a `SurfaceCodec` built for the request. A codec has no
loop logic; the loop has no knowledge of any protocol.

## What every surface does

| Capability                                    | /v1/messages | /v1/responses        | /v1/chat/completions                      |
| --------------------------------------------- | ------------ | -------------------- | ----------------------------------------- |
| Fallback, retry, account rotation             | yes          | yes                  | yes                                       |
| Eligibility, cooldown, budget admission       | yes          | yes                  | yes                                       |
| Budget downgrade                              | yes          | yes (since Task 108) | yes (since Task 108)                      |
| Response cache                                | yes          | not streamed only    | yes (since Task 108)                      |
| Subscription gate (`subscriptionPassthrough`) | yes          | yes (since Task 108) | yes (since Task 108)                      |
| Subscription-window readings                  | yes          | nothing to read      | nothing to read                           |
| Live overflow                                 | yes          | does not apply       | does not apply                            |
| Continuation guard                            | yes          | yes                  | does not apply                            |
| Incremental streaming when translated         | yes          | yes                  | Anthropic yes; Gemini and Ollama buffered |

Why three cells say "does not apply" or "nothing to read":

- **Subscription-window readings and live overflow.** Both act on a request
  that travels on the Claude subscription token. That token is forwarded
  only to Anthropic and only unchanged (D-012), which is the Messages
  surface. On the other two it is removed before dispatch, so no hop there
  has window readings, and there is no subscription session to move. The
  loop does read the windows on every surface; nothing arrives.
- **Continuation guard on Chat.** A Chat Completions request cannot carry
  provider-bound state (signed thinking, encrypted reasoning items), so
  there is nothing to guard.
- **Response cache on streamed Responses.** A cached Responses object
  cannot be replayed as the event stream the provider would have sent
  without inventing events. A streamed Responses request therefore always
  goes upstream. Codex streams every request, so the cache does not act on
  Codex traffic.

## Performance

Measured with `test/perf/benchmark.test.ts`, alternating the code before and
after the single loop three times on the same machine:

| Metric                            | Before            | After             |
| --------------------------------- | ----------------- | ----------------- |
| Non-streaming overhead, p50       | 0.177 to 0.193 ms | 0.183 to 0.197 ms |
| Non-streaming overhead, p95       | 0.265 to 0.288 ms | 0.279 to 0.297 ms |
| Streaming relay (205 chunks), p50 | 2.48 to 2.84 ms   | 2.63 to 2.93 ms   |

The difference is smaller than the spread between runs. After the last
step (route planner and telemetry as their own classes) three more runs gave
a non-streaming p50 of 0.196 to 0.201 ms and a p95 of 0.287 to 0.305 ms.
