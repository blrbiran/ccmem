# Legacy schema difference report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An unknown table shape under `admin diagnose --migrations` names the structural difference (missing/extra columns, changed column type/null/default/pk, missing/extra CHECKs) instead of only "definition differs", without leaking row data and without relaxing any repair refusal.

**Architecture:** `describeMigrationSchemas` gains an additive, optional `difference` object on the `mismatch` verdict, built from `pragma_table_xinfo` and a bounded CHECK extractor. The CLI text rendering and the repair refusal report surface it. No change to plan IDs, backups, transactions, row checks, or which shapes repair accepts.

**Tech Stack:** Node .mjs, node:sqlite, node:test, Node 22.23.4 and 24.22.3.

**Spec:** `docs/superpowers/specs/2026-12-14-no-check-legacy-shapes-design.md` (revised after the no-CHECK premise was disproved).

## Global Constraints

Read-only diagnosis. Fixtures use a private data root; never write a real store. `mismatch` keeps its status; `difference` is absent on `match`/`known_legacy`. Bounded lists (≤32 names per list with a `…N more` count). No row values, payload text or user data in the output. Repair refusal reasons and plan IDs for existing fixtures unchanged.

## Review Focus

A column literally named `check` must not be confused with the table-level CHECK keyword; quoting (`'…'`, `"…"`, `[…]`, backticks) must be honoured; a hostile schema with 64 extra columns must stay bounded; a seeded payload string must not appear anywhere in the output.

---

### Task 1: Compute and attach the difference

**Files:** `scripts/lib/admin/feedback-schema.mjs`, `scripts/lib/admin/repair-legacy-schema.mjs`, `scripts/lib/admin/diagnose.mjs`, `scripts/cli.mjs`, `tests/integration/admin-repair-legacy-schema.test.mjs`, `tests/integration/admin-diagnose-command.test.mjs`.

**Interfaces:** `describeShape` (or a helper it calls) returns `{ status:'mismatch', message, difference }` where `difference: { missingColumns, extraColumns, changedColumns, missingChecks, extraChecks }`. The repair's `refusal(..., verdicts)` already carries `verdicts`; `difference` rides along untouched. `admin diagnose` JSON includes it; text names counts and a few names.

- [ ] Tokenizer/extractor: from a `CREATE TABLE` text, pull table-level `CHECK (...)` expressions by balanced-paren scan with quote awareness, normalized with `normalizeSchemaSql`. Test: a column named `check` with no table CHECK yields empty checks; a real `CHECK(...)` is extracted; a CHECK whose expression contains `)` inside a string is balanced correctly.
- [ ] Column diff from `pragma_table_xinfo` vs the reference, bounded to 32 names per list; `changedColumns` compares type/notnull/dflt/pk; test extra column, missing column, nullable `attempts`, added CHECK, removed CHECK each named.
- [ ] Attach `difference` only on `mismatch`; assert `match` and `known_legacy` carry no `difference` key and existing assertions still pass.
- [ ] No-leak test: seed a fixture row with a secret payload string; assert it appears nowhere in `--json` or text output.
- [ ] CLI text: one line per mismatch naming counts and up to 3 names; `--json` carries the full object. Keep exit-code behaviour unchanged (mismatch still exits 1).
- [ ] Mutation: drop the `json_valid`/quote guard in the extractor → the column-named-`check` fixture goes red; remove the bound → the 64-column fixture goes red.
- [ ] Run `node --test tests/integration/admin-repair-legacy-schema.test.mjs tests/integration/admin-diagnose-command.test.mjs` on Node 22.23.4 and 24.22.3. Commit.

### Task 2: Merge and re-gate

- [ ] Fast-forward into `main` after verifying ancestry; run the same two test files against the merged tree on Node 24.22.3 and the focused files on Node 22.23.4.
