# Migrating from RelayPlane to aiproviderproxy

`aipp migrate-from-relayplane` imports an existing RelayPlane install into the
new `aiproviderproxy` (`aipp`) layout. It is safe and reversible.

## What it does

1. Reads `~/.relayplane/config.json` (legacy schema v4) and maps it to config
   schema v1 at `~/.aiproviderproxy/config.json`:
   - `providers` (and `ollama`) -> `providers`
   - `modelOverrides` -> `models.overrides`
   - `routing.mode` / `mode` -> `routing.mode`
   - `crossProviderCascade` -> `routing.crossProviderCascade`
   - `budget`, `cache`, `alerts`, `anomaly` -> the matching v1 sections (the
     cache stays off unless the old config turned it on)
   - `dashboard.showRequestContent` -> `contentLog.enabled`
     (on unless explicitly `false`, matching legacy behaviour)
   - `rateLimit`, `traces` -> preserved as-is with a warning (not yet modelled in v1)
2. Copies the legacy data files into `~/.aiproviderproxy/`:
   `history.jsonl`, `routing-log.jsonl`, `agents.json`, `sessions.db`,
   `budget.db`, `alerts.db`, `osmosis.db`, `mesh.db` (to `mesh/mesh.db`), and
   the `traces/` and `cache/` directories.
3. Writes a marker file `~/.aiproviderproxy/.migrated-from-relayplane.json`.

RelayPlane cloud telemetry and `api_key` are intentionally **not** migrated
(the cloud integration is removed, decision D-001).

## Idempotency

Re-running is a no-op once the marker file exists. Use `--force` to run again
(for data files; a `config.json` that exists stays). `--replace-config` runs again
and replaces the config as well; the one before is kept as
`config.json.before-migration-<time>`, one copy per run.

## When aipp has been used already

Nothing of yours is written over (Task 147). A `config.json` that exists stays,
unless you give `--replace-config`. A history, budget or other data file that exists stays
in any case, and the command names both files: to use the old one instead, move
yours away and run it again with `--force`.

The gateway must not be running: it has these files open. The command refuses
while one uses the same home. It also stops, with nothing written, when
the old config is not valid JSON.

## Rollback

The migration **never modifies `~/.relayplane`**. To roll back, simply keep
using the old RelayPlane install (or point tooling back at `~/.relayplane`).
Nothing needs to be undone; you may delete `~/.aiproviderproxy` if you want a
clean slate.

## Safety

- The source tree is read-only during migration.
- The target `config.json` is written atomically (FR-CONFIG-002, FR-CONFIG-008).
- Secrets are never embedded in the migrated config; providers reference
  credentials by env var or file (FR-CONFIG-004).
