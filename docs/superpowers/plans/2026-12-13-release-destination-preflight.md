# Release destination preflight implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reject predictable `release use` and `release rollback` destination failures before they can change the installed routes or publish backup and selection state.

**Architecture:** One local preflight for the existing three routes, shared by the two verbs. For rollback a v1 receipt is a claim to compare with independently derived paths. It must not supply a route or backup I/O path. Existing compensation for late errors remains.

**Tech Stack:** Node.js built-ins, ccmem admin CLI, isolated fake supervisor tests.

**Spec:** `docs/superpowers/specs/2026-12-13-recoverable-deployment-design.md`, immediate product slice and review clarifications only.

## Global constraints

Use ccmem's local rules. No real user store, hook, daemon, launchctl, credentials, third-party routes, or pending-intent/activation logic. Keep existing successful v1 absolute receipt and CLI behavior. No main changes or push by the implementer. Specify permissions independently for new test fixtures.

## Review focus

- Both directions check all destinations before the first write; a late error is still a late error, not a fence.
- An eligible rollback preserves relative target bytes and can restore an absent plist under its still-present parent.
- v1 time and independently computed backup root identify exactly one backup. Do not follow an aliased backup directory or leaf.
- Non-symlink link leaves and symlink plist leaves are refused rather than replaced.
- A mismatched receipt fails before asking whether the named backup exists.

### Task 1: Private CLI preflight with v1 compatibility

**Files:** `scripts/lib/admin/release.mjs`, `tests/integration/admin-release-use.test.mjs`; an additive new test file is acceptable to isolate fixture state.

- [x] Add CLI tests with a valid A and B and fake launchctl. For use, missing/non-directory or non-writable link parents leave the original plist, backup directory, selection/`.next`, both links and supervisor log unchanged. For rollback, create valid v1 with use; assert same when the prior destination is inadmissible. Test a cross-route receipt with a missing backup, symlink backup or backup-root alias, regular file at a link destination, and symlink or non-writable existing plist. Assert the intended refusal rather than one from downstream code. Confirm old relative link and lost-plist restoration works, preserving literal link bytes.
- [x] On baseline `TMPDIR=/tmp sh scripts/run-tests.sh tests/integration/admin-release-use.test.mjs tests/integration/admin-release-command.test.mjs`; observe relevant tests fail before implementation. Permissions must be real for the non-root fixture; report the environment explicitly.
- [x] Implement `releaseRoutes()` returning `{plugin, bin, plist}` from existing path functions and `assertRedirected`, checking absolute paths and eligible parents. `preflightReleaseRoutes(routes, { rollback })` should check W_OK|X_OK and regular/symlink/missing rules as in the approved clarification. For regular use plist readable is sufficient as rename replaces it; rollback copies into the leaf and needs it writable when present. No state, backups or supervisor calls here. Preserve named existing `release-plist-missing`, `release-plist-symlink`, `release-link-not-symlink` where applicable.
- [x] In rollback compare v1 named destinations to the rederived routes before checking the backup. `rollbackBackupPath(state)` validates exact canonical `at` and compares the expected `<dataRoot>/release-backups/<Date.parse(at)>.plist` against `state.previous.plist.backup`. Use a regular non-symlink backup directory and leaf and check readable. Maintain legacy `release-backup-missing` for absent validated backup, fixed `release-rollback-route-mismatch` for non-matching routes; do not include untrusted fields in new errors. Resolve relative previous targets from the link's parent for existence checks, then restore the original link text. Review any test or legacy error semantic adjustment explicitly.
- [x] Re-run the focused gate above and the affected ccmem gate appropriate to this repository. Show named mutation witnesses in a disposable local clone and zero diff bytes after restoration. Return evidence, an independent code review or its pending status, and commit references for integration. This does not certify loaded runtime or recovery.

## Qualification record · 2026-12-13

#686 isolated candidate, branch `docs/686-recoverable-deployment-20261213`, ccmem base `78231d70e627575527ba4da2c917fab430b5206b`. Reviewed production/test patch (`git diff --binary HEAD -- scripts/lib/admin/release.mjs tests/integration/admin-release-use.test.mjs`) SHA-256 `02721bef663ba9c0e684416bd8f1faff3d5411b670494b4a8c87c4f1fefdee43`. Local, unfiltered logs are under this checkout's ignored `.superpowers/sdd/2026-12-13-release-destination-preflight/`.

- RED: the plan's two-file runner invocation on base plus new criteria, with Node 24.22.3 and real non-root uid 501 (`focused-red-v2.log`), exited 1 (17 failures, 0 skipped). The hard-link alias criterion was separately red (`alias-red.log`).
- Focused: `TMPDIR=/tmp sh scripts/run-tests.sh tests/integration/admin-release-use.test.mjs tests/integration/admin-release-command.test.mjs tests/integration/admin-release-inspect.test.mjs` with `CCMEM_INSTALL_NODE_PATH` pinned independently to Node 24.22.3 and 22.23.4: both exit 0, 107 passed / 0 skipped (`focused-*-reviewed.log`).
- Full: `npm test -- --test-concurrency=2` on Node 24.22.3 under a clean environment and private HOME/data root, with a deny stub for system launchctl. Exit 0, 1,826 passed / 0 skipped (`full24-reviewed.log`, `full24-reviewed-spec.log`).
- Isolated `git clone --local` guard mutations: 18 named parent/leaf/permission/receipt/backup checks turned red in `mutations-g3fb0jiw/`. The relative-target lexical-fold mutation first survived because both fixture resolutions existed; a corrected fixture killed it (`target-mutation-ra2xgqp5/`). The trailing-separator removal also turned red (`review-mutation-1yqk1lpz/`). Both latter checks returned green with the production code restored; unstaged and staged diff byte counts were `[0, 0]` after reversing the candidate patch in each disposable clone.
- Independent code review of the initial candidate: approved with two MEDIUM findings and one LOW. Fixed the effectful trailing-separator case with a red-before-fix CLI witness (`trailing-red.log`), and strengthened permission fixtures to read back contents after restoring their modes. Deferred sticky-bit/foreign-owner rename authorization: the scoped W_OK/X_OK check is not a check for every filesystem policy, and a sticky directory can still fail late, potentially after rollback changes another route. No recovery claim.

This completes only three-route destination preflight. Intent/enrollment, supervisor identity and writer exclusion before #656 remain unqualified.
