# Local storage durability

Task 28 (PRD v2.3 sections 10.2 and 10.3). This page states what the gateway's
local SQLite databases guarantee after a crash, and how to change it.

## Databases

All of them are opened through `openDb()` in `src/ops/sqlite.ts`. A guard test
fails if any other source file calls `new Database(`.

| Database         | Path under the data dir              | Contents                           |
| ---------------- | ------------------------------------ | ---------------------------------- |
| Tokemetry outbox | `tokemetry-outbox.db` (configurable) | usage events awaiting export       |
| Budget           | `budget.db`                          | spend ledger (`spend_log`)         |
| Alerts           | `alerts.db`                          | fired alerts (pruned after 7 days) |
| Response cache   | `cache/index.db`                     | cached responses (off by default)  |
| Mesh             | `mesh/mesh.db`                       | local knowledge atoms and episodes |
| Sessions         | `sessions.db`                        | per-session rollups                |
| Traces           | `traces/index.db`                    | trace hashes                       |

## Pragmas set on every open

- `journal_mode = WAL`.
- `synchronous = FULL` by default. This must be set on every open: better-sqlite3
  is compiled with `SQLITE_DEFAULT_WAL_SYNCHRONOUS=1`, so a WAL database that is
  reopened without the pragma silently runs at `NORMAL`. Before Task 28 the
  outbox claimed its writes were fsynced, but that was false from the second
  start onward.
- `busy_timeout = 1000` ms by default. It is kept short because database calls
  run synchronously on the event loop. A longer wait would stall every request.

## Guarantees

| Failure                   | `synchronous = full` (default)                                    | `synchronous = normal` (opt-in)                                    |
| ------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| Process killed or crashes | committed rows survive                                            | committed rows survive                                             |
| OS crash or power loss    | committed rows survive, if the filesystem and device honour fsync | the most recent commits may be lost; the database stays consistent |

"Committed" means the write call has returned. On the Jetson, verify that the
NVMe device and filesystem honour fsync before relying on the power-loss row of
the table. This is part of the device baseline in task 19.

## Configuration

```json
{
  "storage": {
    "sqlite": { "synchronous": "full", "busyTimeoutMs": 1000 }
  }
}
```

The runtime applies these settings before any subsystem opens a database
(`configureSqlite` in the composition root).

## Ledger history

Spend rows are never deleted to change a total. Administrative adjustments
are separate ledger events, in line with PRD section 9.4.

`BudgetManager.reset()` was retired in Task 102. It appended offsetting rows
with model `adjustment:reset` to bring the day's totals to zero. Nothing in
the product called it (the dashboard's reset clears only its own counters),
and it lowered the month's total by a day of real spend, which would have
let a monthly ceiling be passed. Rows it wrote in an old ledger are still
summed like any other row.
