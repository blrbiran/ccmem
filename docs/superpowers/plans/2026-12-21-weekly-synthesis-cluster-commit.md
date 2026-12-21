# Weekly Synthesis Cluster Commit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the daemon write a compatible weekly synthesis verdict without leaving half of a failed cluster in the memory store.

**Architecture:** Normalize selection and model output before a short synchronous cluster transaction. Reuse the existing save preparation, low-level insert and injection cache ranking. Keep the existing scheduler and historic stores unchanged.

**Tech Stack:** Node 22+, SQLite, the node:test integration harness.

**Spec:** `docs/superpowers/specs/2026-12-21-weekly-synthesis-cluster-commit-design.md` (including review disposition).

## Global Constraints

No scripted maintenance against the real store, no paid calls, and no schema migration to accept a rule. Scope to weekly synthesis and shared leaf helpers with identical defaults for other callers. Evidence before a fix; failures point to the actual insert or transaction boundary. Format file paths should be resolved through the worktree.

## Review Focus

- A non-consolidated effective type with valid source IDs remains writable on a strict legacy store without losing origin/audit evidence.
- A strict failure after a proposed merge leaves originals active and no inserted rows or merge audit for the cluster.
- An accepted unit is reversible and cache reflects the same rows as source eligibility after commit.
- A zero-effective-source output is a quality rejection; it cannot write an invalid consolidated row.
- A failed unit never masquerades as a complete lease. Do not promise exact replay until the later receipt task.

### Task 1: Strict-source contract and atomic write

**Files:** `tests/integration/weekly-synthesis-no-silent-truncation.test.mjs`, `scripts/daemon/tasks/weekly-synthesis.mjs`, `scripts/lib/cmd/save.mjs`, `scripts/lib/memory-row.mjs`, `scripts/lib/injection-cache.mjs`.

- [ ] Add a test with triggers equivalent to the old strict constraint for synthesized INSERT, paired with the real normal schema. Assert a rule has `parent_ids === null` and the stored source evidence; a consolidated output has `parent_ids === JSON.stringify(sourceIds)`. Use existing fake output, refuse any real provider. Add a second test with a forced error on synthesis insert just after a merge is proposed; assert the originals remain active, the merge audit is absent, and the weekly summary describes that failure. Run `node --test tests/integration/weekly-synthesis-no-silent-truncation.test.mjs`; observe the expected CHECK and partial mutation failures.
- [ ] Keep `prepareMemory` as the existing normalization for weekly input; use `sourceIds` for origin consensus separately from persisted `parentIds`, selecting parents only for effective `consolidated` (including security demotion). Preserve general save and replacement transactions. Prepare merges and synthesized entries outside the lock, revalidate shown rows in one transaction, write dedup lineage and synthesized rows without the per-row cache refresh, then refresh affected projections and write audits before commit. Report failed clusters and do not complete their lease. Positive dedup auditing and revert fixture remain unchanged.
- [ ] Re-run the focused file and adjacent weekly, trust, replacements, revert and injection-cache tests. Run the repository suite on the candidate. Review source eligibility, timestamp/provenance and transitive quote/prompt paths. Mutation checks use a separate clone and never edit the reviewed worktree. Commit feature and design/plan evidence separately after review.

### Task 2: Receipt-led retry (separate stage)

- [ ] Freeze a bounded list of shown cluster input IDs under the scheduler's owned lease and commit results/durable receipt together. Replace no committed cluster on retry; verify regrouped inputs and a crash before or after receipt. Document how stale inputs or a lost lease end the run and reach the scheduler. This task starts only once Task 1 remains an independently safe release; no promise to avoid an unrecorded paid call in a crashed attempt.
