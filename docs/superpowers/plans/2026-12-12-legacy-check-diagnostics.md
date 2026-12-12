# Legacy CHECK diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Explain the tested known legacy constraints in ccmem's migration diagnostics without modifying the store.

**Architecture:** The existing schema diagnostic compares both exact normalized table definitions with a single shipped in-memory reference and a narrow fixed legacy catalogue. The requested migrations view gives known causes rather than mistaking them for a normal upgrade, while leaving the existing data-path fallbacks in place.

**Tech Stack:** JavaScript ESM, `node:sqlite`, `node --test` under `scripts/run-tests.sh`.

**Spec:** `docs/superpowers/specs/2026-12-12-legacy-feedback-check-diagnostics-design.md`; its independent-review disposition §9 takes precedence.

## Global Constraints

- Nothing in the original ccmem checkout, no Qoder hook execution or overrides; deliver a reviewed, application-ready patch from this scratch clone only. Original repo integration is explicitly pending.
- No data migrations/repair, live DB/config, daemon, real Claude or other providers. Use `TMPDIR=/tmp env -u CCMEM_CONFIG_PATH -u CCMEM_CLAUDE_P_COMMAND -u ANTHROPIC_API_KEY -u OPENAI_API_KEY sh scripts/run-tests.sh …` for focused tests and the analogous `npm test -- --test-concurrency=2` for the gate.
- Pending comparison is `not_checked`, known/mismatch exit 1; healthy and pending exit 0. Keep quoted bytes, normalize only SQLite whitespace between tokens, no substring matches. Add `tasks_schema` only under `--migrations`.
- A new criterion must be seen red on the behavior before changing the product; mutations only in a separate local clone, restore-verify bytes. We have approval to narrow the existing #635 legacy status assertion; keep its byte and error-isolation checks and annotate the ruling next to the status assertion (Orca session `1c853cf1`).

## Review Focus

- A visually similar identifier with U+00A0 is a different schema; must stay unknown.
- Data in a pending store cannot establish the correct expected DDL; exact legacy constraints must still be `not_checked` with a version behind.
- A current-version table missing a queried column (or entirely missing) produces a diagnosed mismatch, not early generic stack or false count.
- Unrelated constraints and nullable `attempts` aren't the catalogue; both healthy results and two separate legacy witnesses must be non-vacuous.
- Standard and pending reads do not change database bytes, and unknown drift cannot be waved through by adding one known constraint.

### Task 1: Classify legacy constraints through the existing CLI

**Files:** `scripts/lib/admin/feedback-schema.mjs`, `scripts/lib/admin/diagnose.mjs`, `scripts/cli.mjs`, `tests/integration/judgment-write-schema-drift-635.test.mjs` (and the existing pending diagnostics tests if necessary).

**Interfaces:** One `describeMigrationSchemas(db)` supplies `memory_feedback_schema` and `tasks_schema` when explicitly requested. Its fields carry `{status:'match'|'not_checked'|'known_legacy'|'mismatch', message?:string}`. Preserve `memory_feedback_schema`'s non-migrations shape. `--migrations --json` remains one JSON object; normal diagnostic text retains `ccmem:` messages.

- [ ] Add cases using synthetic tables and current schema sentinels: legacy feedback alone and legacy tasks alone return `known_legacy` with exit 1 and named plain-text consequence; configured healthy store returns `match` and exit 0 on both. The extra-CHECK, nullable `attempts`, and NBSP-column specimens return `mismatch`, not `known_legacy`; both missing tasks table and missing `error_excerpt` still produce normal JSON `tasks_schema.status` and `extraction_timeouts_24h: null`. Pending on an exactly known catalogue DDL returns `not_checked` and exit 0. Compare fixture DB bytes before/after. Retain prior normal behavior and test no new ordinary `--json` key.
- [ ] Run the focused test file first, verify legacy cases fail on absent status/field and mismatch-handling before implementation.
- [ ] Implement exact fixture-backed catalogue: feedback design-doc plus 024-agent shape only, tasks shipped columns plus the archived status constraint. Compare one memory reference, first reject version mismatch, then compare shipped, known, unknown. Read partial schema without querying missing columns from the `--migrations` path. Restrict dropped whitespace to the explicit SQLite set; no change to mutation DDL or tests' runtime database permissions.
- [ ] Run focused files green. In a distinct local clone change the exact match to legacy CHECK-substring and independently remove the tasks-only exit branch, move catalogue before version gate, restore JS Unicode-whitespace normalization, or make timeout counting unconditional: each changed property needs its own red observation with the same final tests. Restore and verify both diffs. Where a mutant does not compile or is masked, do not claim it was witnessed.
- [ ] Run isolated `npm test -- --test-concurrency=2`. Record full logs plus exact return status and pass/skip counts. Show diff, create stable `git diff --binary` patch (including spec/plan), leave it uncommitted in this clone for independent review and human-side integration; no original checkout writes and no hook bypass.
