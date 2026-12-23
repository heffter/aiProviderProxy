# Prompt-cache health per session (Task 118)

A long coding session is affordable because most of each prompt is read
from the provider's prompt cache. In the sessions recorded on the owner's
machine, about 99% of the main model's prompt tokens were cache reads.
When the cache stops being reused, every turn writes the whole prompt
again, and a subscription window drains several times faster. Nothing on
screen says so.

aipp watches for this. It uses token counts only: no prompt and no answer
is read.

## What is measured

For each session and model, aipp takes the last `windowRequests` requests
that used the cache and computes

```
cache-read share = tokens read from cache / all prompt tokens
```

over them together, so a large prompt weighs more than a small one. All
prompt tokens are the uncached input, the cache reads and the cache
writes.

- A request counts when its prompt has at least `minPromptTokens` tokens
  and it read from or wrote to the cache. A request that did neither did
  not ask for caching (small helper calls, for example) and is ignored.
- A session and model are judged once `minRequests` such requests are in
  the window. Before that the state is "too few to judge".
- Below `minReadShare`, the cache is **not reused**.

A single miss is normal and does not alert: a break longer than the cache
lifetime, a compaction, or a subagent starting in the same session each
write the prompt once.

## Where it shows

- `aipp quota status` lists the sessions active in the last
  `activeMinutes`, computed from the history log:

  ```
  Prompt cache (sessions active in the last 120 min):
    576bda9a  claude-fable-5-2  99% read from cache over 6 requests  ok
    25c687aa  claude-opus-5-5  8% read from cache over 6 requests, 1.3M tokens rewritten  NOT REUSED: the tool list changed between turns
  ```

  Nothing is printed when no session used a cache. The lines are
  informational and do not change the exit code. The `quota_status` tool
  of `aipp mcp` returns the same text.

- The dashboard has a "Prompt cache" section with one card per session
  and model, from `GET /api/cache-health`. It shows what the running
  gateway has seen since it started.

- When a session moves to "not reused", the gateway writes one line to
  its log (`cache: ...`), records an alert of type `cache` when
  `alerts.enabled` is on (delivered to the alert webhook like the other
  alerts), and shows a desktop notification when
  `subscriptionWindows.desktopNotifications.enabled` is on. It does this
  once per episode: again only after the session has recovered and
  broken again.

## The likely cause

For each miss aipp notes a cause when the numbers show one. The report
names the cause seen most often in the window.

| Cause                                    | How it is recognized                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| a break longer than the cache lifetime   | More than an hour since the previous request, or more than five minutes when the client writes five-minute caches.     |
| the tool list changed between turns      | The fingerprint of `tools` differs from the previous request's.                                                        |
| the system prompt changed between turns  | The fingerprint of `system` differs from the previous request's.                                                       |
| a new or compacted conversation          | The prompt is less than half the previous one, or it is the first request of the session.                              |
| the model changed                        | The first request of this model in the session, within an hour of a request of another model.                          |
| no cause visible in the token counts     | None of the above.                                                                                                     |

The fingerprint is two short hashes (12 hex characters of SHA-256), one
of the request's `tools` and one of its `system`, taken on the Messages
surface for requests that carry a session id. They are stored with the
request's metadata in `history.jsonl` as `promptShape`. The text itself
is not stored by this feature, and the fingerprint is not exported to
Tokemetry.

Limits of the cause:

- Subagents share their parent's session id and have their own system
  prompt and tools. Their requests are interleaved with the parent's, so
  "changed between turns" can also mean two conversations taking turns.
- The Responses and Chat Completions surfaces are followed by token
  counts, without a fingerprint.
- A cause is a hint from metadata. It is not proof.

## Settings

| Field                         | Default | Meaning                                                              |
| ----------------------------- | ------- | -------------------------------------------------------------------- |
| `cacheHealth.enabled`         | `true`  | Follow cache health and take request fingerprints.                   |
| `cacheHealth.minPromptTokens` | `20000` | Requests with a smaller prompt are ignored.                          |
| `cacheHealth.windowRequests`  | `6`     | Cached requests the share is taken over (2-100).                     |
| `cacheHealth.minRequests`     | `5`     | Requests needed before a session is judged; at most `windowRequests`. |
| `cacheHealth.minReadShare`    | `0.4`   | Below this share read from cache, the cache counts as not reused.    |
| `cacheHealth.activeMinutes`   | `120`   | Sessions quiet for longer are left out of reports.                   |

A change to these settings takes effect at the next start of the gateway.
`aipp quota status` reads them each time it runs.

## How the defaults were set

The rule was run over the recorded history before it was given defaults
(2026-12-23): 5,045 subscription requests from 2026-12-16 to 2026-12-23,
of which 2,655 carried a session id, in two long sessions.

- Main-model requests had a median cache-read share of 0.99 to 1.00.
- Single misses happened 9 times in about 2,300 main-model requests.
  Five followed a break of more than an hour; the others were smaller
  prompts starting in the same session.
- With a 6-request window, the lowest share any healthy stream reached
  was 0.45, once, at the start of a stream where two conversations
  started cold. All others stayed at 0.58 or above. A floor of 0.5 would
  have alerted once falsely; 0.4 never did.
- Helper requests to the small model mostly neither read nor wrote the
  cache. They are why such requests are ignored.
- A broken cache was simulated by turning the reads of a recorded
  session into writes from one request on, at four points in the
  session. With the defaults the alert came on the fourth request each
  time, after 1.0 to 1.4 million tokens had been rewritten.

This is the data of one user and two sessions, without a real broken
cache among them. Treat the defaults as a starting point, and expect to
tune `minReadShare` if a client caches less of its prompt.
