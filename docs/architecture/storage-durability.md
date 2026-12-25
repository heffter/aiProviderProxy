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

## Schema versions

Each database file has one owner (the outbox, the budget ledger, the
sessions and traces sinks, the alert store, the response cache, the mesh
store). The owner lists its schema as ordered steps and calls `migrate` in
`src/ops/sqlite.ts` when it opens the file (Task 114). The file's version is
SQLite's `user_version`: the number of steps applied.

- An up-to-date file costs one read and takes no lock.
- Pending steps run in one `BEGIN IMMEDIATE` transaction, and the version is
  read again inside it. When the gateway and an `aipp` command open the same
  file at the same moment, the second waits for the first and then finds
  nothing to do. Before, each store looked for missing columns on its own
  and two processes could both add the same column; the second failed with
  "duplicate column name".
- A step that fails rolls the whole upgrade back and the error names the
  owner and the step.
- A file written before this mechanism has version 0 whatever it holds. The
  steps that existed then tolerate their own result (`CREATE TABLE IF NOT
  EXISTS`, `addColumnIfMissing`). A step added from now on is plain SQL and
  runs once.
- A file with a higher version than the running build knows was opened by a
  newer build. It is left as it is: so far every step only adds, and an
  older build does not read the additions.

To change a schema, append a step to the owner's list. Never edit or
reorder a step that has shipped.

## Spend files, and one gateway at a time (Task 143)

`overflow-spend.json`, `provider-limits.json` and `local-key-spend.json` are held
in memory and written whole, by a temporary file and a rename. Two rules protect
them:

- **One gateway per state directory.** `aipp start` takes a lock before it opens
  anything (`src/runtime/instance-lock.ts`): a named pipe on Windows, a local
  socket elsewhere, named after the directory. The system releases it when the
  process ends, also after a crash, which a lock file with a process id does not
  give. Without it a supervisor started a second gateway while the first was still
  finishing its requests, and each erased the other's spending.
- **A file that cannot be read** is moved to `<name>.damaged-<time>` and reported.
  Its cap starts from $0, but the evidence stays.

Money for requests in flight is reserved in memory
(`src/ops/budget/reservations.ts`) and ends with the process. The spend ledger in
`budget.db` is the one that keeps such liability across a restart.
