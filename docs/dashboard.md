# The local dashboard

`http://127.0.0.1:4100/` (or `/dashboard`) is a single page served by the
gateway. It shows what the gateway knows about itself, read from its own
files, and refreshes every five seconds.

It is behind the management-auth rule like the rest of `/api/*`: open to
every caller of a loopback-bound gateway, and off loopback only with the
gateway access token (see [operator.md](operator.md)).

## What is on it

| Section                 | Shows                                                                                              | From                              |
| ----------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------- |
| Summary                 | Requests, success rate, cost, tokens over the whole history log.                                   | `/api/summary`                    |
| Budget and overflow     | Spend today, this hour and this month against the limits; a breach; requests without a price or with unknown usage; what subscription traffic would have cost at API prices; the overflow cap and what this month has used of it, requests in flight included. | `/api/budget`, `/api/overflow`    |
| Subscription windows    | Each plan window: how full it is, when it resets, and where it is heading.                          | `/api/subscription-windows`       |
| Prompt cache            | Per session, the share of the prompt read from cache, and the likely cause when it is low.          | `/api/cache-health`               |
| Exporter health         | The Tokemetry outbox: queued, exported, dead-lettered.                                              | `/api/exporter`                   |
| Dead letters            | Only when there are any: how many events could not be delivered, grouped by their last error, the oldest 50 one by one, and a button that puts them back in the queue. | `/api/exporter/dead`, `POST /api/exporter/redrive` |
| Provider conformance | Only when targets are configured: each check of the last probe ([conformance-probe.md](conformance-probe.md)). | `/api/conformance` |
| Local keys              | Requests and cost per local key ([local-keys.md](local-keys.md)).                                   | `/api/summary` (`byClientKey`)    |
| Sessions                | The sessions among the newest 5,000 requests, most recently active first: requests, failures, models, tokens, cost, local key. | `/api/sessions`                   |
| Recent requests         | The newest 100 requests. With **live tail** ticked, new requests appear on top every two seconds (up to 300 rows). | `/api/runs`                       |

Click a **session** to see its timeline: every request in order, the time
since the one before it, the model, the outcome, tokens, the part read
from cache and how long it took. The gap column is what to look at when a
session's prompt cache keeps being missed: a gap longer than the cache
lifetime is the usual cause.

Click a **request** (in the list, a timeline or the dead letters) to see:

- what it asked for and what served it, tokens, cost estimate, the
  credential class, its session and local key;
- **the route it took**: one line per attempt from the routing log, with
  the provider and model, how the attempt ended, the HTTP status, the
  policy and reason, what it fell back from and why, and which hops were
  skipped by eligibility before it;
- **its content**, if any was recorded.

## Content

Request and response content appears in one place only, the request view,
and only when the API returns it, which it does only while
`contentLog.enabled` is true. The session list, the timelines, the route
and the dead letters never carry content, whatever the setting. With
content logging off the request view says that none was recorded.

It is locked at first (Task 142). Run `aipp content-log key` and paste the key
into the field; the page keeps it until the tab is closed. The key changes when
the gateway restarts. Why it is needed:
[content-logging.md](content-logging.md#who-can-read-the-content).

## The one action

Everything on the page is read-only except **Put them back in the queue**
under the dead letters. It sends `POST /api/exporter/redrive`, which does
what `aipp tokemetry redrive` does: every dead letter becomes pending
again, with its retry time starting over. The listener refuses that POST
from another origin, from another `Host`, or without a JSON content type
(the browser checks of Task 93), so a web page you visit cannot trigger
it; off loopback it also needs the access token.

## How the page is built

- One HTML document with its script and style inline. It loads nothing
  from anywhere and sends nothing anywhere but this gateway.
- `Content-Security-Policy: default-src 'none'; script-src
  'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri
  'none'; form-action 'none'; frame-ancestors 'none'`, plus `nosniff` and
  `X-Frame-Options: DENY`.
- Every value that came from a request, a response or a log (model names,
  session ids, outcomes, errors, content) is escaped before it is put
  into the page. Rows are told apart by a `data-` attribute that one
  click handler reads; no script is ever built from data.

## Limits

- Sessions and timelines look at the newest 5,000 requests. An older
  session is not listed; its requests are still in `history.jsonl`.
- The route comes from `routing-log.jsonl`. A request older than that
  log's retention has a request view without a route.
- The page polls; there is no push channel. The live tail is a two-second
  poll that asks only for requests newer than the newest row.
- The dead-letter list shows the oldest 50; the count and the grouping by
  error cover all of them.
