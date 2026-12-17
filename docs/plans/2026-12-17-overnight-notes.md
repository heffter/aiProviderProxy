# Overnight work 2026-12-16/17: plan and notes for review

Owner request (2026-12-16 evening): plan the next 6 tasks and keep working
overnight; research open questions, pick the best option, and note them here
for the morning review.

Ground rules kept overnight: no spending (replays and evaluations run as dry
runs only), no credentials created or changed, live overflow stays in shadow
mode, every commit passes the full gate.

## Plan

| #   | Task                                                                       | Why now                                                       | Owner input needed                        |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------- |
| 1   | 86 sessions sink NOT NULL on `input_tokens`                                | Live bug: unknown-usage requests are missing from sessions.db | none                                      |
| 2   | 85 Bound `history.jsonl` size                                              | 1.19 GB in 4 days with content logging on                     | none (byte cap default chosen below)      |
| 3   | 61 Q3 current OpenAI models; Q2 strip encrypted reasoning (unknown origin) | Owner decisions of 2026-12-11 still open                      | Q1 waits on xAI key                       |
| 4   | 90 (new) Replay judge calibration and same-action score                    | Judge win rates are not trustworthy on their own              | none                                      |
| 5   | 79 Council virtual model and evaluation harness                            | Council (Task 74) built, not evaluated                        | approve spend for the real evaluation run |
| 6   | 67.5 Live window push to Tokemetry                                         | Code done in 67.3; needs a token                              | mint the `ingest:limits` token            |

Task 78 (live in-family downshift) is an owner decision after the
measurement window (about 2026-12-26); the data for it is collected below.

## Questions for the morning

### Q1. Restart the live gateway with Tasks 86 and 85?

The live gateway (pid 27940) still runs the build from before tonight. dist/
is rebuilt, so the next restart loads both fixes. On that restart the first
history prune will **drop the stored prompt/response content of the oldest
~1,145 entries** (measured on a copy: 1.25 GB down to 500 MiB; all 9,091
entries keep their metadata, tokens and costs). That is irreversible, so I
did not restart.

- Option A (recommended): restart as is. Content older than about two days
  goes; everything aipp reads (savings, dashboard, budget) is metadata.
- Option B: copy history.jsonl somewhere first if you want the old content.
- Option C: raise `contentLog.maxBytes` in config.json before restarting.

Note: retention had silently stopped once the log passed 512 MB (V8's
longest string): the old prune threw ERR_STRING_TOO_LONG at startup and the
error was swallowed. So the 7-day / 10,000-entry limits were not applied
either.

### Q2. Approve a judge calibration run? (Task 90)

The judge now reports a 95% interval, a not-worse verdict, position bias,
a length split and a judge-free same-action score. The earlier results, with
intervals: gemini-3.8-flash 53-83%, gpt-6.2-sol 51-79%, gemini-3.5-flash
48-78% (all three not worse than the original, and not distinguishable from
each other), gpt-5.4-mini 22-52% (inconclusive). Those runs may still carry a
judge bias toward the candidate. A calibration run judges the original
against itself; a fair judge lands near 50%.

- Option A (recommended): calibrate gpt-6.2-sol, the judge of set B, on the
  same 40 turns. Dry-run worst case **$2.17** (past runs spent about a
  quarter of their worst case).
  `aipp replay-eval --calibrate --judge gpt-6.2-sol --turns 40 --seed 1 --approve-usd 2.5`
- Option B: also calibrate gemini-3.8-flash as a cheaper fixed judge for
  the future: worst case $0.81.
- Option C: skip; read the existing win rates only as "not clearly worse".

### Q3. The council evaluation (Task 79): what to do with a tiny question pool?

The harness is built (`aipp council-eval`, dry run by default). Selecting
real questions showed the council's target is rare in your use: Claude Code
transcripts on this machine (8 sessions, about 30 days) hold 176 typed
messages; 101 are under 80 characters, and 23 of the 30 rated complex were
context-compaction summaries. That leaves **7 hard standalone questions**
(the content log gives 6). Seven questions give an interval of 20-80%:
nothing can be decided. Phases 2 and 3 (the `aipp-council` model and
auto-escalation) were planned only after a measured gain, so I did not build
them.

- Option A (recommended): **shelve phases 2 and 3** and keep the council as
  the on-demand MCP tool (`aipp mcp`) you call for a hard question.
  Revisit if the pool grows. Cost: nothing.
- Option B: you curate 20-30 hard questions you would really ask (design,
  review, debugging), saved as a transcript-shaped file or a list I can add
  a `--questions-file` for; then run with `--cap-usd 0.5`, worst case about
  $0.75 a question.
- Option C: run the 7 now as a pilot (worst case $5.17 at a $0.50 cap) to
  see cost and latency multipliers, accepting that quality stays
  undecided. The council must be switched on (`council.enabled: true`).

Found on the way and fixed: the routing classifier missed
`<system-reminder id="...">` tags (with attributes, seen since about
2026-12-16), so injected text in such a tag was scored as part of the
user's prompt by the dynamic-routing classifier. I did not measure how many
shadow decisions it changed.

### Q4. xAI key (Task 61.3)

DeepSeek and OpenRouter were verified in Task 88. Only xAI is left: create
a key at console.x.ai, add `XAI_API_KEY` to secrets.env, then run
`node scripts/provider-proof.mjs --only xai`.

### Q5. Tokemetry window push (Task 67.5): mint the token

Everything else is in place: the push code (67.3), the config key, the
composition test. The server already has the `ingest:limits` scope and the
`gateway` source type. It needs one credential, which I do not create:

```sh
curl -sS -X POST "$TOKEMETRY_URL/api/v1/tokens" \
  -H "Authorization: Bearer $BOOTSTRAP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"label":"aipp-limits","scopes":["ingest:limits"],"source_allowlist":["aiproviderproxy"]}'
```

Save the returned `tkm_...` token, owner-only, as
`~/.aiproviderproxy/tokemetry-limits.token`, then add under
`integrations.tokemetry` in config.json:
`"limits": { "enabled": true, "credential": { "type": "file", "path": "<that file>" } }`
and restart. The push is independent of `integrations.tokemetry.enabled`
(still false in your config).

Note: aipp reports its source name as `aiproviderproxy` (lowercase).
Tokemetry's own integration doc uses `aiProviderProxy` in its allowlist
example, and the allowlist match is exact. It is enforced only on event
ingest, not on `/ingest/limits`, so this token works either way, but a
future events token copied from that example would be refused with 403.

### For about 2026-12-26: Task 78 (same-plan downshift, Opus to Haiku)

Not a question for tomorrow, just the data so far (measured 2026-12-17):

- `aipp savings` shadow: 19 sessions decided, 5 would downshift to Haiku;
  list price $52.42 as requested against $1.93 downshifted (4%).
- `aipp window-burn`: single-model intervals exist only for Opus (7d: 12
  intervals, $5.50 list per 1%; 5h: 2 intervals). So whether the window is
  cost-weighted, which decides whether a downshift stretches the window at
  all, is **not known yet**. The report used to print "the window is
  cost-weighted" unconditionally; that line now appears only when two
  models can be compared (`ab9831c`). Haiku or Sonnet intervals will only
  appear if some sessions use them by choice during the window.

### Review of tonight's commits

An independent review (a separate agent, read-only) of the four commits
found one real bug and several risks, all fixed in `3a7d803`:

- A failed prune write (full disk, locked temp file) crashed the gateway
  with an unhandled stream error. Reproduced against the old code in a
  test (EISDIR); now it rejects and leaves the log untouched.
- At the cap, the log would have been rewritten in full every hour (69 s
  each); it now strips to 90% of the cap.
- `pruneIntervalMinutes` above 35791 would have made Node prune every 1 ms;
  capped.
- Spend estimates in council-eval and replay could undershoot; tightened.

Left as is, by design: the council-eval judge is kept apart from the
answering models, not from the council's internal judges (gpt-6.2-sol by
default). council.md recommends a Gemini judge for that reason.

## Decisions, morning of 2026-12-17

- Q1: restart now. Done: the gateway restarted on the new build; the first
  prune took history.jsonl from 1.28 GB to 471 MB, dropping the content of
  the oldest 1,248 entries.
- Q2: calibrate gpt-6.2-sol on 40 turns, approved $2.50. Spent $0.16; 40
  ties of 40 (see docs/replay.md).
- Q3: shelve the council's virtual model and auto-escalation; keep the
  council as the on-demand MCP tool. Task 79 closed.
- Q4: add an xAI key. Done: xai/grok-4.3 passes on both surfaces
  (`eb9bfd5`); Task 61 closed.
- Q5: the owner minted the Tokemetry limits token (scope `ingest:limits`); the
  push is on and Tokemetry stores gateway snapshots (fix `5dc7ee3`: the batch
  envelope needed `schema_version`). A separate read-only dashboard token
  (`query:read`) opens the Tokemetry dashboard. Task 67 closed.

## Progress log

- Task 86 done, `f12a616`: sessions.db counts unknown-usage requests in a
  new `unknown_usage_count` column; old databases migrate in place.
- Task 85 done, `297d055`: streaming prune, `contentLog.maxBytes`
  (500 MiB), periodic prune in the runtime. See Q1.
- Task 61: Q2 and Q3 were already done; 61.3 noted (only xAI left, Q4).
- Task 90 done, `2394ebb`: judge intervals, same-action score, position
  and length bias, `--calibrate`. See Q2.
- Task 79 phase 1, `765c39d`: `aipp council-eval` harness and the
  classifier fix for attributed reminder tags. See Q3.
- Task 67.5: code, config and server side checked; waits on the token (Q5).
- Task 78 data prep: window-burn no longer claims cost-weighting from one
  model (`ab9831c`).
- Review fixes: `3a7d803`.
- Housekeeping: 68.4 cancelled (duplicate of 73.6); 73.6 deferred to about
  2026-12-26 per your decision to stay in shadow mode.
