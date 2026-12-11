# Release acceptance checklist — v2.2.0

Epic AIPP-13, subtask 13.5 (PRD Section 17). Every acceptance criterion with the
evidence that demonstrates it. The full gate (`npm run gates`, which runs
`lint`, `typecheck`, and the coverage suite `test:gates`) is green;
`npm audit --omit=dev` and `trivy fs` report no HIGH/CRITICAL.

| AC     | Criterion                                                     | Status                                  | Evidence                                                                                                                                                                                                                                                                                   |
| ------ | ------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-001 | Claude Code text + tool workflows via the Anthropic fast path | met                                     | `test/gateway/corpus-acceptance.test.ts`, `test/gateway/server.test.ts` (verbatim Messages path)                                                                                                                                                                                           |
| AC-002 | Claude Code routed to a non-Anthropic model via translation   | met                                     | `test/gateway/glm-messages.test.ts`, `test/gateway/zai-acceptance.test.ts` (Messages → GLM)                                                                                                                                                                                                |
| AC-003 | Codex workflows via `/v1/responses`                           | met                                     | `test/gateway/codex-smoke.test.ts`, `test/gateway/responses.test.ts`                                                                                                                                                                                                                       |
| AC-004 | Chat Completions parity or documented fixes                   | met                                     | `test/gateway/chat-corpus-acceptance.test.ts` + the two approved 8.2 fixes in `docs/architecture/parity-signoff.md`                                                                                                                                                                        |
| AC-005 | GLM-5.2 via the standard Z.ai API                             | met                                     | `test/gateway/zai-acceptance.test.ts`, `docs/integrations/zai.md`                                                                                                                                                                                                                          |
| AC-006 | Idempotent Tokemetry event per terminal attempt               | met (offline); live overlap outstanding | `test/integrations/tokemetry/*` incl. `cross-source-overlap.test.ts` (provider request id reaches `event_id`; two sources collapse to one row). Live two-source run: `test/live/tokemetry-overlap.mjs --real-collector`, blocked on a server credential and a running collector (task #18) |
| AC-007 | Tokemetry outage never breaks requests; no post-commit loss   | met                                     | commit-before-export outbox `test/integrations/tokemetry/outbox.test.ts`; sinks are non-blocking                                                                                                                                                                                           |
| AC-008 | No prohibited content in exports; egress proven               | met                                     | content-free events (`test/lifecycle/*`), `test/security/egress-allowlist.test.ts` (+ rogue-fetch meta-test)                                                                                                                                                                               |
| AC-009 | Attempt-level fallback data in event metadata                 | met                                     | `test/gateway/multi-attempt.test.ts`, `test/gateway/route-traceability.test.ts` (routing block, one event per attempt)                                                                                                                                                                     |
| AC-010 | `aipp migrate-from-relayplane` succeeds; rollback documented  | met                                     | `test/config/migrate-relayplane.test.ts`, `docs/migration.md`                                                                                                                                                                                                                              |
| AC-011 | Performance targets measured; regressions documented          | met                                     | `docs/architecture/performance-baseline.md` (all NFR-PERF met with margin)                                                                                                                                                                                                                 |
| AC-012 | Security review: no unresolved critical/high; gates green     | met                                     | `docs/architecture/threat-model.md`; `npm audit --omit=dev` = 0, `trivy fs` = 0 HIGH/CRITICAL                                                                                                                                                                                              |
| AC-013 | Legacy deleted; README + integration docs rewritten           | met                                     | AIPP-13.2 deletion commits; `README.md`, `docs/integrations/*`                                                                                                                                                                                                                             |
| AC-014 | Z.ai Coding Plan unimplemented and disabled                   | met                                     | `src/config/loader.ts` gate + `test/config/loader.test.ts`; `docs/integrations/zai.md` decision record                                                                                                                                                                                     |

## Outstanding

- **AC-006 live two-source overlap** — task #18. The offline half is now in the
  gate; the live run needs a `TOKEMETRY_TOKEN` and a running transcript
  collector. See `docs/integrations/tokemetry.md`.
- ~~**Content logging for streamed responses**~~ — task #21, resolved. The
  response is now rebuilt from the deltas and recorded when the stream ends.

## Since the v2.1.0 tag

`v2.0.0` and `v2.1.0` are tagged and pushed; `v2.1.0` points at `8a70934`
(2026-08-06). Neither may be re-pointed: that would rewrite a shared ref, and
force-push is forbidden. `prd/aipp-epic1-baseline` is merged into `main`, and
all later work landed on `main` directly.

Since `v2.1.0`, 14 `feat` and 33 `fix` commits landed (PRD v2.3 work from Task 26
on, and the code-review fixes; see the `2.2.0` changelog section). New features mean a **minor** bump, so the next
release is **v2.2.0**; the changelog section is `2.2.0 (unreleased)`.
`package.json` and `PRODUCT_VERSION` stay `2.1.0` until the release, because
`PRODUCT_VERSION` is reported to Tokemetry and should match a tag.

## Release actions (owner)

The code is release-ready and the gate is green. The steps below are
owner-initiated because they are outward-facing, irreversible, or touch other
machines.

1. ~~**Merge to main**~~ and ~~**tag v2.1.0**~~: done.

2. **Release v2.2.0.** Set the version in `package.json` and
   `src/identity.ts` (`PRODUCT_VERSION`; a gate test keeps the two equal),
   date the `2.2.0` changelog heading, commit, then tag and push:

   ```bash
   git tag -a v2.2.0 -m "v2.2.0: PRD v2.3 routing, budget and session work"
   git push origin v2.2.0
   ```

3. **Public npm publish — still contraindicated.** `package.json` keeps
   `private: true` (the tool is fleet-distributed, not public npm) and npm is
   unauthenticated here. Only publish if you deliberately want a public release,
   which means removing `private: true` and running `npm login` first.

4. **Service registration** at a _stable_ install path — not the ephemeral
   worktree `dist`. Not registered on the primary Windows machine as of
   2026-12-11 (no `aiproviderproxy` scheduled task). `aipp service template` prints the install command
   (`schtasks /Create /TN aiproviderproxy /XML ...` on Windows; systemd/launchd
   elsewhere).

5. **Other fleet machines**: `aipp migrate-from-relayplane`, then the service
   install, per machine. Keep `~/.relayplane` untouched as rollback. The primary
   Windows machine is already migrated.

6. **Monitor** exporter health (`aipp tokemetry status`) and the dashboard for
   one week; file follow-ups for anything found.
