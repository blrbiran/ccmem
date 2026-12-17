# Legacy release selection retry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A fresh `use B` after a completed v1 disk selection keeps the original A rollback edge, including when the first CLI never returned.

**Architecture:** Re-derive the same three routes and compare the actual disk after-image before treating `use B` as confirmation. Reuse the v1 rollback's metadata and reachability checks; no mutation or new metadata on confirmation. An explicit reload is a separate requested effect, not evidence about running identity.

**Tech Stack:** Node 22.23.4 and 24.22.3, real CLI subprocesses, substitute supervisor, isolated filesystem fixtures.

**Spec:** `docs/superpowers/specs/2026-12-13-recoverable-deployment-design.md`, 2026-12-17 correction; base `d513e69`, independent review before this plan.

## Global Constraints

No service, production data root, real install or model. Preserve v1 compatibility for qualified receipts. No assumption of recovery before selection commit, operator exclusion, durable directory sync, supervisor activation, or #656 readiness.

## Review Focus

A valid same-ID receipt can coexist with an edited plist (including its data route), different or dangling links, an unusable previous edge, a `.next` file, or a failed explicit bootstrap. Each must leave state and routes unchanged; a bootstrapping failure may have affected the substitute supervisor only.

### Task 1: Confirm legacy selection without republishing it

**Files:** Modify `tests/integration/admin-release-use.test.mjs`, `scripts/lib/admin/release.mjs`, `scripts/cli.mjs`; share the bounded regular-file reader with `scripts/lib/admin/release-inspect.mjs`.

- [ ] In the CLI fixture, select real fixture release A, cut the `use B --restart` child after private bootstrap readback, and verify killed-child exit, then a fresh `use B` and `rollback` independently preserve the original receipt and restore A. Add pending residue, link/route mismatch, same-main plist data-root drift, broken rollback material, unsafe receipt, and explicit reload success/failure checks. Distinguish an ordinary retry from an explicit second reload; no affirmative runtime report.
- [ ] Run the fixture with Node 24; expect the post-cut replay to change the receipt/inventory and the rollback endpoint.
- [ ] Implement the bounded v1 read and fixed refusal categories. Verify existing route/rollback evidence and retained disk after-image before returning `alreadySelected: true`, with `restarted` only denoting a completed requested supervisor call on this branch. On retry of `--restart`, pass no historical compensation path. Keep first-switch and rollback behavior otherwise.
- [ ] Run the release use/command/inspect files with `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec` on both pinned Nodes. Verify the new criteria fail when disabling their guard in a disposable copy, independent code review, and `git diff --check`. Run the same-tree Node 24 `npm test -- --test-concurrency=2 --test-reporter=spec`; capture exact results and any skipped scopes, then commit locally without pushing or deploying.
