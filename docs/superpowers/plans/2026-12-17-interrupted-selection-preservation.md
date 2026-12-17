# Preserve interrupted legacy selection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Preserve legacy interruption evidence without pretending to resume or reverse an unverified operation.

**Architecture:** One fixed-leaf preflight is shared by v1 use and rollback; no new persistent state, mutation entry point or write authority. The existing release CLI presents only the two fixed refusals and actionable, read-only guidance.

**Tech Stack:** Node 22.23.4 and 24.22.3; real CLI and isolated disk fixtures.

**Spec:** `docs/superpowers/specs/2026-12-17-interrupted-selection-preservation-design.md` after independent review, base `5fe8a33`.

## Global Constraints

No real HOME, routing, store or supervisor. No change to the successful legacy path, runtime proof, concurrency boundaries or old writers. Mention this branch may stop a previously successful retry of benign-looking residue; do not give a command to clear it.

## Review Focus

Ambiguous cuts with all, some or none of the routed edits; unknown raw link target; older receipt with its own rollback edge; absent formal receipt and dangling pending leaf; non-`ENOENT` query failure and suppression of generic diagnosis.

### Task 1: Refuse an already-visible pending selection without effects

**Files:** Modify `tests/integration/admin-release-use.test.mjs`, `scripts/lib/admin/release.mjs` and the `admin release use`/`rollback` error path in `scripts/cli.mjs`.

**Interfaces:** A private helper observes the legacy `.next` leaf with `lstat`. It returns only for `ENOENT`; it throws fixed `release-selection-pending` or `release-selection-pending-unreadable` messages consumed by the current CLI. No change to exports or receipt format.

- [ ] Extend the existing private CLI fixture to preload a single real `rename` observer and SIGKILL its own child before/after the named rename. Assert selected and pending receipts, three routed surfaces, predecessor backups, and supervisor log independently at the cut. Expect ordinary first retries before/after plist and before commit, a third link after a cut, a second selection with an older formal receipt, and explicit rollback to refuse without changing the private world. Add dangling, exact `lstat` failure, and disk-only A→B→repeat B→A controls.
- [ ] Run the new tests via `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec --test-name-pattern='legacy interruption' tests/integration/admin-release-use.test.mjs` with Node 24. Expected: baseline fails interruption preservation while the clear-path control passes; inspect the full output.
- [ ] Implement the shared preflight before the formal receipt and any writes. Map only the two fixed refusal messages to scope-appropriate guidance instead of generic diagnosis. Leave all other errors unchanged.
- [ ] Run `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/admin-release-{command,inspect,use}.test.mjs` on both Node versions; and Node 24 `npm test -- --test-concurrency=1 --test-reporter=spec` in the private clone. Read exact counts and skips. In a disposable local clone disable the use and rollback checks independently and convert the non-absence check to `ENOENT`; expect the matching invariant to fail each time and both restored diffs to be zero bytes.
- [ ] Independently review the candidate, show the diff, verify `git diff --check`, then commit only in the private candidate branch. No merge, push or deployment.
