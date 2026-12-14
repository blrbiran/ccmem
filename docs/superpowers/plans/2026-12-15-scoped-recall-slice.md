# Scoped Recall Slice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep a qualified exact recall independent of weaker cues, and qualify a visible-scope-only access path for bounded exceptional work.

**Architecture:** Reuse one `selectApplicableMemories` implementation, one read savepoint, one eligibility/scoring routine and one lazy bounded enumeration per query. The scope seek is additive and rollout-safe only after both mixed schema directions are witnessed; the exact fix has its own gate.

**Tech Stack:** Node 22 and 24, `node:sqlite`, FTS5, node:test, real CLI on synthetic stores.

**Spec:** `docs/superpowers/specs/2026-12-15-scoped-recall-and-correction-slice-design.md` A and independent review. B uses the authority-and-delivery plan Task 1; C retains the existing #686 and #656 gates, not a new mutator plan.

## Global Constraints

Existing defaults and `orca-task-memory-v1` wire shape unchanged, no new provider or production store effects, 4,096 raw + one sentinel and 256 eligible max, no weakening `unavailable`. Work in private roots on both supported Node versions. Preserve old criteria; if a product policy intrinsically changes one, hold that policy on a separate qualification branch until the criterion is reconciled. All changed code must be reviewed before merge.

## Review Focus

Exact match vs overwhelming weaker cues; exact miss vs incomplete pool; readable FTS missing maintenance; two individually bounded seeks overflowing the aggregate; wrong same-name index and mixed binaries/schema in both directions; existing default behavior.

### Task 1: Authoritative exact tier without a migration

**Files:** Modify `scripts/lib/retrieval.mjs`, `scripts/lib/db.mjs` only if canonical maintenance metadata is needed there; extend `tests/integration/applicable-memory.test.mjs`.

**Interfaces:** `selectApplicableMemories(db,{projectKey,identifiers,words,forRun,asOf})` retains list/null. `[exact hit]` returns only exact rows; `[]` after the exact pass means try ordinary terms; `null` means refuse. `cmdTaskMemoryExport` and TUI do not change interface.

- [ ] Add real CLI red witnesses: exact id plus `部署 回滚` with 4,096 foreign rows returns exactly the known id; exact with a qualified ordinary contender excludes the contender; a suffix-only exact decoy does not block a well-evidenced ordinary result; missing canonical maintenance trigger refuses with no result. Keep a truly saturated exact arm and a no-identifier short-only refusal. Run `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/applicable-memory.test.mjs` before product edits; record exact failures.
- [ ] Extract private pool eligibility and scoring functions or closures within the existing savepoint. First search only exact via trigram; use exact literal precompiled boundaries and rank the complete qualified set only. In an ordinary pass search only long words or use complete enumeration for two short terms. Support saturation using one shared lazy enumeration closure. Return metadata only for the final bounded IDs. Check the FTS maintenance definitions inside the snapshot with the existing catalog helper; keep failure handling at existing consumers.
- [ ] Run applicable, replay and run-memory-export files under both Node versions. Clone mutations disable exact precedence, skip exact ambiguity refusal or skip maintenance verification; each gives the expected assertion failure and restored working/index diffs have zero bytes. Then candidate and exact merged gates if independently reviewed.

### Task 2: Visible-scope access path

**Files:** Qualification of `scripts/migrations/025_recall_scope_index.sql`, enumeration closure in `scripts/lib/retrieval.mjs`, and new focused SQLite/migration fixtures on a separate candidate branch. No rollout if the migration-induced hook freeze remains unresolved.

**Interfaces:** `idx_memories_recall_scope ON memories(scope, project_key)` canonical DDL. At most two `INDEXED BY` covering seeks scoped by `scope = ? AND project_key IS ?` with limits `4097` then `4097 - globalCount`. The second never runs after a sentinel. If absent/noncanonical, use the legacy physical probe, without changing binary compatibility.

- [ ] Exercise synthetic CLI short-only plus 4,096 foreign rows, saturated foreign exact FTS, visible 4,096 (mostly expired) vs visible 4,097 split between scopes, wrong-key same-name index, actual no-index old schema. Keep existing historical physical overflow under the no-index read and do not mislabel visible overflow as physical overflow.
- [ ] Qualify non-idempotent index creation in the standard transaction and canonical main-schema check; a same-name wrong definition must not choose the indexed path or silently migrate. Verify actual covering SEARCH for both binds under Node 22/24, plus eligibility/body keyed reads. Use same read snapshot and raw memo.
- [ ] Qualify new read on untouched v24 (frozen hooks and usable ranked read), old binary read/write on v25 copy, and conflict refusal without metadata advance. Real linked-runtime readiness is independent; do not activate. Hold Task 2 on a separate candidate if any migration, criterion or rollout gate is incomplete.
- [ ] Run relevant tests and candidate gate. Mutation failures for missing scope predicate and combined cap, no-score-before-qualification, wrong index. Independent review then, only when qualified, fast-forward and repeat exact merged gate.

### Task 3: Delivery and correction qualification

**Files:** use `2026-12-15-memory-authority-and-delivery.md` Task 1 and the existing #686 disk-only plan. Store evidence in private synthetic roots.

- [ ] Run containment positive and negative controls before any real host. On failure retain exact stage/reason; do not send credentials to the fixture or relax confinement. Test correct next request only where qualification passes; paid evidence is separate. #686 disk recovery does not establish writer exclusion. Extend a correction witness only if it answers a new gate rather than creating a second implementation.
- [ ] Write qualified and unqualified results to the three handoffs. Preserve production layout, old paths and evidence until explicitly retired with a valid gate.
