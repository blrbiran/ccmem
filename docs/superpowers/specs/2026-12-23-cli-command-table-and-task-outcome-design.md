# One command table for the CLI, and a stored outcome for each task

Session `df795fb6` (interactive, run from Orca), 2026-12-23. Base: ccmem `5acd004`. Tester issues #781, #782, #783 and the
rest of #775. Two independent parts; each ships on its own.

# Part A. The command table

## A1. Problem

`scripts/cli.mjs` answers four questions about a command in four different places: what it accepts (scattered `if` blocks and
`args.includes`), what help says (one long literal), whether it may write or open an older store (`isReadOnlyVerb`, special
cases), and what it runs (an `else if` chain of 1,600 lines). Nothing keeps them equal, so:

- `pin 1 --remvoe` pins: an unknown flag is dropped and the opposite write happens. `forget 1 --bogus` archives.
  `admin store backup --bogus --json` writes a 270 KB file and prints text.
- `admin cron`, `admin daemon`, `admin alias` without a subcommand exit 0; `admin store` exits 64.
- `show 99999999 --json` exits 0 with `memory: null`; `audit show abc --json` answers in plain text.

## A2. Invariants

- A-I1. A command runs only after every argument was recognised. An unknown, repeated or misplaced argument exits 64, names
  the argument and the command's usage line on stderr, and opens no store.
- A-I2. A help flag anywhere before `--` prints usage, exits 0, and opens and writes nothing (#615).
- A-I3. Help text, validation and the read/write mode of a command come from one entry.
- A-I4. With `--json`, where a command supports it, every answer on stdout is one JSON document, errors included.
  A command that has no JSON form refuses `--json` as an unknown argument instead of ignoring it.

## A3. The table

`scripts/lib/cli/commands/*.mjs` export entries; `scripts/lib/cli/registry.mjs` collects them; `scripts/cli.mjs` is reduced to:
find the entry by the longest matching path, answer help, parse, open the store in the entry's mode, run, close.

```js
{
  path: ['admin', 'store', 'backup'],
  summary: 'VACUUM INTO global.db.bak.<ms> beside the store (never overwrites)',
  positionals: [{ name: 'id', kind: 'memory-id', required: true }],
  options: { json: { type: 'boolean' } },          // node:util parseArgs shape, plus `value`, `help`, `integer: {min}`
  check: (intent) => void,                          // cross-option rules; throws CliUsageError
  store: 'none' | 'read' | 'write' | 'daemon-control',   // or (intent) => one of them (diagnose)
  run: async (intent, { db, stdout, stderr, cwd }) => exitCode | undefined
}
```

- Parsing stays in `parseIntent`; the table feeds it. No second parser and no new dependency.
- The usage line is generated from `path`, `positionals` and `options`. A group's page (`ccmem admin cron --help`) lists its entries.
- `store: 'read'` is what `isReadOnlyVerb` answers today; `daemon-control` is `forDaemonStop`. `getDb` stays lazy for entries that
  may answer without a store.
- A group with no subcommand prints its usage on stderr and exits 64, for every group. `ccmem` alone still prints help, exit 0.
- `--` keeps meaning "the rest are positionals", so a memory that starts with `--` can still be saved. `admin -- <command>` stays.

## A4. Contracts that must not move

Orca calls this CLI. These are pinned by tests written against the base before anything moves:
`orca-outcome --help` exit 0 and bare `orca-outcome` exit 64; `orca-correction upsert|withdraw`; `orca-outcome upsert|list`;
`export --json --current-for-run [--query-stdin]` with its fixed error texts and exits 1/2; `export --json --scope`;
`list --json`, `show --json`. Also: `eval` hands its arguments to the child untouched; `install`/`uninstall` keep
their exits and target checks; `llm approve` refuses with 77 without a terminal; every existing accepted spelling still works.

Behaviour that changes on purpose: the exits of A2 and A3; `show <missing> --json` answers
`{ "error": { "code": "memory_not_found", "id": n } }` with exit 1; `audit show abc --json` answers an error envelope with exit 64.
If an Orca caller depends on the old `show` answer, keep the old body and add the exit only; check before changing.

## A5. Order

1. Characterization tests over the A4 list, green at the base.
2. The registry and the write commands (`pin forget promote revert resurrect save import mode`, `admin store`, `alias`, `llm`,
   `semantic`, `cron run`, `daemon`, `tasks-prune`, `repair-legacy-schema`, `migrate`, `install`, `uninstall`).
3. The read commands. Then the old chain, `isReadOnlyVerb`, the help literal and the "handled below" blocks are deleted. No command
   is left on two paths at the end.

A registry walk is the regression test: for every entry, an unknown flag, a repeated flag and an extra positional each exit 64
with no data root created; `--help` exits 0 with no data root created. The walk covers commands added later.

# Part B. The outcome of a task

## B1. Problem

Whether a task run was a failure is decided at read time from the wording of `error_excerpt`, twice: `classifyTaskRow` in JS
and `buildTaskClassificationSql` in SQL. The writer knows the answer and does not store it. Each new kind of settlement has
therefore been miscounted until its wording was added (#767, now #782): when the backend is down or times out,
the loop retries without moving the cursor, nothing is lost, and health reports one failure per attempt with
`last_error=codex exec timeout`. Measured on the live store at 2026-12-23: `failed_24h` 11, `last_error` a spawn ENOENT.

## B2. Invariants

- B-I1. The process that settles a task stores what happened, once. Readers never look at wording.
- B-I2. A failure is a run whose input was tried and did not work. Waiting for a backend is not one, but it is counted and visible.
- B-I3. Migrating changes no other column and deletes nothing.

## B3. The column

Migration `027_task_outcome.sql` adds `tasks.outcome TEXT`, null while queued or running. Values are today's `TASK_OUTCOME` words
(`success`, `skip`, `deferred`, `chunk_retry`, `observation_gap`, `reclaimed`, `failure`) and one new one, `backend_retry`:
the dispatch error says the backend gave no answer (`backendUnavailable`, `callFailed`, exhaustion) and a retry was queued.
If no retry was queued the outcome is `failure`: the work is over and did not happen.

- Writers: the settlements in `scripts/daemon/loop.mjs` and `reclaimOrphanedTasks`. The dispatch result names a skip's
  category as a value (`{ skipped, outcome }`), not by the first word of its reason.
- Readers (`metrics-rollup`, `admin/cron`, `admin/daemon`, `admin/diagnose`): `outcome IN (...)`.
- History: the migration sets `outcome` for settled rows once, from the same rules the readers use today. That SQL then exists
  only in the migration. Rows whose text shows a backend timeout stay `failure`: the old store does not say which they were.
- `classifyTaskRow`, `buildTaskClassificationSql` and the marker-only variant are deleted. `taskClassificationSql(db)` existed for a
  store older than `reclaimed_ms`; read-only commands may still open such a store before it is migrated (#593), so on a store
  without `outcome` the health counts are reported as unavailable, with the existing "schema behind" line. They are not guessed.
- `admin repair-legacy-schema` and the canonical `tasks` DDL learn the column.

Readouts: `backend_retry_24h` beside `reclaimed_24h`; `last_error` comes from failures only. If every recent run is
`backend_retry`, health must still say so: `daemon status` prints `backend_retry_24h=N last_backend_error=<text>`, and
`cron list --issues` lists a `backend_retry_24h` item. A backend that has been down for hours is not a healthy day.

## B4. Migration safety

The daemon applies migrations itself and backs up first (2026-12-20 spec). The backfill runs in the migration's transaction. It is
run first on a copy of a real-size store (19,293 task rows), with its time and the count per outcome recorded here, and compared
with `classifyTaskRow` over the same rows: the two must agree on every row. Rolling back: the column is additive; older code
ignores it if it opens a newer schema. State what an older release does with schema 27 and write the exact steps here.

## B5. Failing observations first

1. Three `callFailed` retries then a success: `failed_24h` 0, `backend_retry_24h` 3, `last_error` null. Red at the base.
2. The same plus one real failure: `failed_24h` 1 and `last_error` names it.
3. `cron list --issues` and the daily rollup agree with (1) and (2).
4. A migrated store gives the same counts for its old rows as the base code gave.

# Revision 1 (independent review, 2026-12-23)

An independent reviewer ran about 110 CLI probes and a prototype migration on a copy of the real store. Where this section and
an earlier one disagree, this section wins. The reviewer's inventory of every command (arguments, exits, store use, `--json`) is
in the plan and is the compatibility reference for Part A.

## Part A

- **R1 store modes.** Five: `none` (the command opens its own connection, or none: `migrate`, `repair-legacy-schema`,
  `tasks-prune`, `db-stats`, `release`, `install`, `eval`, `diagnose --migrations`, `export --current-for-run`), `existing-read` (an
  existing store or null, never created: `mode` without an argument, `audit show`), `read`, `write`, `daemon-control`. A function
  of the intent is allowed where the mode depends on it (`mode`, `diagnose`, `export`).
- **R2 parsing.** `parseIntent` honours `multiple: true` (`repair-legacy-schema --table` twice is valid). An option may declare
  `optionalValue: <default>`: `--embedding-circuit` alone means `status`, `cron list --history` alone means 10, also before another flag.
  `--` ends options, so `save -- --help` saves. Missing required arguments are usage errors like unknown ones: 64 with the usage
  line, for every command and group that exits 0 today without them (`show forget pin promote revert`, `admin alias`,
  `admin cron run`, `audit`, `admin` and its groups).
- **R3 exemptions, by name.** `eval` is handed to its implementation untouched, usage exit included. An entry may set
  `usageExit: 2` with its fixed error text: only `export --current-for-run`. The registry walk reads both from the entry; it has no
  other list. The literal verb `unknown` is deleted.
- **R4 `show <id> --json` with nothing to show exits 2**, as text mode does, and prints `{ "status": "not_found", "error": ... }`;
  the message says the memory is not available here (it may be archived or belong to another project). Orca maps exactly
  exit 2 to "no such memory" (`Orca/src/memory/ccmem.ts`); exit 1 becomes a 502 there. This replaces A4's sentence on `show`.
- **R5 one error shape.** `{ "status", "error" }`, plus `code` or `id` where useful: the shape `release`, `diagnose` and
  `repair` print already. The message also goes to stderr, where Orca reads it.
- **R6 the probe.** Orca runs top-level `ccmem --help` and looks for `orca-outcome`. Pinned: exit 0, contains that text. The top-level
  page therefore lists commands, not only groups.
- **R7** `integer: {min}` is not added; `parseInteger` in `run` or `check` is enough.
- **R8 tests tied to the old form**: `help-never-writes` (usage line of a subcommand's help), `readme-command-coverage` (reads
  `cli.mjs` source; it should read the registry).

## Part B

- **R9 the migration must not switch memory off.** While a non-additive migration is pending, hooks inject nothing.
  `isAdditiveMigration` learns one more shape: an `UPDATE` whose SET list names only columns the same file adds. Negative
  tests: a SET of any older column, a column added by another file, a subquery that writes, a second statement hidden after it. The
  backfill has `WHERE outcome IS NULL`.
- **R10 rollback.** `release rollback` refuses a store newer than the target release. Steps, written in the migration's header and here:
  1. `ccmem admin daemon stop`; do not start the new code again.
  2. `ccmem admin store backup`.
  3. On `global.db`: `BEGIN IMMEDIATE; ALTER TABLE tasks DROP COLUMN outcome; DELETE FROM schema_migrations WHERE to_version = 27;
     UPDATE schema_meta SET version = 26; COMMIT;`
  4. `ccmem admin release rollback --restart`.
  The SQL and the switch were run by the reviewer on a synthetic store. Restoring the backup instead would lose memories.
- **R11 one transaction.** `runTask` schedules the retry and settles the row in one transaction, so `backend_retry` is written exactly
  when the retry exists. A busy database leaves the row `running` for reclaim, never `failed` with no retry.
- **R12 which errors.** `backend_retry` needs `backendUnavailable`, `callFailed` or an exhaustion on the error, and a queued retry.
  Any other retried error (a busy database, a bad answer) is `failure`.
- **R13 the failure set** is one exported constant: `failure`, `chunk_retry`, `observation_gap`, as today.
- **R14 null** means not settled, or `superseded` (1,708 rows on the real store). The backfill leaves both null.
- **R15 wording that stays a signal**: the marks on queued retry rows (`UNAVAILABLE_RETRY_MARK`, `EXHAUSTED_RETRY_MARK`,
  `retry: `, `chunk_retry:<n>:`). B-I1 is about settled rows. The legacy CHECK fallback (`failed` plus the suffix) stays as the stored
  status.
- **R16 rollup.** A backend retry still counts in `llm_calls` as every run does today, and not in failures. The rollup gets
  no new column; the live counts are in `daemon status` and `cron list --issues`.
- **R17 `diagnose`** counts extraction timeouts from the cost log through the daemon's `countExtractionTimeouts`, not from wording.
- **R18 shapes.** There is no canonical `tasks` DDL; `feedback-schema.mjs` freezes known legacy shapes. It gains the shape a legacy
  store has after 027, so `known_legacy` stays recognised.
- **R19 unmigrated store.** Only `admin daemon status` can meet one. It returns null for the outcome counts and prints
  `unavailable`, as `timeouts_24h` does. No other reader checks.
- **R20 measurement.** On a copy of the real store (19,313 rows) the backfill agreed with `classifyTaskRow` on every row in 5 of 5
  runs; the UPDATE took 41 to 76 ms. `last_error` has no 24-hour bound, so B5 (1) holds for a store without an older failure.

# Corrections from implementing Part B (2026-12-23, branch `feat/1223-task-outcome`)

Each names the sentence it corrects; the rest of Part B and R9 to R20 was built as written.

- **C-B1 (R9).** The new shape also makes `010_v08_backlog.sql` additive: its UPDATEs fill only the `duration_ms` columns it adds.
  This decides nothing (a store below 15 always has the non-additive 015 pending). The check refuses every subquery, not
  only one that writes, and any quoted or bracketed identifier. It does not see triggers a store already has; no shipped trigger
  is on `tasks`.
- **C-B2 (R12).** "A queued retry" is a row that was written: a summarize row naming no session queues nothing and is a `failure`.
- **C-B3 (R18).** The frozen legacy shape is replaced, not joined, by the one with `outcome`. Shapes are compared only at the current
  schema version, so a store at 27 without the column is damaged, and calling it `known_legacy` would promise a rebuild that the
  repair's layout check refuses.
- **C-B4 (R15).** The guard that prefixed `error: ` to a real error worded like a legacy skip is deleted with the classifier: the
  outcome says it is a failure, whatever the text.
- **C-B5 (B3 readouts).** The backend counts are the last items of the existing line: `ccmem: memory extraction recovery ...
  backend_retry_24h=N last_backend_error=<text>`, printed when N > 0. `last_backend_error` is of the same 24 hours as the count.
- **C-B6 (R17).** `diagnose` now counts calls that timed out, retries included, so its line reads
  `N memory extraction calls timed out in the last 24 h`. The count no longer depends on the `tasks` shape; it is null only when the
  cost log cannot be read.
- **C-B7 (B4, an older release on schema 27).** It opens the store and runs: it has no pending migration and ignores the column.
  Rows it settles have no outcome, and migrating again does not fill them while the version stays 27. That is why R10 drops
  the column before going back: the next upgrade then fills every row again (a `backend_retry` comes back as `failure`).
- **C-B8 (B4, measurement).** Read-only `.backup` copy of the live store, 370,577,408 bytes, 19,326 task rows, base classifier from
  `47a7cba`: 0 rows disagree, and no other column of `tasks` changed. Outcomes: success 16,803, skip 543, failure 171, deferred 78,
  chunk_retry 11, reclaimed 8, observation_gap 2, null 1,710 (1,708 superseded, 1 queued, 1 running). The UPDATE took 38.9 to 204.6 ms
  in 5 runs on a loaded machine; the whole `openDb({ migrate: true })`, backup included, 4.8 s once. The 24-hour counts were the
  same before and after (failed 12, skipped 20, reclaimed 2, chunk_retry 8, observation_gap 2). The rollback SQL took 89 ms on that
  copy, and the base release's `daemon status` answered on it both at 27 and after the rollback.

# Corrections from the implementation of Part A (2026-12-23, session `df795fb6`, base `bb729f8`, rebased onto `651c06b`)

- **C-A1 one table file (replaces A3's first sentence).** All entries are in `scripts/lib/cli/registry.mjs`, and `run` is
  `[module, export]`, imported when that command runs. Entries exported from `commands/*.mjs` would load every command's
  implementation at each start.
- **C-A2 `run(intent, { openStore, verb, invokedRoot })`.** The command opens the store itself, in the mode its entry declares, so one that
  refuses early creates nothing. It returns the exit code.
- **C-A3 `choices`, `parse` and `required`** are declared on options and positionals. `check` holds only rules across arguments.
  This is what R7 left to `run` or `check`; help and validation then read the same words.
- **C-A4 `when`.** `export --current-for-run` is a second entry for the path `export`, chosen by its flags, because its options, exits
  and store use share nothing with `export`.
- **C-A5 `diagnose --migrations` is `existing-read`**, not `none` (R1): it reads an existing store and never creates one.
- **C-A6 `orca-correction upsert|withdraw` and `orca-outcome upsert` accept `--json`.** Their success answer is always JSON; the flag
  adds the JSON form of a refusal.
- **C-A7 `admin cron list`**: `--history` and `--task` go together, and `--issues` goes with neither. One of them alone was ignored.
- **C-A8 `ccmem admin llm use <unknown>` stays exit 1**: the backend names are the command's own check, not the table's.
