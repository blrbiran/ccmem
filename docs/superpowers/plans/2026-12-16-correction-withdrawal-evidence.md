# Correction withdrawal evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove an ordered change can be reversed into a distinct current revision without rewriting history or the prior produced bundle.

**Architecture:** Extend the isolated lifecycle grammar and accepted identity ledger. Reuse the existing guarded SQLite write transaction and the real hook selection/CLI producer read ports.

**Tech Stack:** Node 22/24, node:sqlite, node:test, Orca TS producer in a synthetic fixture.

**Spec:** `docs/superpowers/specs/2026-12-16-correction-withdrawal-evidence-design.md`

## Global Constraints

- No production migrations, write paths, schema, default flags, Pi run or deployed data. Preserve existing fixtures.
- Tests use temporary roots. Apply retire, new revision, audit, cursor and receipt atomically.

## Review Focus

- C can restore B even when another fact was updated after B; no same text/hashes stand in for the new revision ID.
- A stale reversal or cross-fact reference leaves current rows and progress intact; a failed receipt leaves no effect.
- A replacement is the only reversible event. Invalid fields cannot enter through manually sealed JSONL.
- Replays and stale owners are checked before any effect; exact replay does not reactivate a retired value.
- Produce actual old and new CLI bundles, not an active host, model use or A2 dispatch claim.

### Task 1: Witness and implement the synthetic reversal

**Files:** `scripts/analysis/lifecycle-replica.mjs`, `scripts/analysis/lifecycle-fixture.mjs`, `tests/integration/lifecycle-reversal.test.mjs`, `scripts/acceptance/memory-consumer-pair.mjs`.

**Interfaces:** `encodeLifecycleRecords(records)` accepts one exact new shape `{kind:'revert',fact,previous}`. `consume({stream,from,through}, credential)` and `ccmem eval replay --bundle ... --json` otherwise keep their signatures. `lifecycle_identity` gains `kind` and `previous` solely within the replica.

- [ ] Add the reversal witness with sequence 1 A, 2 B, 3 X, 4 C, 5 revert 4. Assert only IDs for 3 and 5 remain active, 5 equals B exactly, and an exact replay does not change SQLite. Test delayed, wrong fact, non-replacement, wrong owner, invalid fields, and receipt rollback. For eval, expect both readers `[4]` then `[5]` and foreign `[]`.
- [ ] Run `TMPDIR=/tmp sh scripts/run-tests.sh --test-reporter=spec tests/integration/lifecycle-reversal.test.mjs`; expect existing grammar rejects the new event.
- [ ] Validate revert without caller content; fetch accepted lineage from the fixture ledger, require target replace and its previous same-fact historical row, use its content in the existing write and supersede path. Match stage expectations only to events that create revisions. Extend the real CLI pair with a private source revert and exact new ID; retain old produced object bytes and input DB checks.
- [ ] Rerun focused tests on Node 22 and 24. Run the existing real CLI pairing from Orca with `node --disable-warning=ExperimentalWarning --import tsx <ccmem>/scripts/acceptance/memory-consumer-pair.mjs <ccmem> <Orca>`. Expect positive reversal evidence for a distinct row, original producer outcomes unchanged.
- [ ] Commit the scoped change after git diff review. Run named clone mutations, independent candidate review and repository test gate before considering fast-forward. Publish no production activation claim.
