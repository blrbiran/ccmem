# Legacy schema repair: recognise the shapes real stores carry (#635 #661)

2026-12-14 · continuation of the ccmem tester-ledger rounds · base: `docs(release): qualify the interrupted CLI and scope managed disk recovery`. Candidate for independent review; no migration of a real store, no new automatic pass.

## Intent and why

ccmem ships an explicit repair verb, `ccmem admin repair-legacy-schema`, that can only act on a table whose shape is classified `known_legacy`. The classifier (`scripts/lib/admin/feedback-schema.mjs`) holds exactly two frozen shapes:

- `tasks`: the shipped columns **plus** the v0.1 `CHECK (status IN ('queued','running','success','failed','superseded'))`.
- `memory_feedback`: the v0.2 design-document definition **plus** its `injection_source`/`outcome` CHECKs.

Real stores carry both of those, and also the same shipped columns **without any CHECK** (the table as actually created by an early install, where the CHECK existed only in the design document). The no-CHECK shape is functionally identical to the repaired table — it already accepts `summarize_pending` and `skipped` — but the classifier calls it `mismatch` and the repair refuses with `shape_tasks`, so it can never reach the quick path.

Observed 2026-12-14 on the operator's live store (schema 24, read-only): `admin diagnose --migrations --json` reports `tasks_schema` and `memory_feedback_schema` both `match`, and `tasks` live DDL has the shipped columns with **no** status CHECK. The tester's report (#635, #661) is the other family: an old CHECK the repair already knows. The gap is the third family — a shape the ledger's own history shows ccmem produced.

Why this matters beyond one machine: every `summarize_pending` judgment write (#635) and every skipped task (#661) depends on the table accepting the value. The runtime already degrades safely (§"What is already right"), but the only way back to full function is this repair, and the repair cannot classify the table. The fix is to teach the classifier the shape the codebase itself generated, not to build a new migration.

## What is already right (do not redo)

- `recordJudgment` is isolated: a failed judgment write is recorded as `summarize_pending_judgment_failed` and never fails the task whose memories already saved (`scripts/daemon/tasks/summarize-pending.mjs:620`). The tester's "whole task FAILED" symptom is fixed on the source side.
- The skip path degrades only when the live table rejects `'skipped'`; a store without the CHECK already stores `skipped` (operator's store holds 4).
- The repair verb already: re-verifies both tables' full shape, refuses unknown mismatches, backs up, rebuilds inside one `BEGIN IMMEDIATE`, checks row multiset and sequences, and refuses views/foreign keys it cannot preserve. The design is a review-APPROVED known-shape repair.

## Approach chosen

Extend the classifier with the **exact** no-CHECK shapes, as frozen literals beside the existing ones, and prove it with a shape-classification test and the repair's own end-to-end test.

1. `KNOWN_LEGACY_SHAPES.tasks` gains the shipped columns with no table-level CHECK (`SHIPPED_TASKS_NO_CHECK`). That is `001_initial.sql` + `010` + `021` column layout, no status CHECK.
2. `KNOWN_LEGACY_SHAPES.memory_feedback` gains the v0.2 columns with no CHECKs (`DESIGN_DOC_FEEDBACK_NO_CHECKS`).
3. `describeMigrationSchemas` reports these as `known_legacy` with a message naming the missing constraint (so `admin diagnose` tells the truth), or — if the repair's shape matcher already treats "no CHECK" as identical to shipped — as `match`. The classification test asserts whichever is truthful after inspecting the reference.
4. The repair's `requiresRebuild` decision must still rebuild a `known_legacy` no-CHECK store onto the shipped definition **only if the shipped definition differs**; a genuine no-op must report `already_current`. This keeps "fix" idempotent.

## Why not the alternatives

- **A new migration that adds the CHECK for everyone.** It rewrites every store's table, including stores that already match, and makes an additive repair a universal schema step — exactly the "no full migration" boundary the operator set for #635/#661. Rejected.
- **Treat any table with the right columns as repairable.** That loses the unknown-shape refusal that keeps the verb safe. Rejected.
- **Make the runtime infer "skip" from `error_excerpt` for old stores.** It leaves `tasks.status` semantics split forever and cannot be removed later. Rejected; the repair is the convergence point.

## Contract details

- Refusal stays exact: a shape that is neither the shipped definition, nor a frozen legacy shape, nor one of the new no-CHECK shapes still refuses with `shape_<table>`.
- No change to `REPAIR_VERSION`, `PLAN_REVISION`, the backup naming, the transaction, the row checks, or the ledger validation.
- `normalizeSchemaSql` comparison is whitespace/comment-insensitive but not semantics-insensitive; the new literals must be the actual DDL bytes a real store carries, not a paraphrase.

## Acceptance

1. Classification: a store built with the no-CHECK `tasks` and `memory_feedback` DDL reports not `mismatch`; it reports `known_legacy` (or `match` when identical to shipped) for both tables. A store with a genuinely unknown shape still reports `mismatch` and repar refuses.
2. Repair, end to end, on a fixture store carrying the no-CHECK shapes: `--dry-run` lists `rebuild`/`already_current` truthfully; `--apply` produces the shipped definition, `integrity_check` ok, `foreign_key_check` empty, row multiset and sequences unchanged, and a second `--apply` is `already_current`.
3. Idempotence: pure no-CHECK store where the shipped definition is the same → `already_current`, no rebuild, no backup churn.
4. Unknown shape: unchanged refusal and message.
5. Regression: `node --test tests/integration/admin-repair-legacy-schema.test.mjs` and the classification/diagnose tests green on Node 22.23.4 and Node 24.22.3.

## Qualification notes

- Fixtures use a private data root; never a real store. The operator's live store is read-only-replicated into a fixture by DDL only (no rows).
- No automatic run: a person still invokes the repair.
