# Session handoff, 2026-12-15

State at the end of the session that built Task 82, for the next session
to start from. Task Master holds task status; this page holds the context
around it.

## How development runs now

- Claude Code in this repository reaches aipp through the local proxy
  (`.claude/settings.local.json`, written by `aipp connect claude --project`),
  so Remote Control stays available and the Claude subscription is used:
  the gateway records `credentialClass: subscription` for its requests.
  User scope (`~/.claude/settings.json`) is still direct.
- The gateway runs from the Startup-folder supervisor (`aipp service
install`); it starts the proxy on `127.0.0.1:4101` with itself.
- `aipp` is on PATH through `npm link` (undo: `npm rm -g aiproviderproxy`).
- Claude Code passes its settings `env` to every process it starts, so `git`,
  `npm` and `curl` run from a session in this repository also go through the
  proxy (tunnelled unread). If one of them reports a proxy error, check
  `aipp proxy status` first.

### Restart checklist

1. Close this session; start `claude` in `C:\devel\aiProviderProxy`.
2. `/remote-control` should be offered. If not: `aipp connect --status`
   (look for "Remote Control off"), and see the troubleshooting table in
   [remote-control.md](../remote-control.md).
3. Optional check: `claude -p "Reply ok" --model haiku`, then the last lines
   of `~/.aiproviderproxy/history.jsonl` show `credentialClass:
subscription`.
4. To route every Claude Code session, not just this repository:
   `aipp connect claude` (user scope).

## What worked (keep doing it)

- Spike before building: the Remote Control spike proved the proxy approach
  and the token in an hour, before any production code.
- Test the real client, not only unit tests: the live `git push` through the
  proxy found the 407 bug that the unit tests had missed.
- Mutation-check security tests: break the guard, see the test fail, restore.
- Keep API spend small: haiku for live checks, dry runs before paid replays,
  `--approve-usd` caps. Month to date: about $2.64 of the $60 cap.
- No new dependency when a small amount of code does it (D-022 certificates).
- Delegate read-heavy audits to a subagent and review its diff before
  committing.

## Lessons (avoid next time)

- Task Master: never start a write while another (`add-task`,
  `update-task`, `expand`) is still running, even in the background; its
  final save drops writes made meanwhile (Task 84 was lost once today).
  `update-task` takes about 25 minutes and rewrites subtasks; use
  `update-subtask` for notes.
- `??` treats `null` as missing: a recorded "no previous value" must be
  checked with `in` or an explicit test (the connect restore bug).
- `/api/*` on the live gateway hung (Task 84, fixed): `/api/summary` and
  `/api/runs` read the 1.2 GB `history.jsonl` whole, which throws
  ERR_STRING_TOO_LONG, and the error path left the connection open. The
  readers are now chunked and the error path answers 500. A running gateway
  needs a restart to pick the fix up.
- A session keeps the environment it was started with; settings changes
  apply to new sessions only.

## What is missing

Open tasks (Task Master is authoritative):

| Task | What                                                                                   | Waiting on       |
| ---- | -------------------------------------------------------------------------------------- | ---------------- |
| 84   | Live gateway `GET /api/*` responses never finish (high)                                | Next session     |
| 83   | `routing.complexity.enabled` / `routing.cascade.enabled` accepted but unused (high)    | Next session     |
| 80   | Keep session content off free-tier providers                                           | Next session     |
| 67   | Subscription-window awareness (67.5 needs a token)                                     | Owner            |
| 68   | Dynamic cheapest-adequate routing (68.4, shadow mode measuring until about 2026-12-26) | Time, then owner |
| 71   | Replay harness: set B is the owner's to run                                            | Owner            |
| 73   | Live overflow by difficulty                                                            | 68's measurement |
| 78   | Decide live subscription routing                                                       | Owner decision   |
| 79   | Council evaluation                                                                     | Next session     |
| 19   | Release finalization (blocked)                                                         | The items above  |

Owner actions:

- Confirm Remote Control after the restart, including with the
  `x-aipp-project` header (project scope), which Anthropic does not document.
- Codex: upgrade the CLI (0.114.0 cannot read `~/.codex/config.toml`), then
  `aipp connect codex`, so the ChatGPT plan is used through aipp too.
- Google: check which project and billing the key in `secrets.env` uses (it
  reports a free-tier quota metric; a different, invalid `GOOGLE_API_KEY` is
  in the Windows environment).
- Add `providers.<id>.prepaid` amounts (Together has about $50) so
  `aipp balance` can estimate them.
- Release the $0.000024 open budget reservation (`aipp budget release`).
- Decision 8 provenance (`official` or `gateway-headers`).

## Suggested next steps

1. Task 84 (the `/api/*` hang): reproduce with a copy of the live config in a
   temporary home; it affects the dashboard.
2. Task 83, then Task 80 (free-tier content guard).
3. After the restart, watch a day of normal development through the proxy;
   `aipp quota status` and `aipp window-burn` should show subscription use
   and no API spend for Claude Code traffic.
4. Once Codex is upgraded and connected, verify its pass-through the same
   way, so both subscriptions run through aipp.
