# Recoverable disk deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An enrolled ccmem installation can resume an interrupted disk-only release or restore its recorded predecessor without losing the rollback edge.

**Architecture:** Resolve the real account/supervisor scope before effects. A private guard and its durable intent protect one reconciler shared by use, rollback and recovery. The same managed record binds the canonical store and verified release, rather than adding a second enrollment registry. Assemble all tasks in a candidate; no intermediate production merges.

**Tech Stack:** Node 22.23.4 and 24.22.3, `node:sqlite`, existing ccmem release manifest verifier and generated macOS launchd plist, private CLI and substitute supervisor fixtures.

**Spec:** `docs/superpowers/specs/2026-12-13-recoverable-deployment-design.md` §68–76 and the appended 2026-12-14 correction (`33fdd56a`). The legacy crash and SQLite primitive qualification passed; no product implementation is represented by this plan.

## Global Constraints

Study `scripts/lib/admin/release.mjs`, `release-inspect.mjs` and `daemon.mjs` before changing their entry points. `CCMEM_TEST_MODE=1` requires an explicit `CCMEM_RELEASE_SCOPE_DIR` and private route redirects in managed fixtures; production rejects that override. Never install, start, stop, reload or retarget a real service or modify a real store in qualification. Use 0700 directories and 0600 new metadata, preserve existing modes, no raw plist or config values in receipts/logs. In production derive the scope under the effective OS account's canonical home, `.claude/ccmem-deploy/com.ccmem.daemon/`, binding the effective UID and `gui/<uid>`; refuse linked metadata, a foreign scope, or unsupported supervisor/route arrangements. Only a guarded release enrollment or mutation may create the managed files; a crash before intent publication can leave a private temp but no routed effect. A managed record is the only enrollment; v1 remains readable for unenrolled deployments. Lifecycle guard is cooperative only. Enrolled restart refuses before effects; old-runtime exclusion, loaded runtime proof and #656 are later gates. No stage can claim full recovery until all three tasks pass together.

## Review Focus

Directory redirection and second-root aliases; real contract for the plist argv and immutable baseline; hard death around every durable publication; third-state disk and artifact changes; v1 behavior and unexpected routes that can mutate while a managed intent is pending.

---

### Task 1: Guard the deployment and bind its enrollment

**Files:** Create `scripts/lib/admin/release-coordination.mjs`; modify CLI dispatch and the cooperating release, daemon and install entry points; add `tests/integration/admin-release-recovery.test.mjs`.

**Interfaces:** `deploymentScope()` declares a fixed owning account/UID and service label with canonical metadata location. `withDeploymentGuard(scope, fn)` opens the dedicated, never-unlinked SQLite guard, takes `BEGIN EXCLUSIVE` without retrying beyond a named bound, and keeps it until the operation returns or the process dies. `readManagedDeployment(scope)` returns `null` or a strict record binding exact physical route and store, selected artifact and verified previous edge, or a refusal. Code consuming an already held guard receives its private operation scope, never takes a nested mutex.

- [ ] Add CLI-facing private fixtures for two data-root spellings that resolve the same deployment scope; expect `busy` for B while A holds it and a positive fresh acquire with the same active intent after SIGKILL. End every fake process the fixture created. Make a mismatched home/store/route fail before creating an enrollment or touching any links, files or global DB. Prove an unenrolled v1 deployment still works.
- [ ] Implement guarded scope resolution using effective OS account home (not caller `HOME`) for production and explicit approved private routes for test mode. Scope owns the managed record and active operation, and is the only enrollment target. Check eligible immutable A and B, owned generated plist, explicit routes, and existing compatible store via a physically read-only SQLite handle before enrollment. No launchd effect for enrollment. Name and refuse container-fallback, unsupported configured client routes, aliases or unknown third values.
- [ ] Guard legacy release use/rollback and daemon install/uninstall/start/stop/restart, the cooperating plist rewrite and Codex/OMP/pi install/uninstall dispatch before their first effect. In a managed scope initially refuse non-reconciliation mutations instead of rendering a new plist from the caller's checkout. Verify the hook/command container respawn branch cannot execute in the enrolled class (`tier15.mjs` and `maybeRespawnContainerFallback`); otherwise bound or reject the class before enrollment. Provide an affirmative no-work legacy fixture as well as a pending-intent refusal fixture. No changes to original unsupported field criteria without named authorization.

### Task 2: Durable single disk reconciler

**Files:** Create `scripts/lib/admin/release-reconcile.mjs`; modify `scripts/lib/admin/release.mjs` and `tests/integration/admin-release-recovery.test.mjs`.

**Interfaces:** `reconcileDiskDeployment(scope, request)` consumes `{ kind: "use", releaseId } | { kind: "rollback" } | { kind: "resume" | "restore", operationId }` and only reports verified disk facts. Its new intent and selection bytes are bounded and strictly typed. Stored route strings are equality witnesses; all paths used for I/O are independently re-derived.

- [ ] Before code, exercise the existing hard-cut CLI fixture and add after-image fixtures for durable intent, first plist write, first link write, selection commit and intent retirement. Before commit, a killed child must leave its old selection/rollback edge; after commit, retain the new selection and original edge. Explicit resume while selecting B twice must still allow rollback to A. Prove explicit restore before commit preserves A and exact original relative link text or absence.
- [ ] Implement one ordered disk writer from verified before/after values. File sync before rename; same-parent rename and parent sync, including verified after-image retry and retirement. Preserve modes and directory boundaries. Bind digests for both exact plist bytes and manifests using existing artifact verification. Do not include serialized file bytes or configuration values in the record. Once commit is durable, only verify and retire the old intent; never re-run selection as another `use`.
- [ ] Assert rejection with no routed bytes changed for a symlinked or oversize intent, different operation ID, stale receipt, malformed values, a third-party replacement and a changed/corrupt artifact between legs. Enrolled `--restart` must fail with zero supervisor calls and no intent. Preserve existing production behavior for unenrolled release operations pending managed qualification.

### Task 3: Wire actual CLI and qualify the complete lane

**Files:** `scripts/cli.mjs`, `scripts/lib/admin/release-inspect.mjs`, `docs/operations.md`, and both old and new admin release test files.

- [ ] Exercise actual `admin release use`, `rollback`, and `recover <operation-id> --resume|--restore` in independent subprocesses; fixed reason for missing/unknown operation, route mismatch and enrolled restart refusal. Do not treat an `inspect` result as proof of authorization. `inspect` reads known v1 and scoped managed selection records, and reports no loaded identity for the disk lane. Test no fixture reaches any real data/store/supervisor route.
- [ ] Run `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/admin-release-recovery.test.mjs tests/integration/admin-release-use.test.mjs tests/integration/admin-release-inspect.test.mjs` under both pinned Node versions with private overrides. Run `npm test -- --test-concurrency=2 --test-reporter=spec` in the private Node 24 clone, candidate and actual merged tree. Log statuses and any skipped tests. In separate clone mutations, omit early intent, omit directory sync at a named cut (install a fixture observer), skip the operation-ID check, and permit an enrolled lifecycle bypass; each must fail its own criterion. Check both restored diffs are 0 bytes.
- [ ] Obtain independent end-to-end review before any local merge. Only then publish one product change including enrollment, guards, disk reconcile/recover, and compatibility. Do not advance deployment or #656. A follow-up for loaded state must prove full actual argv/route, process birth/owner epoch/ready, drain, supervisor late-outcome exclusion, and real A→B→A and legacy-writer exclusion separately.
