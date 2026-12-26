# The daemon repairs constraint-only table drift at start (#635, #661, #693)

Status: draft rev1, 2026-12-19 (Orca session `cacc0708`, ccmem base `5ef4406`). Human ruling 2026-12-19: "auto-repair at
migration time instead of a person running the repair command" (agent recommendation accepted).

## 1. Problem

Two ccmem tables carry CHECK constraints in some old stores that the shipped schema no longer has:
`memory_feedback.injection_source/outcome` (refuses `summarize_pending` judgments, #635) and `tasks.status` (refuses
`skipped`, #661). SQLite cannot alter a CHECK; only a table rebuild removes it. ccmem's answer today is a manual command,
`admin repair-legacy-schema`, which:

- refuses unless the live `CREATE TABLE` text equals one registered legacy text exactly (`KNOWN_LEGACY_SHAPES`, one per
  table). The tester's store has a `tasks` CHECK variant that is not registered, so the command answers
  `refused / preflight / shape_tasks` and the person has no way out (#693 reports the same diagnosis);
- needs the person to stop the daemon, preview, copy a plan id and apply.

The exact-text gate is redundant: the plan already refuses unless the table's full column layout
(`pragma_table_xinfo` + `pragma_table_list`) and its indexes equal the shipped ones, and the apply rehearses on a copy,
backs up, verifies every row, the inventory and integrity, and commits in one transaction. What the text gate adds is
only "a person has seen this variant before", which is what keeps the tester stuck.

## 2. Design

If the schema had been designed for this from the start, a migration that changes constraints would rebuild the table,
and a store would converge to the shipped definition without a person. ccmem keeps its careful repair machinery and
changes two things.

### 2.1 Repairable = same columns and indexes, any constraint text

`buildLegacySchemaRepairPlan`: a target whose shape verdict is `known_legacy` **or** `mismatch` is a rebuild candidate.
The existing layout gate (`layout_<table>`) and index gate (`indexes_<table>`) stay and are now the definition of
"repairable"; a missing table or a different column layout is still refused with its precise reason. The rebuild writes
the shipped definition and copies rows by explicit column list (unchanged). The plan's change text for a `mismatch`
table says: "Replace the table definition with the shipped one (same columns and indexes; its constraints differ)."

The diagnosis message for `mismatch` (`feedback-schema.mjs`) stops telling the person to ask a maintainer when the
difference is constraints only; it says the daemon repairs it at its next start.

### 2.2 The daemon runs it at start

`scripts/daemon/main.mjs`, after `openDb()` (migrations applied) and **before** `acquireDaemonLock` (the apply refuses
while a `daemon_lock` row exists, and nothing else may hold the store as daemon):

1. Read both shape verdicts (cheap: two schema reads). If both are `match`, do nothing (the common case, every start).
2. Otherwise preview the repair for the non-matching tables and, if the preview is not refused, apply it with the
   preview's plan id. The apply's own guards decide everything (writer reservation by `BEGIN IMMEDIATE`, backup,
   rehearsal, verification, single commit, rollback on any failure).
3. Record the outcome as one audit row `legacy_schema_repair` (`status`, `reason`/`error`, `tables`, `backup.path`).
4. A refusal or failure never stops the daemon: it starts as it does today (the store is no worse than before).
5. No retry storm: a failure **after** preflight (a backup was written) stores its plan id in `config_kv`
   (`legacy_schema_repair_failed_plan`); a later start skips the apply while the plan id is the same, so a store that
   cannot be repaired does not get one more backup per start. A changed store (different plan id) is tried again.

### 2.3 Invariants

- I1. A store whose two tables match the shipped schema sees no extra writes and no backup at daemon start.
- I2. The rebuild happens only when column layout and indexes equal the shipped ones; otherwise refused, as today.
- I3. Rows, sequences, every other table and integrity are verified equal before commit (existing apply checks).
- I4. A failed or refused auto-repair leaves the store unchanged and the daemon running.
- I5. At most one backup per distinct plan id that failed after preflight.

## 3. Failing observations (before)

- F1. A store whose `tasks` has a status CHECK text not in `KNOWN_LEGACY_SHAPES` but the shipped layout and indexes:
  preview refuses `shape_tasks`.
- F2. Starting the daemon on the #635 legacy `memory_feedback` leaves the CHECK in place; judgments keep failing.

## 4. Cost

Once per store that needs it: one backup and one rehearsal copy of `global.db` (disk ≈ 2× the store until the scratch
copy is removed; the backup stays like a migration backup), and an O(rows) copy of the two tables. Every other start:
two schema reads.

## 5. Tests (each names the mutation it catches)

- T1 preview: an unregistered CHECK variant on `tasks` (same layout and indexes) plans `rebuild`; a variant with one more
  column is refused `layout_tasks`. Mutation: keep refusing `mismatch`.
- T2 daemon start: a store with the legacy `memory_feedback` is repaired before the lock is taken; the CHECK is gone,
  a `summarize_pending` judgment row inserts, one `legacy_schema_repair` audit row says `applied` with a backup path.
  Mutation: skip the call.
- T3 a matching store: no backup file appears, no audit row. Mutation: run the apply unconditionally.
- T4 a failure after preflight (injected) leaves the store unchanged, records the plan id, and the next start makes no
  second backup. Mutation: drop the plan-id skip.

## 6. Out of scope

`#593`'s readable last-refusal for the migration gate (the audit row above covers this repair only), other tables,
retiring the manual command (it stays for an operator who wants a preview).

## 7. Revision 2 (2026-12-19, after independent review; supersedes §2.2, §4, §5 where it says so)

Review: 3 blockers, 6 should-fix, 2 nits; all taken.

- R2.1 (blocker 1) **Lock first.** The daemon takes its lock (`acquireDaemonLock`, which already takes over a crashed
  predecessor's stale row), then repairs. `applyLegacySchemaRepair` gains `owner` (the daemon's credential): a
  `daemon_lock` row is admitted only when `matchesDaemonCredential(readDaemonLock(writer), owner)`; any other row still
  refuses `daemon_lock_present` (the manual command passes no owner, unchanged). The heartbeat timer starts after the
  repair, so the row is the same in the snapshot and at commit.
- R2.2 (blocker 2) **Attempt marker outside the store, written before the backup.** `<dataRoot>/legacy-schema-repair.json`
  (0600; the data root is already redirectable) holds `{ planId, at }`. The daemon skips the apply while the marker names
  the current plan id, writes it before the apply, and removes it only on `applied` or `no_change`. A repair killed
  mid-way (SIGKILL after the launchd exit timeout) therefore costs at most one backup per plan id. Removing the file
  retries.
- R2.3 (blocker 3, should-fix 5) **No rehearsal in the daemon path.** The live rebuild is one transaction fully verified
  before `COMMIT`; the rehearsal copy doubles I/O while hooks wait. `apply` gains `rehearse` (default true for the manual
  command, false for the daemon). The window in which CLI hooks wait on the write lock (they give up after 5 s) is the
  backup + rebuild + verify; it is measured (§7 measurement) and recorded as `lock_ms` in the audit row.
- R2.4 (should-fix 4) Constraint-only drift also covers column `COLLATE`, conflict clauses and `AUTOINCREMENT`, which the
  layout gate cannot see; the rebuild converges them to the shipped definition and rows are verified byte-exact, so none
  loses data; a shipped CHECK stricter than a stored row fails the `INSERT … SELECT` and rolls back. The plan's comment
  that "the exact shape matcher established AUTOINCREMENT" is corrected; `requiresRebuild = status !== 'match'`.
  A target table that is **missing** still refuses `shape_<table>` (selected or not), as today.
- R2.5 (should-fix 6) One migration reference is built per start and passed to the shape check and the preview. The
  daemon's backup is pruned like a migration backup (`prune: true`, `migration_backup.max_keep`).
- R2.6 (should-fix 7) The ledger gate (`invalid_migration_ledger`) can still refuse the tester's store; the audit row
  names the reason. F1 is claimed fixed only for stores that pass the other gates; the tester re-runs
  `admin repair-legacy-schema --table tasks --dry-run` to confirm.
- R2.7 (should-fix 8) Existing refusal cases that change: "extra feedback CHECK" and "feedback literal case" now plan a
  rebuild; "no-agent feedback", "NBSP in a feedback column name" → `layout_memory_feedback`; "nullable attempts" →
  `layout_tasks`; "missing tasks" and "missing unselected feedback" keep `shape_*`.
- R2.8 (should-fix 9) The whole daemon step is in a try/catch: any throw writes the audit row (`status: 'error'`), keeps
  the marker, and the daemon continues.
- R2.9 (nit 10) The `mismatch` diagnosis says "the daemon repairs it at its next start" when the columns match the
  shipped layout (`checkConstraintsDiffer` and no column differences), and keeps "ask a maintainer" otherwise.
- R2.10 (nit 11) T5: a stale `daemon_lock` row of a crashed predecessor, then a start that repairs.

**Measurement (rev2 R2.3).** `autoRepairLegacySchema` on a synthetic 315 MB store (50,000 `memory_feedback` rows with the
legacy CHECK + 300 MB of padding), WAL, lock held by the caller, `rehearse: false`, 3 runs: wall 3,152 / 2,071 / 2,408 ms,
all `applied`, no failures. Bottleneck: the full-store backup and `integrity_check` (row copy of one table is small).
Noise: machine load average 20–22 during the runs (other test suites). The hook busy timeout is 5 s, so a hook arriving in
the window waits and proceeds; on a store several times larger a hook could time out once. Script: Orca session
`cacc0708` scratchpad `measure-repair.mjs` (not kept). The shared reference is built once for the shape check and the
preview; the apply builds its own (one more in-memory migration run, small next to the backup).

## 8. Revision 3 (2026-12-19 evening, Orca session `ce93dd9a`, ccmem base `8eb28f2`; supersedes R2.4's column rule and R2.7's "nullable attempts" line)

Human ruling 2026-12-19 (agent recommendation accepted): a table whose columns have the shipped names, order and
declared types converges to the shipped definition; a NULL in a column the shipped schema declares `NOT NULL` with a
default becomes that default.

### 8.1 Failing observation (tester, 52nd round)

The tester's store, after the rev2 daemon start: `legacy-schema-repair.json` `planId: refused:shape_tasks:…`, audit
`{status:"refused", reason:"shape_tasks"}`. `admin diagnose --migrations` reports
`tasks_schema.difference.changedColumns = [{name:"attempts", fields:["notNull"]}, {name:"duration_ms",
fields:["notNull","default"]}]`, `missingColumns: []`, `extraColumnCount: 0`. The live columns lack `NOT NULL` (and, for
`duration_ms`, `DEFAULT 0`); everything else equals the shipped layout. Rev2 refuses this (R2.7 "nullable attempts →
`layout_tasks`"), so the judgment writes of #635 keep failing on that machine.

### 8.2 Why the rule changes rather than the list growing

Rev1 replaced an exact-text list with a layout gate; rev2 made the gate cover constraint text. Each round admitted one
more kind of drift the tester actually had. `NOT NULL` and `DEFAULT` are constraints too: they describe which rows may be
written, not which data a row holds. The data-shape facts that a rebuild must not change are the column names, their
order, their declared types (affinity), the primary key and hidden-ness. Those stay the gate; every other column
attribute converges, and whether the existing rows fit the shipped constraints is decided by the rows themselves, once,
inside the verified transaction (as rev2 already does for CHECK).

### 8.3 Design

- R3.1 **One predicate, one place.** `feedback-schema.mjs` exports `convergibleColumns(live, shipped)` over
  `pragma_table_xinfo` rows: true when both have the same column count and, per position, equal `cid`, `name`, `type`,
  `pk`, `hidden` (`notnull` and `dflt_value` may differ). The diagnosis (R2.9's "the daemon repairs it at its next start"
  message) and the repair plan's layout gate both call it; `pragma_table_list` (`ncol`, `wr`, `strict`) still has to be
  equal. A missing table, a missing/extra/renamed/retyped/reordered column still refuses `shape_<table>`/`layout_<table>`.
- R3.2 **Fill, decided in preflight.** For each selected rebuild column whose shipped `notnull = 1` while the live
  `notnull = 0`, the plan counts live NULLs (`SELECT count(*) … WHERE col IS NULL`). If the count is non-zero and the
  shipped column has a default, the copy fills them: `INSERT … SELECT …, coalesce(col, <shipped dflt_value>), …`. The
  default text comes from the shipped reference schema (`pragma_table_xinfo.dflt_value` of the in-memory migration run),
  never from the live store. If the shipped column has no default and NULLs exist, preflight refuses
  `null_<table>_<column>` (before any backup, so I4/I5 hold and the daemon records a precise reason).
- R3.3 **Verification knows the fill.** `checkSelectedRows` compares each rebuilt row with the snapshot row through the
  same expression: for a filled column the expected value is `coalesce(b.col, <default>)`; every other column stays
  byte-exact. A rebuild that fills a column it did not plan to fill, or fails to fill one, fails verification and rolls
  back.
- R3.4 **The plan says what changes.** Each rebuilt table's `changes` lists, derived from the two definitions:
  `Replace the table definition with the shipped one.` plus one line per column whose `NOT NULL`/`DEFAULT` changes, and
  `Fill N NULL <column> rows with the shipped default <dflt>.` when N > 0. `fills: [{column, rows, value}]` joins the
  plan contract (so the plan id changes when the NULL count does) and the daemon's audit row. `CHECK_CHANGES` (the
  per-table prose for the two registered legacy texts) is removed: the derived text covers them.
- R3.5 **Unchanged.** The index gate, ledger gate, sequence checks, owner-admitted lock, marker, `rehearse: false` for the
  daemon, backup pruning, audit row and the manual command's preview/confirm flow.

### 8.4 Invariants (added to §2.3)

- I6. A rebuild changes no value except NULLs in planned fill columns, each to the shipped default.
- I7. The diagnosis says "the daemon repairs it at its next start" exactly when the repair plan's layout gate admits the
  table (same predicate).

### 8.5 Tests (each names the mutation it catches)

- T6 the tester's shape (`attempts INTEGER DEFAULT 0`, `duration_ms INTEGER`, shipped otherwise) with rows holding NULL
  in both: the daemon start applies; afterwards the columns are `NOT NULL`, the NULL rows read `0`, every other value is
  unchanged, the audit row lists both fills with their counts. Mutation: keep comparing `notnull`/`dflt_value` in the
  gate (refuses `layout_tasks`).
- T7 the same shape without NULLs: applies, no `fills`. Mutation: always coalesce (the plan reports fills of 0 rows /
  the contract changes).
- T8 verification: a rebuild that coalesces a column not in `fills` fails verification and rolls back. Mutation: compare
  filled columns with plain equality (the expected-value expression is ignored).
- T9 a retyped column (`attempts TEXT`) and a reordered column still refuse `layout_tasks`. Mutation: drop `type`/`cid`
  from the predicate.
- T10 diagnosis: the T6 store's verdict carries the "daemon repairs it at its next start" message. Mutation: diagnosis
  keeps its own column comparison.
- T11 shipped `tasks.type` is `NOT NULL` without a default: a live `type TEXT` (nullable) with one NULL row makes
  preflight refuse `null_tasks_type` with no backup written; without NULL rows the same store applies. Mutation: fill
  with NULL / skip the count (the insert fails after the backup).

### 8.6 Cost

The NULL counts are one scan per filled column of the selected tables, only when a rebuild is already planned (stores
that match pay nothing). The rest is rev2's cost.

### 8.7 Revision 3 review (independent reviewer, same day): 1 blocker, 6 should-fix, 5 nits; all taken. Supersedes §8.3–§8.5 where it says so.

- R3.6 (blocker B1) **Fills apply to the post-rebuild check only.** `checkInventory` runs before the rebuild (live vs.
  backup, must stay byte-exact) and inside `verifyRebuild` (rebuilt vs. backup). Fills travel on `plan.rebuild` entries
  (`{ name, sql, columns, indexes, fills }`), and only `verifyRebuild → checkInventory(…, plan.rebuild)` passes them to
  `checkSelectedRows`; the pre-rebuild call passes none.
- R3.7 (S1) **The default is a value, computed once and bound.** The preflight evaluates the shipped default on the
  reference connection (`SELECT <dflt_value>`), and admits a fill only when that is a constant literal (`dflt_value`
  is a numeric, string or NULL literal, not an expression such as `CURRENT_TIMESTAMP`) whose `typeof` equals the type
  the shipped column stores it as (`SELECT typeof(CAST(? AS <declared type>))` agrees). Otherwise it refuses
  `fill_<table>_<column>`. The INSERT and the verification bind the value as a parameter (`coalesce(col, ?)`), and
  `fills` records `{ column, rows, value }` with the value, not the text.
- R3.8 (S2) **One predicate over the whole layout.** `convergibleLayout(live, shipped)` takes two `tableLayout` results
  (`pragma_table_list` row and `pragma_table_xinfo` rows) and lives in `feedback-schema.mjs` with `tableLayout` moved
  there; the repair's two gates (the target loop and the per-table `layout_<table>` check) and the diagnosis all call it.
- R3.9 (S3) The diagnosis message for an admitted layout says "the ccmem daemon can rebuild it at its next start;
  `ccmem admin repair-legacy-schema --table <t> --dry-run` shows whether it will" (other gates, NULL refusals and the
  audit row decide the rest). I7 is restated: the message names the daemon exactly when the column gate admits the table.
  `LEGACY_MESSAGES` for `known_legacy` (N4) gets the same wording.
- R3.10 (S4) Types compare exactly (`pragma_table_xinfo.type`, upper-cased by SQLite); §8.2's "(affinity)" is wrong: `INT
  PRIMARY KEY` is not a rowid alias, so an affinity rule would change rowid semantics.
- R3.11 (S5) T8 is replaced: a fixture whose NULL sits in a column the shipped schema leaves nullable (e.g.
  `tasks.started_at`) and a test-only rebuild hook that also coalesces that column; verification must reject it and
  roll back. The mutation is verification that coalesces every column with a default, or both sides
  (`coalesce(a.c, ?) IS coalesce(b.c, ?)`); with it the test goes green.
- R3.12 (S6) Existing tests that change: `admin-repair-legacy-schema.test.mjs` "nullable attempts" (today
  `shape_tasks`) now plans a rebuild; `judgment-write-schema-drift-635.test.mjs` keeps `mismatch` with the new message.
- R3.13 (N1) `PLAN_REVISION` becomes `v2`; every contract carries `fills` (empty when none).
- R3.14 (N2, N3) Noted: some writers insert `tasks` rows without `duration_ms` (`scripts/daemon/loop.mjs`,
  `daily-maintenance.mjs`, `vec-backfill.mjs`), so on the tester's table the NULL count grows between a preview and an
  apply; a moved plan id costs one `stale_plan` start without a backup. After the fill those rows read `0`, so
  duration aggregates over old rows drop; I6 accepts this (ruling 2026-12-19).

## 9. Revision 4 (2026-12-19 night, Orca session `720b1b8c`, ccmem base `e26c376`; supersedes I2, R3.5's "the index gate … unchanged", and the four index rows of the refusal table in `admin-repair-legacy-schema.test.mjs`)

Human ruling 2026-12-19 night (agent recommendation accepted): a rebuild converges the table's indexes to the shipped
ones; the two tables are previewed and repaired independently.

### 9.1 Failing observation (tester, 55th round, #752)

The tester's store after rev3: `legacy-schema-repair.json` `planId: refused:indexes_memory_feedback:memory_feedback,tasks`,
audit `{status:"refused", reason:"indexes_memory_feedback"}`. `memory_feedback` carries `idx_feedback_session`,
`idx_feedback_outcome` and `idx_feedback_unlocked`; `tasks` carries `idx_tasks_dispatch` next to the shipped
`uniq_tasks_summarize_session_queued`. All four come from the v0.1/v0.2 design documents (`docs/ccmem-v0.1-spec.md:278`,
`docs/ccmem-v0.2-spec.md:251-253`); no migration ever created them. The index gate (`isDeepStrictEqual` of the live and
shipped index lists) refuses both tables, and because the daemon previews both together, `memory_feedback`'s refusal also
stops `tasks`. `admin diagnose --migrations` does not mention indexes and still says the daemon can rebuild the tables.

### 9.2 Why the gate goes rather than a list growing

An index holds no data. `rebuildTables` already drops the old table (its indexes go with it) and creates exactly the shipped
indexes, so after any rebuild the table's indexes **are** the shipped ones whatever the live store had. What the exact
gate adds is only "a person has seen these indexes", which is the same mistake rev1 and rev3 removed for CHECK text and
column flags. An allowlist of the four names would have to grow with every historical index; preserving extra indexes
would fix drift in place forever (every later diagnosis and repair would have to tolerate it).

Measured (development store copy, Orca session `720b1b8c` scratchpad; 18,047 `tasks` rows; 3 runs × 200 queries):
without `idx_tasks_dispatch` the daemon's due-task query (`loop.mjs` `WHERE status='queued' AND scheduled_for <= ?
ORDER BY scheduled_for`) scans and sorts, ~1.2 ms per query; with it a covering-index search, ~0.05 ms; the index is
~430 KB. The query runs once per daemon wake (30 s or 300 s idle), so the saving is negligible today. Adding the index
through a migration would make every populated store refuse to start the daemon until a person runs `ccmem admin
migrate` (`openDb` throws `MigrationRequiredError`; `release use` only reports `migrationPending`). Not worth it alone:
the index joins the next migration that is needed for another reason. The three `idx_feedback_*` indexes serve no shipped
query (no reader filters `memory_feedback` by `session_id`, `outcome` or `outcome_locked`), so dropping them costs nothing.

### 9.3 Design

- R4.1 **The index rule, one place.** `feedback-schema.mjs` gains `tableIndexes(db, name)` (moved from the repair) and
  `indexDifference(live, shipped)` → `{ missing: [name], extra: [name], changed: [name] }` (names only; equality on
  `unique`, `origin`, `partial` and the normalized `sql`), and `indexBlocker(db, reference, name)` → `null` or
  `{ reason, message }`. A rebuild is refused before any backup only when:
  - `unique_index_<table>`: a shipped **unique** index (explicit or from a table constraint) is missing on the live table
    or differs from the live one of the same name. Its rows may not satisfy it; the `INSERT … SELECT` + `CREATE UNIQUE
    INDEX` would fail after the backup. (A store at the shipped version ran the migration that creates it, so this is a
    damaged store, not drift.)
  - `index_name_<table>`: a shipped index name is taken by an object that does not belong to the table (`CREATE INDEX`
    would fail after the backup).
  Every other difference converges: extra indexes (unique or not) are dropped with the old table, missing non-unique
  shipped indexes are created, a changed non-unique shipped index is replaced.
- R4.2 **The plan says what changes.** A rebuilt table's `changes` add, from `indexDifference`: `Drop index <n> (not in the
  shipped schema).`, `Create index <n>.`, `Replace index <n> with the shipped definition.` The live index list stays in the
  plan contract (`definitions[].indexes`), so the plan id changes when the indexes do.
- R4.3 **Diagnosis uses the same rule.** With `differences`, every verdict (including `match` and `known_legacy`) carries
  `indexes: { missing, extra, changed }` (names only, no SQL). The "the daemon can rebuild it at its next start" wording
  (R3.9) appears exactly when `convergibleLayout` admits the table **and** `indexBlocker` is null; a blocked table's message
  names the blocker (`a shipped unique index … is missing or changed; back up and ask a maintainer`). A `match` table with
  index-only drift is not rebuilt (no constraint differs; the difference is performance only) and the diagnosis reports
  it; the next rebuild for another reason or the next migration converges it.
- R4.4 **Tables are independent.** `buildLegacySchemaRepairPlan` refuses an **unselected** target only when it is missing
  (`shape_<table>`, unchanged); its other shape problems belong to its own repair. `autoRepairLegacySchema` previews each
  non-matching table alone, applies the set whose solo previews passed (one preview of that set for the plan id, one
  backup, one transaction, as today), and records the others in the same audit row as `refused: [{ table, reason }]`.
  With nothing admitted it behaves as today (one audit row per distinct refusal key, `refused:<table>:<reason>|…`).
- R4.5 **Unchanged.** Layout predicate and fills (rev3), ledger gate, sequence checks, owner-admitted lock, marker,
  `rehearse: false` in the daemon, backup pruning, verification (it re-plans the rebuilt store, whose indexes now equal the
  shipped ones, and compares every preserved object outside the rebuilt tables).

### 9.4 Invariants (I2 replaced)

- I2'. A rebuild happens only when the column layout is convergible and `indexBlocker` is null; afterwards the table's
  indexes equal the shipped ones.
- I8. One table's refusal never prevents the other table's repair at daemon start.
- I9. The diagnosis says the daemon can rebuild a table exactly when the repair's two table gates admit it (same functions).

### 9.5 Tests (each names the mutation it catches)

- T12 the tester's store (design-doc `memory_feedback` + its three `idx_feedback_*`, legacy-flag `tasks` with NULLs +
  `idx_tasks_dispatch`): the daemon start applies both; afterwards each table's index list equals the shipped one, the
  fills are recorded, a `summarize_pending` judgment inserts. Mutation: restore the deep-equal index gate (refuses
  `indexes_memory_feedback`).
- T13 refusal rows: a missing shipped unique index and a changed unique predicate refuse `unique_index_tasks`; the shipped
  unique name created on `memories` refuses `unique_index_tasks` (it is missing on `tasks`); a free shipped name taken by
  another table's index is covered by a test-only reference with a non-unique shipped index → `index_name_tasks`. No
  backup is written in any. Mutation: drop the unique check (the apply fails after a backup / a duplicate row survives).
- T14 an extra non-unique index and an extra unique index on a legacy `tasks` plan a rebuild whose `changes` say `Drop
  index …`; afterwards the index is gone. Mutation: preserve extra indexes in `rebuildTables`.
- T15 diagnosis on the T12 store: both verdicts list the extra index names, no `sql`, and carry the daemon wording; on the
  T13 store the `tasks` verdict names the unique blocker and does not. Mutation: the diagnosis keeps its own condition
  (`convergibleLayout` only).
- T16 independence: `memory_feedback` with an extra column (refused `layout_memory_feedback`) and a legacy `tasks`: the
  daemon start repairs `tasks`, leaves `memory_feedback` byte-identical, and the audit row has `status: applied`,
  `tables: ["tasks"]`, `refused: [{table: "memory_feedback", reason: "layout_memory_feedback"}]`; the next start writes one
  `refused` row and the one after writes none. Mutation: preview both tables together (nothing applies).

### 9.6 Cost

One extra read-only preview per non-matching table at a daemon start that has something to repair (stores that match pay
nothing, I1). Index creation after a rebuild is the existing cost.

### 9.7 Revision 4 review (independent reviewer, same session): 0 blockers, 4 should-fix, 6 nits; all taken. Supersedes §9.2–§9.5 where it says so.

- R4.6 (S1) **Verification checks the index rule.** The exact gate was the only check that a rebuilt table's indexes equal
  the shipped ones; the re-plan now sees `match`. `verifyRebuild` asserts `indexDifference(live, shipped)` is empty for
  every rebuilt table, so a `rebuildTables` that keeps an extra index or skips a shipped one rolls back (test T17).
- R4.7 (N1) `rebuildTables` creates only shipped indexes that have SQL (an index from a table constraint is created by the
  table definition itself).
- R4.8 (S2) **Why unique is refused before the backup while a stricter CHECK may fail after it (R2.4).** A store at the
  shipped version ran the migration that creates the shipped unique index; its absence or change means a damaged store,
  which the diagnosis can name and a person should look at, not drift the daemon should silently re-impose. A CHECK
  difference is ordinary history (rev1–rev3). Named, not guarded: a fill on a column a shipped unique index covers could
  make `CREATE UNIQUE INDEX` fail after the backup; the two tables' fillable columns (`attempts`, `duration_ms`, and any
  NOT NULL column with a literal default) are not covered by `uniq_tasks_summarize_session_queued` (`type`, `status`,
  `payload`, all NOT NULL without a fillable NULL in the tester's store); the marker bounds it to one backup.
- R4.9 (N2) The `index_name_<table>` lookup is `COLLATE NOCASE` (SQLite object names collide case-insensitively). It is
  unreachable with today's reference (the only shipped index is unique and is reported as `unique_index_tasks` first) and
  is tested in preview only, with an injected reference (applyLegacySchemaRepair builds its own). A name held by an index
  of the other target table being rebuilt in the same plan still refuses (harmless; the next start repairs one table).
- R4.10 (S3) **Existing rows that change** (R4.4 narrows R2.4/R2.7's "selected or not" to "missing"): in
  `admin-repair-legacy-schema.test.mjs` the refusal rows "no-agent feedback" and "NBSP in a feedback column name" (preview
  of `tasks` only) stop refusing `shape_memory_feedback` and are re-pointed at a `memory_feedback` selection
  (`layout_memory_feedback`); the apply case "unknown unselected shape" becomes a successful `tasks` repair; the four index
  rows become: missing unique / changed unique predicate / unique name on another table → `unique_index_tasks`, extra
  index → plans a rebuild (T14). `DEFINITION_CHANGE` loses "same columns and indexes". §1 and §2.1's index-gate
  sentences are superseded by R4.1.
- R4.11 (S4) **I8 is narrowed:** one table's **preflight** refusal never prevents the other table's repair. A failure after
  the backup of a two-table apply keeps the marker on that plan id (R2.2); both wait until the store changes or a person
  removes the marker, as today.
- R4.12 (N3) After a partial apply (some tables refused), the marker is set to the remaining refusal key instead of being
  removed, so the refusal recorded in the `applied` row's `refused[]` is not audited again on the next start.
- R4.13 (N4) R4.3's "the next rebuild for another reason or the next migration converges it" → "the next rebuild for
  another reason converges it" (migrations do not rebuild these tables).
- R4.14 (S3/§5 correction of §9.2) **`idx_feedback_session` is read.** `feedback.mjs` `getLastUnknownFeedback` and
  `isAlreadyBoostedInSession` (Stop hook, the latter once per referenced memory) and `summarize-pending.mjs`
  `extractionRow` filter `memory_feedback` by `session_id`. Measured on the development store copy (17,763 rows; 3 runs
  × 200 queries; same session as §9.2): full scan + sort ~1.1 ms per lookup, ~0.05 ms with
  `(session_id, recorded_at)`. `memory_feedback` has no delete path, so it grows. Shipped stores never had the index, so
  dropping it on the tester's store makes it behave like every shipped store (no regression against shipped behaviour);
  the shipped schema's missing `memory_feedback(session_id, recorded_at)` and `tasks(status, scheduled_for)` indexes are a
  separate finding (reported to the tester as a new issue) for the next migration that is needed anyway. The two other
  `idx_feedback_*` indexes (`outcome`, `outcome_locked`) serve no shipped query.
- R4.15 (N5) T13's mutation signal is "a backup was written / the apply fails after the backup", not a surviving
  duplicate. Added tests: T17 (R4.6 mutant), T18 an ANALYZEd store with `sqlite_stat1` rows for the extra indexes
  through a daemon apply, T19 a case-variant shipped index name held by another table (preview, injected reference).

## 10. Revision 5 (2026-12-26, tester #810, cause of #761): every shipped table

Approved by the person on 2026-12-26 (automatic repair for every ordinary table, `memories` included; criteria may be
rewritten). Two hand-written lists named the two tables a rebuild covers, so the tester's `recent_injections` (the v0.2
design document's CHECK) refused every `window_start` row and `memories` kept the v0.1 `parent_ids` CHECK, unrepaired and
undiagnosed. The shipped migrations never had either CHECK.

- R5.1 **The shipped schema is the list.** `repairableTables(reference)` is every ordinary rowid table of the migrated
  reference except the four metadata tables a rebuild itself trusts (`METADATA_TABLES`, still required exact). FTS5 tables
  are virtual or shadow. The diagnosis, the plan, the command's `--table` and the daemon all read it. An unknown
  `--table` exits 64 from the command instead of the argument parser. The admission rules (R3.1, R4.1, R4.8) are unchanged:
  same columns in the same order and types; anything else is reported, never rebuilt.
- R5.2 **Rows are matched and copied by rowid**, which is the primary key where it is an integer and preserves order and
  identity where the key is text or composite. Only an AUTOINCREMENT table must have a `sqlite_sequence` entry; an entry
  for any other shipped table refuses `sequence_<table>`.
- R5.3 **Triggers of a rebuilt table are put back after the copy**, from the snapshot, and verification counts them as
  preserved. Dropping a table fires no trigger, so `memories_fts` is not touched. A fill can never reach `content`: it is
  NOT NULL without a default, which refuses before the backup (R3.7).
- R5.4 Plan revision `v3`. `diagnose --migrations` prints one line, not one per table, when a migration is pending.
- R5.5 **Delivery does not depend on its record.** A refused `window_start` row used to throw away the stable rules. Both
  hooks now send and put `delivery_error` in their metrics line; `admin diagnose` counts `error` and `delivery_error` of
  the last 24 h per hook and message (`hook_errors_24h`). Registering the session is such a record too. A delivering
  hook waits at most 300 ms for another writer: the host drops a session start after 2 s, and its memories with it.
- R5.6 (independent review, same day) **More tables, so more ways for one to hold up the rest.** (a) A row the shipped CHECK
  does not admit refuses its own table as `rows_<table>` before the backup, by evaluating the CHECK on the rows. (b) A missing
  table no longer refuses the others; R4.4 kept that for two core tables. (c) The attempt marker is keyed by the plan
  revision and the definitions (`attempt` in the preview report), not by the plan ID: with tables that hooks write, a failed
  repair got a new plan ID at each start, and so a new backup that pushed an older one out. (d) `stale_plan`, a hook's row
  between preview and apply, is previewed again once; it does not count as an attempt. (e) The diagnosis asks the same
  `rebuildBlocker` as the repair, `sqlite_sequence` included, so it promises only a rebuild that will happen.

Rollback: the repair writes `global.db.bak.<epoch>` first; with every ccmem process stopped, the report's `recovery` steps
restore it.

Measured (2026-12-26, a fresh backup copy of the development store, 374 MB, 27,148 memories, one run each): the start-time
check of a matching store 20 ms; `recent_injections` alone 2.9 s under the write lock; with `memories` 4.6 s. The backup and
two integrity checks take most of it. It happens once per store; hooks meanwhile read, and send what they cannot record
(R5.5).
