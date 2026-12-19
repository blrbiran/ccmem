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
