# The daemon applies pending migrations when it moves onto new code

Status: rev3, 2026-12-20, Orca session of 2026-12-20 (base: ccmem `main` at the session's start). rev1 and rev2 were
reviewed by one independent reviewer (records at the end); rev3 resolves both reviews. rev3 drops rev2's git
"published migrations" check (§7 E) and keeps the rest. Tester issue #753 (missing
query indexes) and the human step behind it. Supersedes, for the daemon only, the rule "only `ccmem admin migrate`
upgrades an existing store" (plan `2026-11-24-explicit-schema-migration.md`). Hooks and ordinary CLI opens keep it.

## 1. Problem

What happens today when new code ships a migration (verified on the current code):

- The running daemon notices its code changed (`checkCodeStaleness`, every 20 s) but `codeRestartDecision` refuses to
  restart onto code that needs a migration (`reason: 'migration-pending'`, `scripts/daemon/self-restart.mjs`). The old
  daemon keeps running the old code indefinitely.
- Every hook already runs the new code. While the migration is pending they open the store read-only (additive
  pending set) or turn memory off (non-additive set), per spec 2026-12-03-read-on-pending-migration: nothing a person
  says is saved.
- Only a person ends this: `ccmem admin daemon stop && ccmem admin migrate`. A daemon started by hand on the new code
  refuses (`MigrationRequiredError`, exit 1).
- That human step adds no safety. The person does not review the migration; the command takes the backup and runs the
  transaction the daemon would. Rolling code back afterwards meets "store newer than code" the same way whoever ran it.
- Its cost recurs in design: the warm-hook spec (2026-12-09 §2) rejected a trigger-based design because "a pending
  migration freezes every hook read-only until a person runs `admin migrate`"; #752 rev4 (2026-12-19) declined to ship
  two query indexes for the same reason (tester #753).
- Orca does the opposite: its panel migrates its own store on start, and `orca release use` snapshots the store first.

Why the 2026-11-24 rule exists, and why it does not bind the daemon: hooks ran the backup (`VACUUM INTO`, 12.04 s on a
1.73 GB store) inline under 2–5 s harness limits, were killed mid-backup and left 131 GB of `.partial` files. The
daemon has no harness deadline and is the store's single long-lived writer.

## 2. Invariants

- I1. A store is upgraded only by a process with no external deadline (the daemon at start, or `admin migrate`).
  Hooks and ordinary CLI opens never upgrade (unchanged). The daemon runs whatever code it loads, as it already does
  for every other change (a checkout's code is loaded after `CODE_SETTLE_MS`, 120 s, without change; a release tree
  at once); a migration is no exception (§7 E).
- I2. Every upgrade of a populated store takes the pre-upgrade backup inside the reserved writer, exactly as
  `admin migrate` does (one path: `openDb({ migrate: true })`). No migration is exempt from the backup (§7 B).
- I3. A daemon migrates before it claims the lock, starts the heartbeat, the hook service or any task. A migration
  that fails inside its transaction (backup or SQL) rolls back, is recorded outside the store, and is not retried
  for the same (from, to, code) triple: no repeated store-sized backups. A refusal before the transaction (another
  daemon alive, the store busy) is transient and is retried as any start failure.
- I4. A live daemon on the same store is never bypassed. "Live" is defined once (§3.6).
- I5. Each applied migration step is recorded inside its own transaction, by whoever ran it.
- I6. The remedy text a person sees on a pending store is defined once.

## 3. Design

### 3.1 The old daemon moves onto the new code

`codeRestartDecision` loses both `migration-pending` branches: a settled code change (or a `current` switch) restarts
the daemon whether or not the new code needs a migration. `schemaVersion` / `latestMigration` leave its inputs.

### 3.2 The new daemon migrates at start

`scripts/daemon/main.mjs`, after the config check and before `acquireDaemonLock`:

1. `startupCode = startupCodeStamp()` is computed once, here (it is the value `writeDaemonStartupState` later
   records), and the code identity for the marker is `startupCode` as JSON (root, mtime, size, files).
2. A minimal SIGTERM handler is installed (it sets a flag), so a stop that arrives during the migration does not kill
   it: `node:sqlite` runs the migration synchronously, the flag is read when it returns, and the daemon then exits 0
   before taking the lock. launchd's own SIGKILL after its exit timeout still rolls the transaction back.
3. Read the plan read-only (`pendingMigrations()`, a new export of `db.mjs`; no write, no journal-mode change).
   Nothing pending: `openDb()` as today.
4. Pending: if the marker (§3.3) records `failed` for this (from, to, code), exit 1 with one line naming the recorded
   error and the remedy, writing nothing. Otherwise write the marker `running`, `openDb({ migrate: true, by: 'daemon',
   self: process.pid, migrationReport })`. On success remove the marker and print
   `ccmem: schema migrated <from> → <to> (backup <path>)`. On a failure inside the migration transaction (§3.4 tags
   it) rewrite the marker `failed` with the error; on any other failure remove the marker; exit 1 either way.

The `MigrationRequiredError` catch in `main.mjs` goes away.

### 3.3 The marker `<dataRoot>/daemon-migration.json`

`{state: 'running' | 'failed', pid, hostname, from, to, code, started_at, error?}`, written `0600` atomically
(temp + rename), like `legacy-schema-repair.json`. Readers:

- the daemon start (§3.2): a `failed` record for the same (from, to, code) is not retried;
- `admin daemon status`: a live `running` record reads "migrating <from> → <to> since <t>"; a `failed` record is shown
  with its error and the remedy;
- `release use --restart` (§3.5) and `admin migrate` (§3.7) wait for / refuse on a live `running` record.

A `running` record is live only when its hostname is this host, its pid exists, and `started_at` is under one hour
old; otherwise every reader treats it as absent (a crash, or a reused pid). A `failed` record is cleared by new code
(the code identity differs), by `ccmem admin daemon restart` / `install` (an explicit start, as for the crash guard's
history), or by a successful `admin migrate`. `admin migrate` never writes the marker: a failed `admin migrate` is
reported to the person who ran it. Registered external writer (AGENTS.md table): path, written by the daemon start,
residue on a crash = a `running` record that reads as absent.

### 3.4 One record per migration step (I5)

`runMigration` writes `audit_log` `schema_migrated` `{from, to, backup, by: 'daemon' | 'cli'}` inside the same
transaction as the SQL, so a migration never lands without its record; `openDb` takes `by` from its caller. An error
thrown after `assertDaemonStopped` passed and inside the transaction (the backup, the SQL, the audit insert) is tagged
`migrationFailed: true`; that tag is the only thing §3.2 writes `failed` for.
`migrationReport` gains `backup` (`runMigration` currently discards the path `createMigrationBackup` returns).
`schema_migrations.applied_by` stays as each migration file hard-codes it.

### 3.5 Release switch (`ccmem admin release use --restart`)

The `release-migration-pending` refusal is removed. `reloadAndVerify` keeps waiting while the marker says `running`
with a live pid (the 30 s budget covers starting, not a backup of a large store; 12 s were measured on 1.73 GB), up to
10 minutes, then reports as today. The opposite gap (target behind the store) is still refused.

### 3.6 "Daemon alive" for the migration path (I4)

`assertDaemonStopped` trusts pid liveness on the same host and ignores the heartbeat, so a stale lock row whose pid
was reused makes every start throw (a crash loop). It gains the heartbeat: the holder is alive only when its
heartbeat is younger than `LOCK_STALE_MS` (60 s, exported from `lock.mjs`'s value, moved to `db.mjs` so both import
one constant) and, on the same host, its pid exists (EPERM counts as exists). The daemon start passes `self:
process.pid`, which `assertDaemonStopped` alone treats as stopped (a row left by a killed predecessor whose pid this
process reuses). `isLockRowAlive` (lock takeover, owned writes, stats) is unchanged: it answers "may this row be taken
over", for which the heartbeat alone is right, and the daemon's own row is alive to it.

### 3.7 Remedy text (I6)

`db.mjs` exports `MIGRATION_REMEDY`:
`` the ccmem daemon applies it when it moves onto the new code (`ccmem admin daemon restart` does it now; without a daemon, `ccmem admin migrate`) ``.
`MigrationRequiredError`, the CLI read-only banner, `admin daemon status`, `hook-safety.mjs` and the release text use it.
`admin migrate` keeps its behaviour, and refuses with a named reason when the marker says another process is migrating.

### 3.8 Migration 026: the two query indexes (#753)

```sql
CREATE INDEX IF NOT EXISTS idx_tasks_dispatch ON tasks(status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_feedback_session ON memory_feedback(session_id, recorded_at);
```

plus the `schema_meta` / `schema_migrations` rows, and a rollback comment naming both `DROP INDEX`, the version and
the `schema_migrations` row (iron rule 3).

- `idx_tasks_dispatch` serves the dispatch query (`daemon/loop.mjs`, every tick) and `backend-state.mjs`'s queued
  reads; `idx_feedback_session` serves the three per-session reads (`feedback.mjs` ×2, `summarize-pending.mjs`).
  Reads that filter `memory_feedback` by `recorded_at` alone (`recent-injections.mjs`, `recall-report.mjs`) are not
  served by either and are not changed here.
- Measured on the development store (2026-12-20, read-only `sqlite3`, 18,164 tasks, 17,849 feedback rows): both
  queries 1–2 ms as full scans. The gain is small; they ship because a migration no longer costs a human step and the
  design documents list them (#753 criterion 3).
- Interaction with the #752 legacy repair: the match/rebuild verdict compares table SQL only, never indexes. What
  changes: these two names stop being reported as `extra`, a rebuild keeps them, and `indexBlocker`'s name-collision
  check covers them. `IF NOT EXISTS` is stripped from the stored SQL, so an identical old index compares equal.
  Accepted: a same-name index with different columns on an old store is kept at schema 26; `diagnose --migrations`
  reports it as `changed`, and nothing repairs it on a table whose verdict is `match`.
- `idx_feedback_outcome` / `idx_feedback_unlocked` from the v0.2 documents are not shipped (no query filters by
  `outcome` or `outcome_locked` alone); `docs/ccmem-design.md` is corrected to say so.
- The file is additive: hooks read through it while it is pending.

## 4. Failure states

| State | Behaviour |
| --- | --- |
| Backup or migration SQL fails | rolls back; marker `failed`; exit 1; launchd restarts it every 60 s and each start exits at once without a backup (bounded by the crash guard); the old daemon is already gone, so memory capture stays off and `daemon status` shows the failure and the remedy; environmental causes (disk full) also wait for new code or an explicit restart |
| Migration file edited in the live checkout | applied once it has not changed for 120 s, with a backup first (§7 E) |
| `daemon stop` / `restart` during a migration | the migration finishes, then the daemon exits before taking the lock; a SIGKILL rolls it back and the next start backs up again |
| Another daemon is alive on the store, or the store is busy | transient: exit 1, no marker, store unchanged, retried by launchd |
| Killed mid-migration | SQLite rolls back; marker `running` with a dead pid reads as absent; the next start retries (same backup reused within the dedupe window, else a new one) |
| Stale lock row with a reused pid | §3.6: a stale heartbeat is not alive |
| `admin migrate` while the daemon migrates | refused by name (marker `running`, live pid) instead of SQLITE_BUSY |
| Store newer than code | unchanged; spec 2026-12-03 §8 non-goal |

## 5. Rollout of this change itself

The daemon running today is old code: its `migration-pending` guard keeps it off any release that contains 026, this
change included. So this release needs one `ccmem admin daemon restart` on each machine (development machine: done at
deployment, C8; tester: the handoff says so). Every later migration needs none.

## 6. Verification (criteria)

- C1 Daemon migrates: schema-25 fixture with data, `daemon/main.mjs` against it reaches 26,
  keeps every seeded row, publishes one backup at 25, writes one `schema_migrated` row `{from 25, to 26, by daemon}`,
  removes the marker. Red on the current code.
- C2 Restart decision: `codeRestartDecision` restarts on a settled change and on a root change even when the new code
  needs a migration.
- C3 Failure is not retried: a migration that fails inside its transaction writes the `failed` marker; a second start
  exits 1 without a new backup file; a different code identity retries; a refusal by a live daemon writes no marker.
- C4 Marker liveness: a `running` record with a dead pid, another hostname or an hour-old `started_at` reads as absent.
- C5 Live daemon and stale row: a fresh row of a live pid refuses; a row with a stale heartbeat, or with the starting
  daemon's own pid, does not; the in-process lock re-entry and owned-write tests stay green.
- C6 Remedy text: `MIGRATION_REMEDY` appears in the hook, CLI banner, status and error texts; the literal
  `daemon stop && ccmem admin migrate` appears in no source file but `db.mjs`'s history comments.
- C7 Release: `release use --restart` one migration ahead is not refused; behind is still refused.
- C8 Indexes: after 026 `EXPLAIN QUERY PLAN` uses `idx_tasks_dispatch` and `idx_feedback_session`; the reference has
  both; the legacy-repair suites pass with their criteria updated (§8).
- C9 Deployment (development machine): one `ccmem admin daemon restart`; read back schema 26, the audit row, the
  backup, and both indexes in `EXPLAIN QUERY PLAN` on the real store.

## 7. Alternatives rejected

- A. Auto-apply only additive migrations: three of the last nine (021, 024, 025) are not additive
  (`isAdditiveMigration`); a third of upgrades would still wait for a person.
- B. Skip the backup for additive migrations (saves about 1.3 s and one store-sized file each; `VACUUM INTO` of the
  320 MB development store measured 1.30 s): two rules instead of one, against iron rule 1; daily maintenance prunes
  to `migration_backup.max_keep`.
- C. A config switch `daemon.auto_migrate`: its off state recreates the human step being removed.
- D. Migrate from any writer (Stop hook, CLI `save`): hooks have deadlines (the 2026-11-24 incident).
- E. Apply only "published" migrations. rev1 review proposed release trees only: the development machine and the
  tester run from git checkouts (no `current` link), so their upgrades would still need a person. rev2 added "a
  checkout whose `scripts/migrations` has no uncommitted change" (`git status`); the rev2 review showed its cost:
  `git status` takes `index.lock` under a person's commit unless run with `--no-optional-locks`, launchd's PATH
  resolves the Xcode shim (an install dialog without the Command Line Tools), `safe.directory` failures would silently
  stop every migration, a committed WIP migration on a feature branch passes anyway, and the criteria would need an
  injection seam. The case it guards is a person editing a migration in the very checkout the live daemon runs from,
  which iron rule 2 already forbids (develop in a worktree), the daemon already loads unfinished code there after
  120 s for every other file, and the backup still precedes the migration. Not worth its weight.

## 8. Criteria rewritten (2026-12-20 human authorisation: 批准改写所有必要的判据)

- `explicit-migration.test.mjs` "ordinary CLI and daemon startup leave upgrades for the explicit command": the daemon
  leaves the refused list (C1 asserts the new behaviour).
- `code-restart-decision.test.mjs` cases asserting `migration-pending` → C2.
- Lock-row fixtures in `explicit-migration.test.mjs` that stand in for a live daemon with a fresh heartbeat keep
  refusing; any that relied on a stale heartbeat with a live pid are updated to a fresh one.
- Texts asserting `daemon stop && ccmem admin migrate` → `MIGRATION_REMEDY`.
- `auto-schema-repair.test.mjs` `extra` index lists, the T19 case that creates `idx_tasks_dispatch` on the reference,
  and the "Create index" change text → updated for 026.

## Review record (rev1, 2026-12-20, one independent general-purpose reviewer given only the spec and repo paths)

Two blockers, five should-fix, five nits; all resolved in rev2.

- B1 (rev1 §1 was wrong: the old daemon never restarts onto migrating code; switching `openDb` alone changed nothing)
  → §1 rewritten, §3.1 removes the guard.
- B2 (a failing migration retried by launchd every 60 s publishes a new store-sized backup each time) → §3.3 marker,
  C3.
- S1 (this change's own rollout needs one restart) → §5.
- S2 (a checkout daemon would migrate a half-written migration file) → rev2: I1 "published", §3.1, C4 (dropped in rev3, see the rev2 record); the reviewer's
  "releases only" variant rejected as §7 E.
- S3 (#752 interaction misdescribed; red tests not listed) → §3.8, §8.
- S4 (release verify 30 s times out during a long backup) → §3.5.
- S5 (audit after the lock can be lost; backup path discarded) → §3.4.
- N1 (two "alive" rules) → §3.6. N2 (concurrent `admin migrate` gets SQLITE_BUSY) → §3.7. N3 (status during a
  migration) → §3.3. N4 (other `recorded_at` reads) → §3.8 states them. N5 (rollback text) → §3.8.

## Review record (rev2, same reviewer)

One blocker, four should-fix, two nits; resolved in rev3.

- B1 (rev2 §3.6's "own pid is not alive" in the shared predicate would refuse the daemon's own owned writes and lock
  re-entry) → §3.6: `isLockRowAlive` unchanged; the exemption is a `self` argument of `assertDaemonStopped` only.
- S1 (git check: index.lock, Xcode shim, safe.directory, committed WIP, spawn cost) → the check is dropped, §7 E.
- S2 (marker key not one identity; transient failures must not mark `failed`; reused pid keeps `running` alive)
  → §3.2 step 1 (one code identity), §3.4 tag, §3.3 liveness bound.
- S3 (SIGTERM during the migration; old daemon gone after a failure) → §3.2 step 2, §4 rows.
- S4 (criteria cannot run while the migration is uncommitted) → moot with the git check dropped.
- N1 (stamp computed when) → §3.2 step 1. N2 (`admin migrate` never writes the marker) → §3.3.

## Implementation review record (2026-12-20, one independent reviewer, commit of the first implementation)

One blocker, four should-fix, six nits. Fixed: B1 (the early SIGTERM handler could not run during the synchronous
migration and the signal was dropped; a `setImmediate` turn before removing it, with a criterion that signals into a
60 MB backup), S1 (`release use --restart` now waits a full budget from the marker's last sighting), S2 (`BEGIN
IMMEDIATE` is reserved outside the failure tag; everything after it through `COMMIT`, the live-daemon refusal excepted,
is tagged, so a failed `COMMIT` is not retried with a new backup every minute), S4 (the release output says the daemon
loaded the release after applying the migrations), N2 (a transient failure clears only this start's own marker), N5
(criterion for the `self` exemption), N6 (the backup's own read-only source has the busy timeout).
Accepted as stated: S3 -- on a store below version 15 (legacy `.cjs` handlers own their transactions) the
`schema_migrated` row is written after the handlers, not inside one transaction; such stores predate every current
install. N1 (the FTS reconcile after a migration passes no `self`; transient), N3 (`writeDaemonStartupState`
recomputes the same stamp), N4 (unused inputs kept in old decision tests). S1 has no dedicated criterion; the
existing "keeps waiting while the new daemon is migrating" criterion covers the branch.
