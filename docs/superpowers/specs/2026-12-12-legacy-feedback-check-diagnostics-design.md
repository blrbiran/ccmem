# Legacy table CHECKs: read-only shape classification for `memory_feedback` and `tasks` (#635 / #661)

Status: **draft for independent spec review. No implementation, no plan, no commit.**
Written 2026-12-12 by an Orca subagent in a local scratch clone of ccmem at product `main` `267f3be`.
Direction approved by the human: tell a known older table constraint apart from a normal pending
migration and from unknown DDL drift; no schema change, no writes, no user data, no real daemon;
reuse the existing diagnostics. This draft covers **both** entries in the authorized slice:
`memory_feedback` (#635) and `tasks` (#661). For #661 the coordinator's ledger excerpt (lines
2446–2455) cites exactly `CHECK (status IN ('queued','running','success','failed','superseded'))`;
that ledger file is outside this clone and was not read, so the excerpt is the source.

## 0. Problem

`ccmem admin diagnose --migrations` already compares `memory_feedback` with the table the shipped
migrations build (`scripts/lib/admin/feedback-schema.mjs:14-28`, wired at
`scripts/lib/admin/diagnose.mjs:1556`). It has exactly three outcomes:

| status | condition (code) | message / exit |
|---|---|---|
| `match` | normalized DDL equals the shipped DDL (`feedback-schema.mjs:26`) | none, exit 0 |
| `not_checked` | `getSchemaVersion(db) !== latestMigrationVersion()` (`feedback-schema.mjs:16-18`) | "requires the current schema version", exit 0 |
| `mismatch` | everything else (`feedback-schema.mjs:27-28`) | "columns or CHECK constraints … ask a maintainer", **exit 1** (`scripts/cli.mjs:1699`) |

On the #635 tester's store, `memory_feedback` was hand-built from the design document
(`docs/ccmem-design.md:358-371`), whose `CHECK (injection_source IN ('user_prompt_submit',
'session_start'))` **no migration ever shipped** (test record: `tests/integration/judgment-write-schema-drift-635.test.mjs:10-14`).
Every `summarize_pending` judgment write is refused by that CHECK; #635 already keeps the saved
memories successful and audits the failure (`judgment-write-schema-drift-635.test.mjs:84-103`).
The diagnostic cannot yet say *which* of three very different situations a `mismatch` is:

1. a known older shape that no migration will ever fix (this issue);
2. a normal pending migration (already `not_checked`, but the operator cannot tell it apart from a
   difference that a migration would not address);
3. unknown DDL drift (a genuinely surprising table).

The rolling handoff records the same order: "先识别旧库的非标准 CHECK，不普迁" (`docs/handoff/handoff.md:433`,
mirrored in Orca `docs/handoff/handoff.md:74,460`).

### 0.1 The `tasks` half (#661)

Shipped `tasks` has **no** `status` CHECK: `scripts/migrations/001_initial.sql:76-87` creates the
table and migrations 010 (`010_v08_backlog.sql:1`) and 021 (`021_task_reclaimed_ms.sql:5`) append
`duration_ms` and `reclaimed_ms`. The design documents do carry one — `docs/ccmem-design.md:333-345`
and `docs/ccmem-v0.1-spec.md:265-277` both print
`CHECK (status IN ('queued', 'running', 'success', 'failed', 'superseded'))`. A store hand-built
from either document therefore rejects `'skipped'`, which the daemon writes for a summarize task with
unusable input (`scripts/daemon/loop.mjs:495-534`). The loop already falls back to recording the task
`failed` with `(this tasks.status CHECK cannot store 'skipped')` in `error_excerpt`
(`loop.mjs:516-534`), and the #496 test pins that fallback on exactly this legacy shape
(`tests/integration/summarize-pending.test.mjs:115-146`). Nothing in `admin diagnose` names the table,
so the operator sees failed tasks with no stated cause.

This is the same disease as #635, one table over: a known hand-built CHECK, no migration that removes
it, and no read-only diagnosis. The diagnostics are extended in parallel; the repair decisions stay
separate.

## 1. Scope and non-goals

In scope: classification and wording for `memory_feedback` and `tasks` inside one module, plus the
exit-code branch in the CLI. Read-only, **one** in-memory reference DB per diagnose call (the
existing one at `feedback-schema.mjs:20-24`, reused for both tables), and the same read-only
connection the CLI opens for `--migrations` (`scripts/cli.mjs:1669-1670`).

Non-goals, each a decision so it is not reopened silently:

1. **No schema change, no table rebuild, no migration.** `ccmem admin migrate` does not rewrite a
   CHECK, so the legacy message must not advise it.
2. **No writes, no audit rows, no daemon, no user data.** `admin diagnose --migrations` already
   proves byte-identical DB before/after (`judgment-write-schema-drift-635.test.mjs:105-109`); the
   new branch adds only string comparisons.
3. **No data-dependent inference** (e.g. scanning `tasks`/`audit_log` for SQLITE_CONSTRAINT rows).
   That proves a consequence, not a shape, and would be a second, staler diagnostic.
4. **No classification while a migration is pending** (see §4, precedence). #661's separate
   authorization for a non-additive migration is untouched; this is a diagnosis only. Pending
   migration handling (`not_checked`) is unchanged.
5. **No change to `--feedback` / `--cost` / `--retrieval`**, `#662` backup inventory, #685/A10, or
   any worktree outside this scratch clone. `tasks` is diagnosed, never re-bucketed or rewritten.

## 2. Classification model (both tables, same vocabulary)

Keep the existing gate first, then add one status between `match` and `mismatch`. The same four
statuses serve `memory_feedback_schema` and a new parallel `tasks_schema`:

| order | status | condition (per table) |
|---|---|---|
| 1 | `not_checked` | `getSchemaVersion(db) !== latestMigrationVersion()` — unchanged (`feedback-schema.mjs:16-18`). Pending migration wins over every shape question, for both tables. |
| 2 | `match` | `actual === expected` for that table — unchanged for `memory_feedback` (`feedback-schema.mjs:26`). |
| 3 | `known_legacy` (new) | `actual` exactly equals one of that table's catalog entries from §3. |
| 4 | `mismatch` | anything else — unknown drift. Message says it is **not** a known legacy shape. |

`known_legacy` is exact whole-definition equality after the existing tokenizer
(`feedback-schema.mjs:4-12`), not a property test. The tokenizer strips comments and layout and
lowercases bare identifiers, but preserves quoted literals byte-for-byte
(`feedback-schema.mjs:7-8`); therefore a `'pi'`→`'PI'` or `'queued'`→`'QUEUED'` change can never be
normalized into a legacy match.

## 3. The known legacy catalog

### 3.1 `memory_feedback` (#635)

Two literal definitions, both exact copies of shapes that have actually existed:

- `design-doc-v0.2` — the DDL as printed in `docs/ccmem-design.md:358-371`, no `agent` column.
- `design-doc-v0.2+agent-024` — the same table after migrations 023 (`scripts/migrations/023_explicit_expiry_and_attribution.sql:22`)
  and 024 (`scripts/migrations/024_pi_agent_attribution.sql:61-64`) append `agent`. `ALTER TABLE
  ADD COLUMN` inserts the column **before** the table-level CHECKs; probe-verified (§6, W2). This is
  the realistic tester shape: the existing fixture at `judgment-write-schema-drift-635.test.mjs:35-49`
  normalizes to exactly this entry (probe W4).

Deliberately **not** catalogued: `agent` with the 023 three-value CHECK at schema 24 (unreachable
through shipped code: 024 unconditionally rebuilds `agent`), and any hand-typed ordering variant.
Those stay `mismatch` — a false negative (unknown) is acceptable; a false positive is not.

### 3.2 `tasks` (#661)

One literal entry: the **current shipped table** with exactly the ledger's status CHECK appended as
the last table constraint:

```
CREATE TABLE tasks (
  ... the 001/010/021 columns exactly as sqlite_schema prints them ...,
  CHECK (status IN ('queued', 'running', 'success', 'failed', 'superseded'))
)
```

Probe W7 builds it the way a real store acquires it: the design-doc `CREATE TABLE` (with the CHECK)
followed by migrations 010 and 021. `ALTER TABLE … ADD COLUMN` inserts each new column before the
table-level CHECK, so the resulting `sqlite_schema.sql` normalizes **exactly** to shipped DDL + the
appended CHECK. That is the entry, and it is the ledger's variant — not a guess. The entry is a
**frozen literal** in the module (copied once from the shipped normalization at `267f3be` plus the
CHECK text), never computed from the reference DB at runtime: a future migration must not silently
move the "legacy" definition with it.

Why not the test fixture at `summarize-pending.test.mjs:119-132`: it has shipped columns and
`duration_ms` but **no `reclaimed_ms`**, so it is not an exact v24 shape. Such a store can only be
at schema < 21 (where 021 is pending and `not_checked` wins). It is therefore unreachable as a
`known_legacy` verdict at the current version, and adding it would widen the catalog without
classifying any real v24 store. It stays `mismatch` if ever seen at v24 — an accepted false
negative.

Deliberately **not** catalogued: the design doc's `attempts INTEGER DEFAULT 0` (shipped has
`NOT NULL`), any CHECK missing `'superseded'`, any CHECK that also admits `'skipped'`, and any
hand-typed column order. All stay `mismatch` (probe W8).

## 4. Why pending beats legacy (both tables)

The version gate stays first. On a store with a pending migration, `admin migrate` will still try
to run 023/024 against the hand-built `memory_feedback`; 023's `ALTER TABLE … ADD COLUMN agent` is
refused with `duplicate column name: agent` when the table already carries it (probe W6). For
`tasks`, a pending 010/021 will add the missing columns (additive, succeeds) but does **not** remove
the CHECK. Reporting `known_legacy` while the #593 read-only banner still says "run `admin migrate`"
would be contradictory advice on the same screen for `memory_feedback`, and for `tasks` it would
say a migration fixes something that does not. The alternative (report both facts, e.g.
`known_legacy` + pending versions) is a legitimate later extension, but it needs its own wording
and its own criteria. This draft keeps the existing `not_checked` precedence untouched.

## 5. Narrow implementation approach (after review; not started)

1. `scripts/lib/admin/feedback-schema.mjs` (one module, one reference DB)
   - Split the body of `definition()` (`:4-12`) into `normalize(sql)` (the tokenizer) and a generic
     `definition(db, table)` that calls it. `definition()`'s behavior for `memory_feedback` is
     unchanged; this is the only edit to existing lines and it is covered by the current tests.
   - Add `const KNOWN_LEGACY_SHAPES = { memory_feedback: [...], tasks: [...] }` with the literals from
     §3 and comments pointing at `docs/ccmem-design.md:358-371`/`333-345`, migrations 023/024 and
     001/010/021. Precompute each `normalize(sql)` once at module load.
   - Replace the per-call reference construction at `:20-24` with one helper that opens a single
     `DatabaseSync(':memory:')`, runs `ensureSchema(reference)` once, reads both expected definitions,
     and closes it. `describeFeedbackSchema(db)` and `describeTasksSchema(db)` both take those
     expected definitions; each applies the same four-status rules. One `ensureSchema` per diagnose
     call, not two.
   - Each describe function: after `match`, look up the table's catalog by exact normalized
     equality; return `{ status: 'known_legacy', message: … }` on a hit, else the existing
     `mismatch`. No new parser, no new query, no per-table code fork beyond the message.
   - Proposed `memory_feedback` message: names the `injection_source` CHECK, says `ccmem admin
     migrate` does not rebuild it, and names the `summarize_pending` consequence.
   - Proposed `tasks` message: "`tasks` matches the v0.1/v0.2 design document's definition: its
     `status` CHECK admits only 'queued', 'running', 'success', 'failed', 'superseded'. It is not
     the shipped table and `ccmem admin migrate` does not remove the CHECK, so a summarize task that
     should settle 'skipped' is recorded 'failed' (the reason is kept in `error_excerpt`). Back up
     the database and ask a ccmem maintainer to rebuild the table."
2. `scripts/lib/admin/diagnose.mjs:1556`
   - Add `tasks_schema: migrations ? describeTasksSchema(db) : null`, parallel to
     `memory_feedback_schema`. Both are `null` without `--migrations`, as today.
3. `scripts/cli.mjs:1699`
   - Exit 1 when either `memory_feedback_schema` or `tasks_schema` is `mismatch` or `known_legacy`.
   - The message printer at `scripts/cli.mjs:1700-1702` prints only `memory_feedback_schema`; add
     the same two lines for `tasks_schema` (or loop over both). Do **not** add a flag or a verb.
4. No change to `db.mjs`, migrations, hooks, the daemon, task dispatch, or any write path.
5. Tests (extend existing files, no new file):
   - `judgment-write-schema-drift-635.test.mjs`: legacy `memory_feedback` fixture → `known_legacy`;
     literal-case witness stays `mismatch`; add an extra-CHECK near-miss (W3) and a legacy-at-v23
     case that stays `not_checked`.
   - Put the `tasks` cases in `judgment-write-schema-drift-635.test.mjs` (it already has the
     `diagnose()` helper and isolated root): build the tasks legacy shape via the design-doc
     `CREATE TABLE` + migrations 010/021, assert `tasks_schema` is `known_legacy`; assert shipped
     tasks is `match`; add one near-miss (e.g. CHECK missing `'superseded'`) that stays `mismatch`;
     assert the legacy-tasks-at-v20 case stays `not_checked`.
   - `read-on-pending-cli.test.mjs:54-78` already pins exit 0 + byte-identical DB for every flag with
     a pending migration; both new fields are `not_checked` there, so it stands.

Rough size: ~40 lines in one module, two lines in `diagnose.mjs`, one condition + a small printer
loop in the CLI, ~6 test cases. No new file, no abstraction beyond one shared helper.

## 6. No false classification from other constraints — witnesses

All probes ran in this scratch clone at `267f3be`, against in-memory/temp stores only. Commands are
listed with the observed output; nothing touched the real DB, config, hooks, or daemon. The probe
scripts are uncommitted, in the scratch root (one level above this clone):
`/tmp/ccmem-635-661-20261212094633-71950/probe-*.mjs`.

- **W1 — today's behavior has one bucket for everything.** `node probe-feedback-classify.mjs`:
  13 fixture shapes. Legacy (with/without `agent`, with agent-023 values), extra column, missing
  `evidence`, extra `CHECK`, extra `CHECK (outcome_locked IN (0,1))`, changed literal case, extra
  agent value: all `mismatch` with the same message. Current DDL at v23/v20: `not_checked`. Current
  DDL at v24: `match`.
- **W2 — real legacy ordering.** `node probe-alter-order.mjs`: after the design-doc `CREATE TABLE`
  plus `ALTER TABLE … ADD COLUMN agent TEXT CHECK (…)`, `sqlite_schema.sql` reads
  `recorded_at INTEGER NOT NULL, agent TEXT CHECK (…),\n  CHECK (injection_source …` — the agent
  column sits before the table CHECKs. This rules out a catalog entry with the column after them.
- **W3 — exact catalog does not absorb near misses.** `node probe-catalog-alter-order.mjs`, with
  the two catalog entries in the real ALTER order: each entry matches itself; every one of these
  stays `unknown` — extra `CHECK (session_id <> '')`, `CHECK (injection_source IN
  ('USER_PROMPT_SUBMIT', …))`, extra `extra TEXT` column, removed `evidence`, extra `CHECK
  (outcome_locked IN (0,1))`, `agent` admitting `'other'`, and a hand-typed table with `agent`
  *after* the CHECKs (a deliberate false negative: unknown, never legacy). A substring or
  "contains the legacy CHECK" test would have accepted several of these; exact equality does not.
- **W4 — the existing fixture is the realistic catalog shape.** `node probe-fixture-shape.mjs`:
  the normalized DDL at `judgment-write-schema-drift-635.test.mjs:35-49` equals
  design-doc + 024 agent, despite different comments and whitespace.
- **W5 — read-only is already pinned.** `judgment-write-schema-drift-635.test.mjs:105-109` compares
  DB bytes across the CLI call; `read-on-pending-cli.test.mjs:54-78` runs `--migrations` and every
  other flag against a pending store and asserts exit 0 + byte-identical DB. The new branch adds no
  I/O, so these stand unchanged.
- **W6 — a pending 023 is not a safe fix for the legacy table.** `node probe-023-duplicate.mjs`:
  design-doc table + an `agent` column, then 023's `ALTER TABLE … ADD COLUMN agent …` is refused
  (`duplicate column name: agent`, errcode 1). This is why `not_checked` keeps precedence instead of
  reporting legacy shape on a store where migration is still pending.
- **W7 — the `tasks` legacy entry is the shipped table + exactly the ledger CHECK.**
  `node probe-tasks-shape.mjs`: the design-doc `CREATE TABLE` (with the CHECK) followed by
  `ALTER TABLE tasks ADD COLUMN duration_ms …` and `ADD COLUMN reclaimed_ms …` prints a
  `sqlite_schema.sql` whose normalization equals shipped DDL with the CHECK appended as the last
  constraint (`normalized legacy === shipped+check: true`). The shipped `tasks` table (no CHECK)
  remains the expected side and classifies `match`; the legacy entry is a separate comparison.
- **W8 — `tasks` near misses stay unknown.** Same probe, against the W7 entry: shipped table (no
  CHECK), design-doc `attempts INTEGER DEFAULT 0` (no NOT NULL), CHECK missing `'superseded'`, CHECK
  also admitting `'skipped'`, `'QUEUED'` case change, an extra column, and the
  `summarize-pending.test.mjs` fixture column set without `reclaimed_ms` — all `unknown`. Exact
  equality is doing the work; a "contains the design CHECK" test would have accepted the
  `attempts` and `'skipped'` variants.
- **W9 — the migrated legacy shape is the catalog entry, and 024 leaves it in place.**
  `node probe-feedback-migration-path.mjs`: design-doc table + 023's `ADD COLUMN agent` (three
  values) normalizes to design-doc + agent-023; applying 024's add/copy/drop/rename then normalizes
  to the `design-doc-v0.2+agent-024` catalog entry, with `agent` still before the table CHECKs. This
  confirms the 024 path itself (not just a bare `ALTER`) produces the entry. The agent-023
  intermediate is not an entry: at v23 the pending gate answers `not_checked`, and at v24 a shipped
  024 has already widened it.

Mutation certificates to add with the implementation (each must be seen red before it counts):

1. Delete the catalog lookup → the legacy test expecting `known_legacy` goes red (gets `mismatch`).
2. Replace exact equality with a substring/`startsWith` test → the extra-CHECK near-miss goes red.
3. Move the catalog lookup before the version gate → the legacy-at-v23 (and legacy-tasks-at-v20) test
   goes red (gets `known_legacy` instead of `not_checked`).
4. Drop `known_legacy` from the CLI exit condition → the CLI exit-code witness goes red.
5. Delete only the `tasks` catalog entry → the `tasks` legacy test goes red; the
   `memory_feedback` one stays green (proves the two entries are independent).
6. Point `tasks_schema` at the `memory_feedback` expected definition (or vice versa) → the shipped
   `tasks` test goes red (wrong table compared), guarding the one-reference-DB refactor.

## 7. Decision alternatives (reversible)

| decision | chosen | alternative | why not |
|---|---|---|---|
| shape test | exact equality against literal catalog entries | parse columns/CHECKs and diff structurally | a small SQL parser is more code and its failure mode is a false classification; exactness is the property we need |
| status name | new `known_legacy` | keep `mismatch` + `known_shape` field | invisible to humans reading one line; the CLI compares statuses, and no external consumer reads this field |
| exit code | 1 for both `known_legacy` and `mismatch` | 0 for `known_legacy` | the store still refuses judgment writes; scripts gating on "needs attention" must keep firing |
| exit code, distinct | — | 2 for `known_legacy` | breaks the CLI's 0/1/64 convention and existing expectations; no caller distinguishes them |
| pending + legacy | pending (`not_checked`) wins | report both | needs wording for "migration will run but may fail"; separate slice |
| detection source | static DDL only | scan `tasks`/`audit_log` for constraint errors | proves consequence, not shape; extra reads and staleness |
| `tasks` catalog width | one entry: shipped columns + exactly the ledger CHECK | also the `summarize-pending` fixture (no `reclaimed_ms`) and the design-doc `attempts` form | those are unreachable as v24 shapes (pending gate) or unobserved; broader catalog means more false-positive surface |
| `tasks` output shape | `tasks_schema` parallel field in the same result | fold both into one `schema_drift[]` array | changing `memory_feedback_schema`'s shape is a breaking change for no gain; parallel fields are additive |
| `tasks` exit code | same as `memory_feedback`: 1 for `known_legacy`/`mismatch` | 0 for a known legacy `tasks` | the store still degrades 'skipped' to 'failed'; a gate must keep firing |

## 8. Risks / questions for the reviewer

1. **Catalog staleness.** If a future migration changes `memory_feedback` or `tasks`, the `expected`
   side updates automatically (in-memory `ensureSchema`) while the legacy literals stay correct. Add
   a test asserting each catalog entry differs from the shipped expectation, so a copy-paste error
   cannot make an entry dead or, worse, equal to `match`.
2. **Two entries, not one.** `design-doc-v0.2` (no `agent`) is reachable only on a store whose table
   was hand-built after `schema_meta` already read 24 (the #635 fixture builds the inverse). It is
   the document's literal DDL, so it is included; if review prefers strictly observed shapes, drop
   it to reduce surface with no loss of safety.
3. **Message wording** is the only user-visible change besides the status. It must not say "run
   migrate". It should name the `summarize_pending` consequence because that is what the tester
   observed.
4. **`--json` consumers.** No in-repo consumer reads `memory_feedback_schema` or would read
   `tasks_schema`; Orca's ccmem integration reads only `ccmem export --json` (ccmem handoff §6.1,
   `docs/handoff/handoff.md:420-428`), so a new status value and a new field are additive.
5. **What this witness can and cannot claim (#661).** We can claim: a fixture built the way a real
   store acquires the shape (design-doc `CREATE TABLE` + migrations 010/021) normalizes exactly to
   the catalog entry; shipped `tasks` normalizes to the expected definition; every near miss stays
   `unknown`. We **cannot** claim that any particular real store has this shape: the design never
   reads a real DB or config, and no data is inspected. If a tester's `tasks` DDL differs in any
   unrecorded way (column order, nullability, comment-preserved literal), it stays `mismatch` — an
   accepted false negative, per the human direction.
6. **No evidence from data.** The existing loop fallback (`loop.mjs:504-534`) and its test
   (`summarize-pending.test.mjs:115-146`) show the consequence already exists; this draft does not
   query `tasks` to detect it, because a row's `error_excerpt` proves what happened, not the shape.
7. Evidence discipline: all numbers above are copied from the listed probe commands at `267f3be`;
   re-measure before citing in a later handoff.

## 9. Independent design review disposition (2026-12-12)

This section supersedes conflicting draft descriptions above.

1. Preserve the full normalized comparison, but let only SQLite's ordinary ASCII SQL whitespace (space, HT, LF, FF, CR) be a gap between tokens; `\s` also consumes U+00A0, which SQLite can accept as part of a column name. Keep the quoted bytes intact. A valid near-miss with a non-ASCII character in the `evidence` or `attempts` column name must be unknown, not a catalogue match.
2. Compute shape diagnostics before the extraction timeout query on `--migrations`. When `tasks_schema.status` is `mismatch`, the timeout statistic is unknown (`null`) rather than a number. This avoids reading a potentially missing table or changed columns before the diagnostic produces its report. Do not swallow unrelated exceptions or change the default/non-migrations diagnostic path. Prove with a current-version fixture which lacks only `error_excerpt` and with the tasks table absent.
3. The #661 catalogue describes the **status constraint reported by the tester on the shipped column layout**, with no other variation. It does not match the design document's nullable `attempts` column; W7 used the shipped NOT NULL column. Add a near-miss with only nullability changed. Do not fingerprint any actual user's DB. Keep only the agent-024 feedback fixture shape as the observed #635 catalogue entry; the unobserved no-agent variant may still be diagnosed as unknown.
4. Keep `not_checked` and the existing exit for every noncurrent schema version; do not infer that running the migrator is safe or unsafe based on a raw SQLite ALTER probe. `migrationSql` can skip an already-present column. The gate prevents comparing the wrong reference version, not predicting a failure of the CLI migrator. Pending regression must use exactly a catalogue-matching definition and vary only the recorded version.
5. Single `ensureSchema` reference, explicit errors for missing reference tables, closed in `finally`. On `--migrations`, report both shapes independently. `tasks_schema` is an additive key only on that sub-mode. Known legacy/mismatch alone gives nonzero and a text message without affecting JSON's one-object stdout. Test `tasks`-only nonzero separately. The weakened catalogue mutation checks only the legacy CHECK substring, not a full-DDL prefix that the near-miss might still defeat.
