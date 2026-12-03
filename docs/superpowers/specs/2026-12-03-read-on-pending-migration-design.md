# Hooks keep injecting from the old schema while a read-compatible migration is pending (#593 design residual)

Status: design. Written 2026-12-03 by an implementing subagent of Orca session `c9926f89` (Claude Opus 5.5), on branch
`docs/spec-readonly-old-schema` (ccmem, from `89c78b1`). Human ruling, same session: "按建议走" -- adopt the fix in
principle, spec first. **No schema migration. No change to `admin migrate`, the daemon's refusal, or any write path.**

## 0. The problem, from the code (`89c78b1`)

- `openDb()` (`scripts/lib/db.mjs:799`) computes `migrationPlan` and, on a populated store with any migration file
  newer than `schema_meta.version`, throws `MigrationRequiredError` unless `migrate`, `forDaemonStop` or `readOnly`.
- Hooks are fresh `node` processes that run the repository's code on every prompt. So the moment code carrying a new
  migration file lands on the checkout the hooks run from, every SessionStart / UserPromptSubmit / Stop on the machine
  hits that throw: SessionStart injects nothing and (since `840674d`/`b62f4e6`) shows "memory is off for this session";
  UserPromptSubmit injects nothing, silently. That lasts until a human runs `ccmem admin daemon stop && ccmem admin
  migrate`.
- `b48b1e5` (#593, first half) gave a fixed list of CLI verbs (`isReadOnlyVerb`, `scripts/cli.mjs`) an escape:
  `openDb({ readOnly: true })` returns the older store as is and sets `db.pendingMigration`. That connection is still a
  read-write SQLite connection; the guarantee that nothing is written is "these verbs do not write".
- #581: a running daemon does not restart onto code that has a pending migration; it keeps running the **old** code on
  the old schema. A daemon that is started fresh refuses (`scripts/daemon/main.mjs:86-91`).
- Consequence recorded in the ccmem handoff §5.0 item 2: a migration may not be merged into `main` without a human nod,
  because merging it switches memory off for every session until the human migrates. That blocks GAP 2 (query
  expansion, which needs a migration).

## 1. Goal and non-goals

**Goal.** While migrations are pending, SessionStart and UserPromptSubmit keep injecting memories read from the old
schema **when that is provably the same answer the migrated store would give**, write nothing to the database, and tell
the person that memory is read-only until they migrate. Otherwise behave exactly as today (memory off + notice).

Non-goals (each is a decision, recorded so it is not reopened silently):

1. **Writes stay gated.** `save`, `forget`, Stop's task enqueue, the daemon, every CLI write verb: unchanged. A write
   under an older schema is exactly what the gate exists to prevent.
2. **The daemon does not auto-migrate.** Evaluated and rejected: (a) ccmem CLAUDE.md iron law 3 requires a backup, a
   dry run on a copy and a written rollback before a production migration runs -- an unattended process cannot do the
   last two; (b) migrations can take seconds and fail on real stores (024 took 9.8 s and needed a dangling-trigger
   workaround), and a launchd daemon that fails a migration on start would loop; (c) #581 already chose "report, do not
   restart" for exactly this case. The daemon's startup refusal is unchanged. The *old* daemon keeps running old code
   on the old schema, as today.
3. **The CLI read-only verbs are not changed** (`isReadOnlyVerb`, the banner, their read-write connection). They are
   diagnostic, print a banner, and another agent is editing `cli.mjs` and `diagnose` concurrently.
4. **A store newer than the code** (`schema_meta.version > latestMigrationVersion()`, e.g. an older commit checked out
   over a migrated store) is not handled here: `migrationPlan` sees nothing pending, so today every path, writes
   included, runs as normal. It is a separate hazard (old writers on a new schema) with no pending migration in it;
   registered in §8, not designed here.
5. No new diagnose/status readout. The SessionStart notice and the metrics field (§3.4) are the only new outputs.

## 2. When reading the old schema is safe -- decided by code

Two checks, both code; either failing means today's behaviour (memory off).

### 2.1 Every pending migration is additive (static, per file)

`isAdditiveMigration(fileName, sqlText)` in `db.mjs`, evaluated on the pending files only (`plan.pending`):

- `.cjs` ⇒ **not additive** (arbitrary code).
- `.sql`: a small quote-aware lexer (R-B1) walks the text once: inside `'...'` / `"..."` (with `''` / `""` escapes)
  nothing is special; outside, `--` to end of line and `/* ... */` are dropped and `;` ends a statement. An
  unterminated quote or comment ⇒ **not additive**. Trim, drop empties. **Every** statement must match one of these
  shapes (case-insensitive, whitespace-normalised), else **not additive**:
  - `CREATE TABLE [IF NOT EXISTS] <name> (...)` (not `VIRTUAL`, not `AS SELECT`)
  - `CREATE [UNIQUE] INDEX [IF NOT EXISTS] <name> ON <table> (...) [WHERE ...]`
  - `ALTER TABLE <t> ADD COLUMN <c> ...`
  - `UPDATE schema_meta SET ...`
  - `INSERT INTO schema_migrations ...`
- Anything else -- `UPDATE`/`DELETE`/`INSERT` on any other table, `DROP`, `RENAME`, `CREATE TRIGGER`, `CREATE VIEW`,
  `CREATE VIRTUAL TABLE` -- is **not additive**. The parser is an allowlist: anything it does not recognise fails
  closed. The verdict is cached per process (module-level, keyed by the pending file list), so the several opens one
  hook makes (§3.2, `readConfigKv`) read the pending files once.

Why this is the right line: if a migration only *adds* tables, columns and indexes and rewrites no existing value, then
any query that names none of the added objects returns the same rows on the old store as on the migrated one, up to
the order of rows that tie under the query's `ORDER BY` (an added index can change the plan, hence tie order; it cannot
change the row set). An added column does not change rows that do not name it. A data rewrite (021's `UPDATE tasks`,
024's copy-drop-rename) breaks that, so it must not be read through -- e.g. a future migration that quarantines rows by
`UPDATE` would otherwise let new code inject what it intends to have quarantined.

Applied to the shipped files (to be pinned by a test, §6 T1): 016-020, 022, 023 additive; 015 (`.cjs`), 021
(`UPDATE tasks`), 024 (`DROP`/`RENAME COLUMN`, triggers) not. Every store at `89c78b1` that is behind has 024 pending,
so **nothing changes in production when this lands** -- the first beneficiary is the next additive migration.

### 2.2 The hook's queries name only objects the store has (dynamic, SQLite's own prepare)

Code at version N may read what migration N adds (GAP 2's retrieval will read its alias column/table). On the old
store such a statement fails at prepare with `no such column` / `no such table`. That failure **is** the capability
check: no hand-maintained column list (it would drift from the queries). In frozen mode (§3.2) a **SQLite** error
(one carrying `errcode`; R-N4) thrown by the handler is re-thrown as `MigrationRequiredError` (original message kept on
stderr), so SessionStart shows today's "memory is off" notice and the prompt gets empty context, exactly as today. Any
other error (a `ConfigError`, a bug) propagates as today and is not blamed on the migration.

The hook path swallows some errors before they reach the handler's edge (R-S1). While frozen, these catches re-throw a
SQLite error instead of logging it: `prompt-submit.mjs`'s context-file block (it wraps `selectStableRows`,
`proposalNotice`, the delivered-ids query and `writeContextFile`; logging there would leave the previous prompt's
context file in place) and `session-start.mjs`'s `proposalNotice` catch. Left as they are, deliberately: the `shadowOr`
catch in `retrieval.mjs` (measurement only; the injected rows do not depend on it) and `readConfigKv`'s `null` on error
(`config_kv` exists since the first migrations; a missing table there cannot be caused by a pending additive file). A read path that wants to keep working on
the old schema must itself test for the new object (`tableExists`/`columnExists`) and fall back -- that is the GAP 2
author's choice, not a requirement of this spec.

One hole in the argument of §2.1: a query that reads `SELECT *` and then a property in JS gets `undefined` for a
column the old store lacks, instead of a prepare error. So: **no `SELECT *` / `<alias>.*` in the modules whose code
runs while frozen** (static test over an explicit list, §6 T6; R-S2: the full import closure of `hook.mjs` also pulls
in `daemon/lock.mjs` and `daemon/loop.mjs` via `tier15 -> admin/daemon.mjs`, which never run while frozen because the
mini-prelude is skipped). Today the only sites on that list are three in `scripts/daemon/backend-state.mjs` (lines 41,
51, 292; `openProposal` is on the hook path via `proposalNotice`); they get explicit column lists. That is a read-only
change to a daemon module; iron law 4 (restart to verify) applies to the daemon's own use of it.

## 3. Behaviour

### 3.1 `openDb({ readStale: true })`

New option, used only by the hook paths in §3.2. The plan is computed on a **read-only** connection (R-S3: closing a
read-write probe as the last connection checkpoints and deletes a WAL that has frames, which rewrites `global.db`; the
reviewer measured it):

0. `global.db` missing, or the read-only open fails ⇒ fall through to the normal `openDb()` (it creates / reports as
   today).
1. Nothing pending ⇒ close the read-only connection and do the normal `openDb()` (unchanged behaviour; one extra open).
2. Pending, and not every pending file is additive (§2.1) ⇒ throw `MigrationRequiredError` as today. Its message gains
   the first blocking file: `... (migration 024_pi_agent_attribution.sql rewrites existing data, so memory stays off
   until then)`.
3. Pending and all additive ⇒ keep the read-only connection, set `busy_timeout`, set
   `db.pendingMigration = { version, target }` and return it. No `journal_mode` write, no FTS reconciliation, nothing
   after the gate runs.

The **SQLite read-only connection** is the mechanical guarantee: a write site §3.2 forgot to skip throws `attempt to
write a readonly database` instead of writing to an old-schema store; under §2.2 that becomes "memory off", never a
write. No pending migration ⇒ `readStale` has no effect (the normal open, unchanged).

### 3.2 What each hook does when `db.pendingMigration` is set ("frozen")

| Path | Today (pending) | Frozen (this design) |
|---|---|---|
| `hook.mjs` `isBlacklistedSession` | throws ⇒ memory off | `openDb({ readStale: true })`, reads as normal |
| SessionStart reads: mode, config, `selectStableRows`, injection cache, `proposalNotice` | -- | as normal |
| SessionStart writes: `upsertSessionContext`, `writeRecentInjection` (×2), `runSessionStartMiniPrelude`, `recordWriteHistory` (via `writeContextFile`) | -- | skipped (`writeContextFile(..., db = null)`) |
| SessionStart output | empty + "memory is off" | same read instruction + context file as normal, plus the frozen notice (§3.3) |
| UserPromptSubmit reads: mode, config, `retrieveMemories`, `selectStableRows`, `proposalNotice`, delivered-ids lookup | -- | as normal |
| UserPromptSubmit writes: `upsertSessionContext`, `inferPrevTurnOutcome`, `inferPositiveFeedback`, `recordWriteHistory`, `writeRecentInjection`, `memory_feedback` insert | -- | skipped |
| `retrieveMemories` writes: query-cache `hit_count` UPDATE, `writeQueryEmbeddingCache`, `recordEmbedSuccess`/`recordEmbedFailure`, circuit half-open `lastProbe` write in `getProviderWithCircuit` | -- | skipped; an open circuit stays open (no probe while frozen) |
| `provider.mjs` `readConfigKv` (own connection; reads `embedding.enabled`, `active_provider`, circuit keys) | throws, swallowed ⇒ `null` | `openDb({ readStale: true })` -- **required**: with `null`, an `admin semantic off` in `config_kv` would be ignored and the config file's provider (possibly paid) called |
| Stop | memory off | **unchanged** (gated: no task, no `session_context`) |
| Context file under `<cwd>/.ccmem/`, `.gitignore` rule, metrics jsonl | -- | written as normal (not the database) |

The frozen flag is read from the connection (`db.pendingMigration !== undefined`), not passed around: every skipped
site already receives `db`. `writeContextFile`/`clearContextFile` already accept `db = null` and then record no history.

### 3.3 What the person and the agent see

- SessionStart, every agent (Claude Code / Codex `systemMessage`, omp/pi `ctx.ui.notify`, the `b62f4e6` channel):
  `ccmem: memory is read-only for this session -- schema 24, code expects 25: memories are still injected, but nothing
  from this session is saved. Run \`ccmem admin daemon stop && ccmem admin migrate\`.` (numbers from
  `pendingMigration`; the command text is the one `MigrationRequiredError` already prints).
- UserPromptSubmit: no message (it has no `systemMessage` today; one per prompt would be noise).
- The model sees the same injection as on a migrated store. It is not told about the freeze; if it runs `ccmem save`,
  the CLI refuses with the existing two-step message.
- Not frozen but pending (non-additive, or §2.2 tripped): today's "memory is off" notice, with the §3.1 reason.

### 3.4 Metrics

The hook's metrics line gains `schema_pending: "<version>-><target>"` when frozen (via `_metricFields`), so "how many
prompts were served read-only" is countable from the jsonl. No other new field.

## 4. Failure modes

| Case | What happens | Why acceptable |
|---|---|---|
| Pending set contains a non-additive file | memory off + notice naming the file | today's behaviour; fail closed |
| Code reads an object the pending migration adds | prepare error ⇒ `MigrationRequiredError` ⇒ memory off | today's behaviour; the read path can opt into a fallback |
| A write site not skipped | read-only connection throws ⇒ memory off; nothing written | caught by T3/T4 before merge |
| Half-applied migration | cannot exist for ≥ 015: pending SQL runs in one `BEGIN IMMEDIATE` (`db.mjs:741-751`), so `schema_meta.version` is what committed. Legacy (< 015) migrations commit per file, so a store can stop between two of them: that is simply a lower version, and its pending set contains 015 (`.cjs`) ⇒ memory off | version always matches the structure |
| `admin migrate` runs while a session is open | next hook opens normally; a hook mid-read in WAL mode reads its snapshot, in DELETE mode holds a SHARED lock for milliseconds against the migrator's 5 s `busy_timeout` | reads are short; any error ⇒ memory off for that one prompt |
| Read-only open fails (e.g. `-shm` not creatable) | §3.1 step 0: normal `openDb()`, which throws on pending ⇒ memory off | today's behaviour |
| Read-only open of a WAL store | creates a 0-byte `-wal` and a `-shm` if absent, and leaves them (R-S4, measured by the reviewer) | neither holds data; `global.db` bytes are unchanged |
| `inline_bounded: true` (default off) while frozen | SessionStart's delivered ids are not recorded, so UserPromptSubmit cannot drop stable rows already delivered: a row can appear in both sections | bounded by the existing caps; only while frozen |
| Sessions that end while frozen | Stop enqueues nothing: they are never summarised (same as today) | `admin cron run summarize_pending --session <id>` exists, but needs `session_context`, which is also not written; registered in §8 |
| Old daemon still running old code | keeps working on the old schema, as today | unchanged by this design |
| Store newer than code | unchanged (non-goal 4) | §8 |

## 5. Rollout

1. Merge (no migration). Production effect at `89c78b1`: none -- the store is at 24, nothing is pending.
2. The next migration's author adds its row to T1's table. If it is additive and the hook read path does not need what
   it adds (or degrades without it), merging it leaves injection on; capture pauses until the human migrates.
3. Whether handoff §5.0 item 2 ("a human nod before merging any migration") can be narrowed is the human's call (§9).
   Until the human rules, item 2 stands as written.

## 6. Tests (criteria that can go red; each names the mutation that must turn it red)

All fixtures under a temp `CCMEM_DATA_ROOT`; no real data root. Hook end-to-end tests that need an additive pending
migration copy `scripts/` (and `hooks/`) into a temp dir, add `025_test_additive.sql` (one `ALTER TABLE memories ADD
COLUMN zz_test TEXT;` plus the two bookkeeping statements), build the store with the real code, and run the hook from
the copy -- no environment variable can redirect production's migrations directory. At `89c78b1` the only reachable
pending set from the real tree contains 024 (non-additive), so **every test that needs a frozen store -- T2, T5 and
T7 included -- imports or runs the copied `scripts/`** (R-S6; the copy is self-contained: no bare-package imports on
the hook path).

"db bytes unchanged" below means exactly (R-S4): sha256 of `global.db` equal before and after; a `-wal` present before
has an equal sha256 after; a `-wal` absent before is absent or 0 bytes after. Each frozen end-to-end test runs on two
fixtures: a DELETE-mode store, and a WAL-mode store **with uncheckpointed frames** (a second connection writes a row
and stays open across the copy, or `wal_autocheckpoint=0`) -- the case where a read-write close would checkpoint (R-S3).

- **T1 classifier table.** `isAdditiveMigration` over every file in `scripts/migrations/` equals a pinned table (016-020,
  022, 023 true; 015, 021, 024 false; 001-014 as computed and read once by the implementer). A file missing from the
  table fails the test, so each new migration is classified consciously. Synthetic cases: a `--` comment containing
  `UPDATE memories` stays true; `UPDATE memories SET ...`, `DELETE FROM`, `DROP TABLE`, `CREATE TRIGGER`,
  `CREATE VIRTUAL TABLE`, `CREATE TABLE x AS SELECT` -- all false; **`INSERT INTO schema_migrations (d) VALUES
  ('x--y'); DELETE FROM memories;` on one line -- false** (R-B1: a naive comment strip eats the `DELETE`); a `;`
  inside a string literal in an otherwise additive file -- true; an unterminated quote -- false.
  Mutations: accept any `UPDATE` (021 row red); stop stripping comments (comment case red); accept unknown statements
  (`CREATE TRIGGER` case red); make the lexer quote-blind (the `'x--y'` case red).
- **T2 openDb gate.** Store at 24 with the copy's 025 pending: `openDb({ readStale: true })` sets `pendingMigration`,
  and an `INSERT INTO config_kv` on it throws (errcode 8, readonly). Store at 23 (024 pending): throws
  `MigrationRequiredError` naming `024_`. WAL-with-frames fixture, 025 pending: db bytes unchanged after open + close.
  Mutations: return the read-write connection (readonly assertion red);
  skip the additivity check (024 case red); compute the plan on a read-write connection and close it (WAL-with-frames
  bytes red).
- **T3 SessionStart frozen end-to-end.** Seeded memory appears in the context file; `systemMessage` matches
  `/read-only/` and `/admin daemon stop && ccmem admin migrate/`; db bytes unchanged; stderr has no `readonly`.
  Both fixtures. Mutations: remove the `upsertSessionContext` skip (context empty / stderr `readonly` red); remove the
  `recordWriteHistory` skip, i.e. pass `db` (stderr `readonly` red -- that write's error is caught internally, which is
  why stderr is asserted); drop the notice (systemMessage red).
- **T4 UserPromptSubmit frozen end-to-end.** A prompt matching the seeded memory gets it in the context file; db hash
  unchanged; stderr clean; metrics line has `schema_pending: "24->25"`. Mutations: remove the `memory_feedback` insert
  skip; remove the `inferPrevTurnOutcome` skip -- the fixture needs a prior `recent_injections` row for the session and
  a **negative** prompt (`isNegativeFeedback` true, `feedback.mjs:1197-1202`), or that write never happens (R-S5); drop
  the metrics field.
- **T5 embedding path while frozen** (in-process, importing the copy's `handlers/prompt-submit.mjs` and
  `lib/retrieval.mjs`, stub provider via the existing provider-cache seam): `config_kv` `embedding.enabled = 'false'`
  with config file `enabled: true` ⇒ no embed call; with embeddings on and a cached query vector,
  `retrieveMemories` on the read-only connection succeeds; an open circuit past its probe interval is not probed; an
  affirmative prompt with a query vector (the only way `inferPositiveFeedback` writes, R-S5) leaves db bytes unchanged
  and stderr clean. Mutations: `readConfigKv` back to `openDb()` (embed call happens, red); un-skip the `hit_count`
  UPDATE (throws, red); un-skip the half-open write (throws, red); un-skip `inferPositiveFeedback` (red).
- **T6 no `SELECT *` on the frozen path.** An explicit list in the test, each entry commented with why it runs while
  frozen: `scripts/hook.mjs`, `handlers/session-start.mjs`, `handlers/prompt-submit.mjs`, `lib/retrieval.mjs`,
  `lib/context-file.mjs`, `lib/injectable.mjs`, `lib/retrieval-only.mjs`, `lib/mode.mjs`, `lib/render.mjs`,
  `lib/embedding/provider.mjs`, `daemon/backend-state.mjs` (the implementer completes it by reading the frozen path;
  a module added to that path later must be added here -- accepted drift, the test's header says so). Assert none
  contains `SELECT *` or `\b\w+\.\*` inside a string. Mutation: restore one `SELECT *` in `backend-state.mjs` (red).
- **T7 §2.2 conversion.** In the scripts copy, 025 is additive but the copy's `injectable.mjs` gains a term naming
  `zz_test` (the column 025 adds), i.e. code that reads what its own pending migration adds -- the GAP 2 shape. Store
  at 24 (no `zz_test`). SessionStart: "memory is off" notice, empty context, exit 0; db bytes unchanged.
  UserPromptSubmit leg (R-S1): a context file left by an earlier prompt is **not** kept as if current -- the hook
  exits 0 with empty context and the metrics line's `error` names the migration. Also: a non-SQLite error while frozen
  (copy's `loadConfig` throws `ConfigError`) is **not** reported as the migration (R-N4).
  Mutations: remove the conversion (no notice; red); leave the prompt-submit context-block catch logging while frozen
  (UserPromptSubmit leg red); convert every error, not only SQLite ones (ConfigError case red).
- **T8 writes stay gated.** Frozen-readable store: Stop hook exits 0, enqueues nothing, db hash unchanged; `ccmem save x`
  exits 1 with the two-step message; daemon `main.mjs` start refuses. Mutation: Stop opens with the CLI's
  `openDb({ readOnly: true })` (read-write stale connection) ⇒ it writes, hash changes, red.
- Existing #593 tests (`tests/integration/stale-schema-readonly.test.mjs`) keep passing unchanged: their fixture has 024
  pending, which is non-additive, so their "memory is off" expectations still hold. **That is itself a criterion**: if
  they go green-to-red, the classifier let 024 through.

## 7. Cost

Per process: the pending files are read once (cached verdict, §2.1). Per open (R-S7): the hook opens the database
several times -- the blacklist check, the handler, and `readConfigKv` once per key it reads (`embedding.enabled`,
`embedding.active_provider`, circuit `openUntil`, possibly `lastProbe`) -- and each `readStale` open is now a
read-only open + `migrationPlan` (one `readdirSync`) + either keeping it (frozen) or a second, normal open (nothing
pending). So **every hook, frozen or not, pays one extra SQLite open per `openDb` call.** Not measured; the
implementer records `ms_total` from T3/T4's metrics lines and from an unfrozen run of the same fixture (test machine)
in the commit message, and if the unfrozen delta is visible against `HOOK_BUDGET_MS.session_start` (200 ms) says so
before merging.

## 8. Registered, not designed here

- Store newer than code (non-goal 4): old code writing to a newer schema; today undetected.
- Sessions ending while frozen are never summarised and have no `session_context` row to rerun from.

## 9. Open questions for the human

1. **Handoff §5.0 item 2**: may a migration that T1 classifies additive, and whose hook read path is shown (by a test
   on a frozen store) not to need it, be merged without a separate nod? The migration itself would still be run only
   by the human (`admin daemon stop && admin migrate`), and capture (Stop, `save`, a restarted daemon) stays off until
   then.
2. Is "nothing from this session is saved" while frozen acceptable as the price, or should Stop's capture be designed
   to survive a pending migration (a separate spec)?

## Review (2026-12-03, one independent general-purpose reviewer dispatched by the author; given only this file's path and the repo path)

The reviewer confirmed the code claims in §0, §4 (`db.mjs:741-751` atomicity) and §2.2 (three `SELECT *` sites), that a
read-only connection rejects even a zero-row write (errcode 8), and that the hook path's FTS probe
(`CREATE VIRTUAL TABLE temp.…`) still works read-only, so retrieval does not silently fall back to LIKE. Findings and
how each was resolved (the text above is already revised; tags `R-…` mark the places):

| # | Sev. | Finding | Resolution |
|---|---|---|---|
| B1 | blocking | "Strip `--`, split on `;`" eats a `--` inside a string literal and everything after it on the line: `VALUES ('x--y'); DELETE FROM memories;` classified additive (reviewer ran it). | Adopted: quote-aware lexer (§2.1), unterminated quote/comment fails closed; T1 case + "quote-blind lexer" mutation. The reviewer's alternative (`setAuthorizer` over a schema-only `:memory:` clone) not taken: it needs a schema clone per hook process, more code than a 25-line lexer for the same allowlist. |
| S1 | should-fix | §2.2's prepare-error check is defeated where the path catches first (prompt-submit context block, session-start `proposalNotice`, `shadowOr`, `readConfigKv`). | Adopted for the two that decide what is injected (re-throw SQLite errors while frozen); `shadowOr` and `readConfigKv` left with reasons (§2.2). T7 gains a UserPromptSubmit leg. |
| S2 | should-fix | T6 over the full import closure is red at `89c78b1` (`daemon/lock.mjs:4`, `daemon/loop.mjs:608` via `tier15 -> admin/daemon.mjs`). | Adopted: T6 uses an explicit list of modules that run while frozen; drift accepted and stated. |
| S3 | should-fix | `openDb` probes read-write; closing it checkpoints a WAL with frames and rewrites `global.db` (reviewer measured db 4096 -> 8192 B, WAL 12392 B -> gone). | Adopted: `readStale` computes the plan on a read-only connection (§3.1); WAL-with-frames fixture and a mutation in T2. Cost: one extra open per `openDb` call even when nothing is pending (§7). |
| S4 | should-fix | A read-only open of a WAL store creates and leaves a 0-byte `-wal` and a `-shm`; "and `-wal` if present" was ambiguous. | Adopted: exact byte comparison defined in §6; row added to §4. |
| S5 | should-fix | `inferPrevTurnOutcome` writes only on a negative prompt; `inferPositiveFeedback` only with a query vector and affirmative prompt -- the named mutations could not go red. | Adopted: T4 fixture uses a negative prompt; `inferPositiveFeedback` leg moved to T5 (stub provider). |
| S6 | should-fix | T2/T5 cannot use the real tree: its only pending set has 024, so `readStale` throws with or without the mutation. | Adopted: every frozen test imports or runs the scripts copy (§6 preamble). |
| S7 | should-fix | Cost understated: `readConfigKv` opens per key. | Adopted: verdict cached per process; §7 counts opens honestly and asks for a measured unfrozen delta. |
| N1 | nit | "Provably the same answer" ignores tie order changed by an added index. | Adopted: "same rows up to tie order" (§2.1). |
| N2 | nit | T2's journal-mode assertion could not be turned red by its mutation. | Adopted: dropped; T2's WAL-with-frames bytes check replaces it. |
| N3 | nit | `pendingMigration.readable` never read. | Adopted: dropped. |
| N4 | nit | Converting *any* error to `MigrationRequiredError` blames the migration for a `ConfigError` or bug. | Adopted: only SQLite errors (`errcode` set); T7 case + mutation. |
| N5 | nit | `agents.mjs:9-13` cites "openDb refuses every write to a store older than …" -- an invariant of the same family. | Still true (writes stay gated). Plan step 1 greps for other comments/code relying on "a stale store is never read by a hook". |
| -- | outside | `isReadOnlyVerb` admits every `admin diagnose` argument, including `--embedding-circuit open|close`, which writes `config_kv` (`diagnose.mjs:1435`) over a read-write connection on a stale store: the CLI's "these verbs do not write" is already false. | Not in scope (non-goal 3; another agent owns `cli.mjs`/`diagnose`). Reported to the controller as a separate issue; it supports this spec's choice of a real read-only connection. |

Over-engineering: the reviewer found nothing large to drop; T6 kept only in its narrowed form.

## Correction (2026-12-03, implementing subagent of Orca session `c9926f89`, Claude Opus 5.5; branch `fix/cli-readonly-stale-no-writes` from `d89dd3a`)

Non-goal 3 ("the CLI read-only verbs are not changed ... their read-write connection") is superseded; the text above is
kept as written. Measured on `d89dd3a`: `stats` and `admin diagnose --tuning|--metrics|--retrieval|--synthesis|
--injections|--context-history` call `maybeRunTier15`, which claims a `task_runs` lease and runs retention DELETEs, so
the "read-only view" wrote to the old schema whenever today's lease was free. Now:

- `openDb({ readOnly: true })` uses the same read-only open as §3.1 (`openFrozen`), without the additive check: a
  diagnostic verb still answers on any pending set, and a write it forgot to skip fails as `SQLITE_READONLY`. With
  nothing pending it falls through to the normal open, as `readStale` does.
- `maybeRunTier15` returns `{ ran: false, skipped: 'pending_migration' }` while `db.pendingMigration` is set; `stats`
  prints "skipped (read-only view until migrated)" instead of "already up to date".
- Test: `tests/integration/read-on-pending-cli.test.mjs` runs every `isReadOnlyVerb` verb and every diagnose flag on the
  §6 fixtures (additive and rewriting pending set; DELETE and WAL-with-frames) and applies §6's byte comparison.

## Ruling (2026-12-03 evening, recorded by Orca session `74135111`, Claude Opus 5.5)

The human answered §9, quoted as asked ("只新增表/列/索引的迁移，能不能不再单独点头就合入？迁移没跑之前，会话一律不保存，可以接受吗？ => 同意"):

1. Yes: a migration that T1 classifies additive, and whose hook read path a test on a frozen store shows does not need
   it, may be merged into main without a separate nod. Running it stays the human's (`admin daemon stop && admin migrate`).
   A non-additive migration still needs a nod before it is merged.
2. Yes: while such a migration is pending, nothing from the session is saved; no spec for Stop's capture surviving a
   pending migration.
