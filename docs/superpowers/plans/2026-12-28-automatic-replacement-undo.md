# Automatic replacement undo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An exact automatic replacement can be undone without reactivating conflicting versions or silently walking past a later decision.

**Architecture:** Add semantic evidence to the existing replacement audit and replay only the authorized inverse inside the existing revert transaction. Keep cache and pair changes atomic, and preserve existing manual, batch, and merge semantics.

**Tech Stack:** ESM, SQLite, node:test.

**Spec:** `docs/superpowers/specs/2026-12-28-automatic-replacement-undo-design.md` after independent review.

## Global Constraints

No schema migration, no production store access, no real providers, no second journal. No deletion. Existing automatic records without evidence are refused, not repaired. Project run-tests wrapper only; logs redirected and read in full. User authorized local integration after verification; parent performs integration and publication.

## Review Focus

Past original expiry even while the lifecycle sweep is delayed; matching fields after a newer replacement/undo; evidence needed by audit retention; transactional cache failure; project-to-global replacement and legacy manual receipt isolation.

### Task 1: Undo exactly one current automatic replacement

**Files:** `scripts/lib/{supersede,lifecycle,injection-cache}.mjs` (reuse existing lifecycle and cache helpers), `scripts/lib/cmd/revert.mjs`, `scripts/lib/cli/commands/memory.mjs`, `tests/integration/fact-supersession.test.mjs`, and a focused automatic revert test if preferable.

- [ ] Write RED using an isolated project and the real command path: after automatic A→B, stable/readable rows before `[B]` and after `[A]`; B still stored with content, archived, pair audit names both. Assertions fail on old `[A,B]` and `which stays` behavior. Add refusals for later edge/pinned/expired/missing receipt/inbound other predecessor and typed before/after equivalence for both rows and audit. Change only an observation and show it is not a reason to refuse. Inject a cache/audit failure and prove no change.
- [ ] Run `TMPDIR=/tmp sh scripts/run-tests.sh <file>` and read the behavior failures, not an import or environment failure.
- [ ] Implement a versioned digest helper shared by the automatic audit writer in `supersede.mjs` and guarded revert. Use indexed `(mem_id, audit_id)` membership before evaluating retained decisions, then one transaction that restores A, archives B through lifecycle, writes the pair receipt and rebuilds scopes. Reuse common injection eligibility, do not trust updated_at or add append-only content. Print a distinct success for automated undo. Manual audit/restore and existing exit code for unsupported remain.
- [ ] GREEN focused runner, integration suite (`npm test`), then independent patch review. Check old manual/weekly tests unchanged and later diagnostics properly described. Show a visible diff before feature-branch commit. Return the branch and verified receipts; no main merge or push from the worker.

### Execution correction (2026-12-29 · Orca session 865087 · ccmem base `2a91b48`)

Task 1 ruling: the shipped schema only has `audit_log_targets`'s primary key `(audit_id, mem_id)`. Keep the existing original-receipt lookup semantics. For the new later-decision guard, seek `audit_id > original`, filter membership of the pair on the covering key first and point-read only matching audit rows. No schema change, full audit-payload census, or arbitrary recency limit. Verify the range and rowid probes with `EXPLAIN QUERY PLAN`; the guard can still visit the entire target-key suffix for old receipts. The targeted and full project test runner remain required.
