# Content logging (local request history)

aiproviderproxy keeps a local request history at `history.jsonl` in the config
home (`~/.aiproviderproxy/` by default, or `$AIPP_HOME`). Every request records
content-free metadata — provider, model, token counts, latency, cost estimate.

**When content logging is ON (the default), the full prompt and response content
of each request is also written to that file.** This is convenient for
inspecting and debugging traffic in the dashboard, but it means your prompts and
model outputs are stored on disk.

This data is **local only**. It is never sent anywhere: it is not part of the
canonical usage event, and it is never included in Tokemetry export.

## What is stored

For each successful request the **winning attempt's** request and response
bodies are captured (all three surfaces: Messages, Responses, Chat
Completions). Before they are written they are:

- **Redacted** — credential-shaped strings (API keys, bearer tokens) and values
  under sensitive keys (`authorization`, `apiKey`, `password`, …) are removed,
  the same redaction the diagnostic paths use.
- **Bounded** — a body that exceeds the request size (10 MiB) or JSON-depth (64)
  limits is replaced by a small `{ "omitted": "…" }` marker rather than stored
  verbatim, so the log stays cheap to write and read.

Failed requests and cache hits record metadata only (there is no winning
upstream exchange to store).

## Where and for how long

- **File:** `<home>/history.jsonl` (readable by your user only: mode `0600` on
  Linux and macOS, a single-grant access-control list on Windows).
- **Retention:** entries are pruned to `contentLog.retentionDays` (default 7)
  and capped at `contentLog.maxEntries` (default 10000). The gateway prunes
  when it starts serving and then every `contentLog.pruneIntervalMinutes`
  (default 60).
- **Size:** each entry holds the whole request, and an agent such as Claude
  Code resends the conversation so far on every turn, so entries from long
  sessions are large: about 150 KB each on average, 1.2 GB for 8,000 entries,
  was measured on 2026-12-15. `contentLog.maxBytes` (default 500 MiB) caps
  the file: past it, the stored `content` of the oldest entries is dropped,
  down to 90% of the cap so the next interval does not cross it again,
  and the entry is kept with `"contentDropped": true`, so token counts,
  costs, `aipp savings` and the dashboard history are unaffected. The
  gateway warns when it drops content. Measured on that 1.25 GB log: the
  first prune took 69 seconds, used about 140 MB of memory, kept all 9,091
  entries and dropped the content of the oldest 1,145 (Task 85). Pruning
  streams the file, so the gateway keeps serving meanwhile; entries finished
  during a prune are appended after it. A failed prune (a full disk, a
  locked file) leaves the log as it was and logs a warning; shutdown waits
  for a running prune and says so.

## Turning it on or off

```bash
aipp content-log status   # show state + this disclosure
aipp content-log off      # stop storing prompt/response content
aipp content-log on       # resume storing content
aipp content-log key      # print the key that opens logged prompts on the dashboard
```

`off` keeps the metadata history but stops writing prompt and response content.

## Configuration

```jsonc
{
  "contentLog": {
    "enabled": true, // store full prompt/response content
    "retentionDays": 7, // prune entries older than this
    "maxEntries": 10000, // cap the number of retained entries
    "maxBytes": 524288000, // past this, drop the content of the oldest entries
    "pruneIntervalMinutes": 60, // how often the running gateway prunes
  },
}
```

On first run the gateway prints a one-time notice pointing at this behavior and
how to disable it.

## Beyond loopback

When `server.host` is not a loopback address and content logging is on, the
gateway prints a startup warning: the log then stores prompts and responses
from every client that reaches it over the network, for
`contentLog.retentionDays` days. The log stays on by default for local use
(decision D-015, `docs/architecture/decisions/D-015-content-log-scope.md`).
Run `aipp content-log off` if a shared deployment should not keep content.

## Who can read the content

The log file is readable by its owner only. The dashboard API on a loopback
bind answers every user and program of the machine, so it gives content only to
a caller that has the content key (Task 142). `aipp content-log key` prints it;
paste it into the dashboard when it asks. The key is derived from the control
file of the running gateway, which only the owner can read, and changes at every
start. Lists of requests never contain content. A program that runs as the owner
can read the file itself, so the key protects against other users, not against
your own programs.

What the secret scan knows as a key ([secret-scan.md](secret-scan.md)) is
replaced before the content is stored.
