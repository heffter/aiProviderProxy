# Overnight work 2026-12-22/23: notes for review

Owner request (2026-12-22 evening): implement the tasks created from the
codebase review (93 to 126), ask nothing overnight, research concerns and take
the best resolution, and note the decisions here.

Ground rules kept overnight:

- No spending: nothing that calls a paid API runs.
- No credentials created, read or changed.
- Live overflow stays off (shadow), as decided on 2026-12-17.
- The running gateway is not restarted and `dist/` is not rebuilt: this
  session's own model calls go through it. Builds for checks go to a scratch
  directory. **Nothing done tonight is live until the gateway is rebuilt and
  restarted.**
- No file is removed from the repository without the owner's confirmation;
  removals are listed under "Waiting for the owner".
- Every commit passes the gate (format, lint, typecheck, tests with coverage,
  trivy). Commits are on `main`, not pushed.

## Task log

| Task | Result                                                                                                            | Commit    |
| ---- | ----------------------------------------------------------------------------------------------------------------- | --------- |
| 93   | Done. Host, Origin and Content-Type guard on the listener; dashboard escaping and CSP; 400 on a malformed run id. | `e2fff14` |

## Decisions taken

### Task 93: where the browser guard runs, and how strict it is

- **Placement: the HTTP listener, not `Gateway.handle()`.** The threat is a
  browser reaching the socket. Checking at the socket refuses the request
  before any body is read. It also keeps `handle()` callable in-process (the
  council and the tests call it without HTTP headers).
- **Host check only on a loopback bind.** Off loopback every route already
  needs the access token, which a web page does not have, and LAN clients
  address the gateway by names aipp cannot know.
- **Origin: refuse any foreign origin, including `null`.** SDKs and CLIs send
  no `Origin`; browsers always send one on a cross-site POST. The gateway's
  own origin is accepted so the dashboard can later make POST calls.
- **Content type: strict `application/json`, default on.** A looser rule
  (refuse only the three form types) would let a no-cors fetch with a typeless
  Blob through, because that sends no content type at all. Risk taken: a
  hand-written `curl -d` without the header now gets 415. The message names
  the setting; `server.requireJsonContentType: false` turns it off.
- **Content-Security-Policy uses `'unsafe-inline'`** for script and style,
  because the dashboard is one self-contained page. Escaping is the real
  control; the policy blocks loading or posting anywhere else. A nonce-based
  policy is noted for Dashboard v2 (Task 123).
- The Codex pass-through path is behind the Host and Origin checks but exempt
  from the content-type rule. It forwards the client's own ChatGPT login as raw
  bytes, so a web page has no ambient key to spend there, and I could not
  confirm from code that every Codex POST is sent as JSON.
- **Task notes live in this file, not in Task Master.** The review tasks have
  no subtasks, and `update-task --prompt` rewrites the whole task through the
  AI (25 minutes, and it once lost a concurrent write). Task Master gets the
  status changes only.

### Task 94: proxy fixes

- **Private tunnel targets are refused only off loopback, which today never
  happens.** The review called tunnels to private addresses a weakness. On
  checking, the proxy refuses to start on a non-loopback host, and on loopback
  every caller is a local process that can already reach those addresses
  directly. Refusing them would break git, npm or curl calls to LAN hosts made
  from this repo (Claude Code hands the proxy settings to every child process)
  and gain nothing. The refusal is built and tested as an option
  (`refusePrivateTunnels`) and switched on automatically for a non-loopback
  bind, in case that restriction is ever lifted.
- **Renewal lead time 7 days on a 30-day certificate**, re-issued lazily on
  the next connection. Both are options with these defaults; not exposed in
  `config.json`, because nothing about them is site-specific.
- **IP exclusion applies to new authorities only.** The authority on disk was
  created before tonight and is valid for 10 years. Rotating it changes the
  file Claude Code trusts and needs `aipp connect claude` again plus a
  restart, so I did not rotate it. See "Waiting for the owner".
- `issueServerCert` now writes an IP subject name when given an IP literal.
  That exists so the test can prove the exclusion with a real handshake.

## Waiting for the owner

- **Rotate the proxy authority** to pick up the IP exclusion (Task 94):
  `aipp proxy init --rotate`, then `aipp connect claude` for each scope, then
  restart the gateway and Claude Code. Low urgency: it only matters if
  `ca.key` is stolen.
- **Rebuild and restart the gateway** to make tonight's changes live
  (`npm run build`, then stop the `aipp.js start` process; the supervisor
  restarts it). After the restart a client that POSTs without
  `content-type: application/json` gets 415 (Task 93).

## Open concerns
