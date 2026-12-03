# Plan: hooks keep injecting from the old schema while a read-compatible migration is pending (spec 2026-12-03-read-on-pending-migration-design.md, incl. its Review section)

Written 2026-12-03 by an implementing subagent of Orca session `c9926f89` (Claude Opus 5.5), on
`docs/spec-readonly-old-schema` (from `89c78b1`). No migration. Not yet approved for implementation beyond the human's
"按建议走" in principle; spec §9 holds the two questions for the human (they do not block implementing).

Rules for the implementer: work in a new worktree; tests only under temp `CCMEM_DATA_ROOT`; mutations only in a
`git clone --local` copy under `/private/tmp/ccmem-read-on-pending`; gate `TMPDIR=/tmp npm test`, output to a file,
read whole. Another agent may be editing `cli.mjs`, `lib/admin/diagnose.mjs`, `lib/admin/recall-report.mjs`,
`lib/install/**`: this plan touches none of them.

## Step 0 -- test fixture helper (first, everything else uses it)

`tests/helpers/frozen-store.mjs`:
- `scriptsCopy(t, { extraMigration = ADDITIVE_025, patch = {} })`: `cpSync` `scripts/` and `hooks/` into a temp dir,
  write `scripts/migrations/025_test_additive.sql` (`ALTER TABLE memories ADD COLUMN zz_test TEXT;` + the
  `schema_meta` UPDATE + `schema_migrations` INSERT), apply `patch` (path -> string replace) for T7.
- `frozenStore(t, copy, { journal: 'delete' | 'wal-frames' })`: build a store with the **real** `scripts/cli.mjs stats`
  (schema 24), seed one memory with a distinctive word, set journal mode; for `wal-frames` keep a second connection
  open with `wal_autocheckpoint=0` holding an uncheckpointed write until `t.after`.
- `dbBytes(root)`: `{ db: sha256, wal: sha256 | 'absent' | 'empty' }`, and `assertDbUnchanged(before, after)`
  implementing spec §6's exact rule.
Self-check: a test that the helper's `wal-frames` fixture really has frames (`-wal` size > 0 before) -- otherwise T2's
S3 mutation could not go red.

## Step 1 -- classifier (T1), TDD

1. Grep first (Review N5): `rg -n "older than the newest migration|refuses every write|stale store" scripts tests`;
   record what relies on "a hook never reads a stale store".
2. Red: `tests/unit/migration-additive.test.mjs` -- pinned table for every file in `scripts/migrations/` (016-020,
   022, 023 true; 015, 021, 024 false; 001-014: run the classifier once, read each file, pin), "file missing from
   table" assertion, synthetic cases of spec §6 T1.
3. Green: `scripts/lib/db.mjs` `export function isAdditiveMigration(fileName, sqlText)` -- quote-aware lexer +
   allowlist regexes; module-level cache keyed by `pending.join('\n')`.
4. Mutations (clone): accept any `UPDATE`; no comment strip; accept unknown statements; quote-blind lexer. Each red
   on the named case.

## Step 2 -- `openDb({ readStale })` (T2)

1. Red: `tests/integration/read-on-pending-opendb.test.mjs`, imports the copy's `lib/db.mjs` with `CCMEM_DATA_ROOT`
   set before import. Cases per spec §6 T2, both fixtures; plus "nothing pending ⇒ normal connection (a write
   succeeds)" and "db file missing ⇒ normal create".
2. Green: in `openDb`, `readStale` branch before the read-write open: read-only `DatabaseSync` (catch ⇒ fall through),
   `busy_timeout`, `migrationPlan`; nothing pending ⇒ close, normal path; pending non-additive ⇒
   `MigrationRequiredError` with the first blocking file in the message (add an optional `blockingFile` to the error's
   options); additive ⇒ `pendingMigration = { version, target }`, return.
3. Mutations: return a read-write connection; skip additivity; plan on read-write then close (WAL-frames bytes red).

## Step 3 -- hook paths (T3, T4, T8)

1. Red: `tests/integration/read-on-pending-hooks.test.mjs` (spawns the copy's `hook.mjs`), T3/T4/T8 per spec, both
   fixtures. T4 fixture: earlier `recent_injections` row for the session + a negative prompt.
2. Green, one site at a time, re-running the test after each (frozen = `db.pendingMigration !== undefined`):
   - `hook.mjs`: `isBlacklistedSession` -> `openDb({ readStale: true })`. Stop unchanged.
   - `handlers/session-start.mjs`: `openDb({ readStale: true })`; skip `upsertSessionContext`, both
     `writeRecentInjection`, `runSessionStartMiniPrelude`; `writeContextFile(..., frozen ? null : db, ...)`;
     `proposalNotice` catch re-throws an `errcode` error when frozen; `_systemMessage` = frozen notice (build it in
     `hook-safety.mjs` next to `migrationNotice`, reusing `MigrationRequiredError`'s command text); `_metricFields.
     schema_pending`.
   - `handlers/prompt-submit.mjs`: same open; skip `upsertSessionContext`, `inferPrevTurnOutcome`,
     `inferPositiveFeedback`, `writeRecentInjection`, the `memory_feedback` insert; `db = null` to
     `writeContextFile`/`clearContextFile`; context-block catch re-throws an `errcode` error when frozen;
     `schema_pending` metric.
   - Both handlers: wrap the body so that when frozen an error with `errcode` becomes `MigrationRequiredError`
     (original message on stderr first).
3. Mutations (each must go red, record test + command): un-skip `upsertSessionContext` (SessionStart),
   `recordWriteHistory` (pass `db`), drop notice; un-skip `memory_feedback`, `inferPrevTurnOutcome`, drop metric; Stop
   on the CLI's `readOnly: true` (T8 bytes red).

## Step 4 -- embedding path (T5)

1. Red: `tests/integration/read-on-pending-embedding.test.mjs`, in-process, copy's modules, stub provider via the
   provider-cache seam (`_resetProviderCache` and the seam `vec-backfill-active-guard.test.mjs` uses; read it first).
2. Green: `lib/embedding/provider.mjs` `readConfigKv` -> `openDb({ readStale: true })`; `getProviderWithCircuit`:
   when `db.pendingMigration` and the circuit would go half-open, return `{ provider: null, circuit: 'open' }`;
   `lib/retrieval.mjs`: skip the `hit_count` UPDATE, `writeQueryEmbeddingCache`, `recordEmbedSuccess/Failure` when
   frozen.
3. Mutations: `readConfigKv` back to `openDb()`; un-skip `hit_count`; un-skip the half-open write; un-skip
   `inferPositiveFeedback`.

## Step 5 -- no `SELECT *` on the frozen path (T6)

1. Red: `tests/unit/frozen-path-no-select-star.test.mjs` with the explicit, commented module list (spec §2.2/§6 T6;
   complete it by reading the frozen path). Red at `89c78b1` on `daemon/backend-state.mjs:41,51,292`.
2. Green: explicit column lists there (read each caller's property use first). Note in the commit that the daemon
   must be restarted to run this (iron law 4) -- behaviour identical.
3. Mutation: restore one `SELECT *`.

## Step 6 -- §2.2 conversion (T7)

1. Red: in `read-on-pending-hooks.test.mjs`, the copy with `patch` adding `"zz_test IS NULL"` to `injectable.mjs`
   TERMS, store at 24; SessionStart + UserPromptSubmit legs; ConfigError leg (copy's `config.json` malformed).
2. Green: already from Step 3; fix whatever is red.
3. Mutations: remove the conversion; leave the prompt-submit catch logging; convert every error.

## Step 7 -- regression, cost, gate

- `tests/integration/stale-schema-readonly.test.mjs` must pass **unchanged** (its 024 fixture is non-additive). If it
  goes red, the classifier let 024 through: stop and fix, do not edit that test.
- Cost (spec §7): from T3/T4 metrics lines and an unfrozen run of the same fixture, quote `ms_total` in the commit
  message; flag if the unfrozen delta is visible against 200 ms.
- Gate: `TMPDIR=/tmp npm test > /private/tmp/ccmem-read-on-pending-gate.txt 2>&1; echo $?`; read the whole file;
  report pass/fail/skipped as printed.

## Commits (house style)

1. `feat(db): classify pending migrations as additive, and open a read-only view for hooks (#593)` -- Steps 0-2.
2. `feat(hook): sessions keep their memories while an additive migration is pending, and say nothing is saved (#593)`
   -- Steps 3, 4, 6.
3. `refactor(daemon): name the columns the hook path reads from llm_switch_proposals (#593)` -- Step 5.

## Done when

`npm test` exit 0 with the counts quoted; every mutation in Steps 1-6 seen red in the clone (table: mutation, test,
command); clone's `git diff` and `git diff --cached` byte counts after restore = 0; handoff §5.0 item 2 left as written
until the human answers spec §9.

## Corrections found while implementing (2026-12-03, Orca session `c9926f89`, implementing subagent, Claude Opus 5.5; branch `feat/read-on-pending-migration` from `8ad5126`)

The text above is kept as written; where it was wrong against the code, the implementation followed this section.

1. **Step 0, `wal-frames` fixture.** "Keep a second connection open with `wal_autocheckpoint=0` holding an uncheckpointed
   write until `t.after`" cannot make T2's R-S3 mutation go red: SQLite checkpoints (and deletes the WAL) on close only
   for the last connection, so with the fixture's own connection still open a read-write probe's close changes nothing.
   Measured with node:sqlite: frames written by connection A (WAL 4,152 B); B opened read-write and closed while A was
   open -> db hash and WAL size unchanged; A closed last -> db hash changed, WAL gone. The helper instead copies
   `global.db` and `global.db-wal` while the writing connection is open (the spec §6 preamble's "stays open across the
   copy"), then closes it: the copy holds frames only its WAL has and no connection is open on it. The helper's
   self-check test asserts the copied WAL is non-empty and the row is visible only through it.
2. **Step 3, T4 fixture (spec R-S5).** `inferPrevTurnOutcome` -> `updateNegativePrompt` (`scripts/lib/feedback.mjs`
   ~167) reads the session's latest `memory_feedback` row with `outcome = 'unknown'` and `injection_source =
   'user_prompt_submit'`, not a `recent_injections` row. The fixture seeds that `memory_feedback` row (and a
   `recent_injections` row as well); without it the "un-skip `inferPrevTurnOutcome`" mutation could not go red.
3. **Step 3, mutation "un-skip the `memory_feedback` insert".** The insert shares one frozen guard with
   `getNextPromptIdx` + `writeRecentInjection` (they form one block); the mutation run removes that guard, and the first
   write in the block (`writeRecentInjection`) is the one that throws.
4. **Step 0 signature.** `frozenStore(t, { journal, config, seed })` takes no `copy`: the store is built by the real
   code, independent of which copy later reads it.
