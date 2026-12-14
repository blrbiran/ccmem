# Legacy Extraction Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the reason for CHECK schema drift and count the extraction compatibility marker correctly without rewriting stores.

**Architecture:** Read SQLite state as owned by current code. Classify the reserved legacy surrogate and expose a redacted difference kind with no repair admission change.

**Tech Stack:** Node 22/24, SQLite, node:test.

**Spec:** `docs/superpowers/specs/2026-12-15-legacy-extraction-diagnostics-design.md` with independent review disposition.

## Global Constraints

No live state, repair, migration, broad status change or DDL/value disclosure. Preserve existing bounded lookup and command contract except named diagnostic addition.

## Review Focus

A normal exception can collide with the complete surrogate; NULL failure rows still count; a default SQL expression or a quoted or `$CHECK` identifier is not a constraint; columns can match despite a real CHECK difference; comparison does not infer logical equivalence.

### Task 1: Represent legacy skip correctly

**Files:** `scripts/daemon/loop.mjs`, `scripts/lib/admin/daemon.mjs`, small shared `scripts/lib/extraction-skip.mjs`, `tests/unit/daemon-health.test.mjs`, existing daemon integration fixture if reachable.

- [ ] Seed an actual SQLite store through the health fixture: one exact legacy marker, one explicit skipped, one true NULL failure and one incomplete or case-different marker. Assert two skipped, two failed and the latest legitimate error. Prove a real task exception producing the exact marker retains genuine failure through the writer. Watch old code fail.
- [ ] Implement one shared prefix and suffix in `extraction-skip.mjs`; reserve by prefixing normal collision errors, classify by exact SQLite predicate, compare adjacent reason bound and handle NULL. Use for failure, last error, skipped, and the legacy fallback write. Keep broader cron diagnostics as documented.
- [ ] Verify `sh scripts/run-tests.sh tests/unit/daemon-health.test.mjs tests/integration/admin-daemon-command.test.mjs tests/integration/summarize-pending.test.mjs`, then independent mutations and the exact ccmem gate.

### Task 2: Redacted CHECK category

**Files:** `scripts/lib/admin/feedback-schema.mjs`, `scripts/cli.mjs`, `tests/integration/admin-migration-shape-details.test.mjs`.

- [ ] In the existing diagnostic integration test, expect `checkConstraintsDiffer:true` only when the CHECK list changes; add exact `Ruling:` near necessary assertions for intentional additive category. Add printed and JSON privacy negatives and non-CHECK decoy forms. Verify failure before product changes.
- [ ] Scan raw catalog SQL with SQLite token boundaries for comments, quoted spans, `$` and Unicode identifiers, and balanced `CHECK` at table body depth; compare full clause sequences internally. Only emit `checkConstraintsDiffer:true` for mismatched table with real changed CHECK token sequence, plus text diagnostic. Keep original `normalizeSchemaSql`/exact repair untouched.
- [ ] Verify `sh scripts/run-tests.sh tests/integration/admin-migration-shape-details.test.mjs tests/integration/repair-legacy-schema.test.mjs tests/integration/admin-diagnose-command.test.mjs`, then independent mutations and gate. Review and merge only qualified exact trees, retain all original reds.
