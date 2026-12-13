# Legacy schema diagnosis: name the difference, safely (#635 #661)

2026-12-14 · continuation of the ccmem tester-ledger rounds · base: `docs(release): qualify the interrupted CLI and scope managed disk recovery`. Candidate for independent review; read-only diagnosis only, no migration of a real store.

## What was checked first (and corrected the earlier premise)

An earlier draft of this spec claimed that a store whose `tasks`/`memory_feedback` carry the shipped columns **without** a CHECK is misclassified as `mismatch`. That is false, and the check is recorded here so the wrong premise does not come back:

- `sqlite_master` for a no-CHECK `tasks` after `ensureSchema` is byte-identical to the shipped definition (`normalizeSchemaSql` equal), and `describeMigrationSchemas` already answers `match` for both tables.
- Read-only on the operator's live store (schema 24): `admin diagnose --migrations --json` reports `match` / `match`, and `admin repair-legacy-schema --table memory_feedback --table tasks --dry-run --json` reports `already_current` for both.

So the runtime is right (`recordJudgment` already isolates a failed judgment write; the skip path degrades only on stores whose live CHECK rejects `'skipped'`) and standard stores need no repair.

## The real gap

The remaining #635/#661 gate is an **unknown** shape on a tester's store. Today the verdict for that case is:

```json
{ "status": "mismatch", "message": "tasks definition differs (check its columns or CHECK constraints) compared with the shipped migrations; it is not a known legacy shape. ..." }
```

Two consequences:

1. A person cannot tell **which** column, type, default or CHECK differs, so the only way forward is to ship the whole DDL (the maintainer's last request) or the whole database.
2. The repair verb refuses on any selected or unselected table whose shape is not `match`/`known_legacy` (`repair-legacy-schema.mjs`, the `for (const name of TARGETS)` loop). That refusal is deliberate and tested ("unknown unselected shape"), and this spec does **not** relax it.

The cost is real: a structural difference that is one column wide is indistinguishable from a corrupt store, and the diagnosis loop stalls on a manual DDL paste.

## Approach chosen

Report the **structural** difference in the existing read-only diagnosis, and nowhere else.

- Extend `describeMigrationSchemas`'s `mismatch` verdict with a `difference` object built from schema-only facts:
  - `missingColumns` / `extraColumns`: names from `pragma_table_xinfo`.
  - `changedColumns`: per column `{ name, live: {type, notnull, dfltValue, pk}, shipped: {...} }`.
  - `missingChecks` / `extraChecks`: table-level `CHECK (...)` expressions, taken from the stored `CREATE TABLE` text and the shipped reference text, normalized with `normalizeSchemaSql`, compared as sets.
- Surface it in `admin diagnose --migrations` (text: one line naming counts and up to a few names; `--json`: the full object) and in the repair refusal report (`verdicts` already carries the verdict; the difference rides along).
- Never include row values, payload text or user data: only column names, declared types, defaults, and CHECK expressions, which are schema. A test asserts a seeded fixture payload string does not appear anywhere in the JSON or text output.

## Why not the alternatives

- **Teach the classifier more shapes.** Guessing a new `known_legacy` literal from one tester's report is how the classifier got blind spots; without the actual difference we cannot know which shapes are safe to rebuild. Rejected until the difference is visible.
- **Relax the repair to ignore unselected tables.** The existing test treats an unknown unselected shape as a whole-store refusal; relaxing it trades a safety boundary for convenience without evidence. Rejected.
- **Dump the live `CREATE TABLE` text verbatim.** It is the least effort but exposes whatever the store's DDL carries and gives no delta to read. The structured difference says what changed.

## Contract details

- `mismatch` keeps its status and message; `difference` is additive and optional (absent on `match`/`known_legacy`).
- The CHECK extraction is a small, tested parser: tokenize with the existing `normalizeSchemaSql` token rules, find `check` followed by a balanced parenthesized group, respecting `'...'` / `"..."` / `[...]` / backticks. It must not confuse a column named `check` with the constraint keyword; a test covers both.
- Bounded output: at most 32 names per list, with a `…N more` count; nothing unbounded from a hostile schema.
- No change to `REPAIR_VERSION`, plan IDs, backups, transactions or the row checks. The difference is read for reporting only and never used to skip a check.

## Acceptance

1. A fixture store with an extra column, a nullable `attempts`, an added CHECK, and a removed CHECK each yields a `difference` naming exactly that fact; a missing column is named by column name.
2. `match` and `known_legacy` verdicts carry no `difference` key, and existing assertions on them still pass.
3. No data leaks: seeded fixture payload bytes never appear in the text or JSON output.
4. Hostile schema: 64 extra columns render a bounded list; a column named `check` with no table CHECK yields an empty CHECK delta.
5. Regression: `node --test tests/integration/admin-repair-legacy-schema.test.mjs tests/integration/admin-diagnose-command.test.mjs` green on Node 22.23.4 and 24.22.3; the repair's refusal reasons and plan IDs unchanged for existing fixtures.

## Qualification notes

- Fixtures use a private data root; the operator's store is only read via the existing read-only path, never written.
- This does not close #635/#661: it makes the next report actionable. Closing them still needs the tester's actual difference, which this output now provides.

## Correction after independent review (controlling)

The no-CHECK family stays a no-op. Do not change repair admission, its reports or token computation. The new output is opt-in to existing `admin diagnose --migrations` only. Use the built-in SQLite table metadata, not a CHECK parser. The report lists missing shipped column names, total extra columns, and which metadata fields differ for shipped columns (`ordinal`, `type`, `notNull`, `default`, `primaryKey`, `hidden`); it also reports `definitionDiffers: true` for any catalog mismatch, including a CHECK or AUTOINCREMENT change with identical column metadata. A missing table is a named case. The report makes no claim to identify what changed inside a CHECK.

Report only fixed vocabulary and names from the in-memory shipped reference. Never print live names, defaults, types, expressions, DDL, digests of private schema or row values. Both rendering modes use the same diagnostic object; unknown live values are never copied into it. Use one SQLite read transaction around catalog and column comparison when generating the opt-in detail, without nesting a transaction in callers that already own one. Bound work from unknown columns by deriving counts and matching shipped names in SQL or by the SQLite hard column limit; output size is independent of custom DDL size. Preserve status, message and exit code. Add isolated CLI tests for nullable attempts, extra and missing columns, a difference that cannot be explained by column metadata, present/legacy verdicts unchanged, and hostile schema literals and identifiers in both output modes. Node 22/24 focused gate and repository gate; no true-store writes.
