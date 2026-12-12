# No-Clobber Release Publication Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans and test-driven-development. Steps use checkbox syntax.

**Goal:** Publish complete immutable release IDs and reject a bad snapshot before activation.

**Architecture:** A claim and sibling stage are private to the builder. A single shared metadata parser and exact-tree verifier serve staging, diagnostic verification, and the existing activation preflight.

**Tech Stack:** Node.js fs and node:test; no native helper or new dependency.

**Spec:** `docs/superpowers/specs/2026-12-11-release-publication-design.md` (the correction controls).

**Run:** `sh scripts/run-tests.sh tests/integration/admin-release-command.test.mjs tests/integration/admin-release-use.test.mjs` from this worktree. No commit, merge, push, live installation, daemon, or data.

## Task 1: Red criteria

- [x] Correct the two synthetic source fixtures: create all allowlisted entries, with `hooks/hooks.json`, lockfile, and executable `bin/ccmem`. Use explicit overrides for all activation surfaces.
- [x] In `tests/integration/admin-release-command.test.mjs`, assert occupied file, empty and incomplete directory and dangling symlink are never changed; same-ID builds yield one winner, with no listed staging or claims. Assert stale claims are retained, a source failure does not publish, and unsafe release roots refuse.
- [x] Assert missing, extra, corrupt, symlinked and hard-linked payloads fail. Reject duplicate keys, non-map manifests and unsafe paths. Assert a writer-generated v1 passes. In `tests/integration/admin-release-use.test.mjs`, prove an unlisted file aborts before touching the installed surfaces, state or fake launchctl.
- [x] Run the scoped runner, observe new tests fail for the expected reasons.

## Task 2: Shared verifier and publisher

- [x] In `scripts/lib/admin/release.mjs`, constrain `readBuild(id)` to safe final IDs and metadata and make `verifyRelease(dir, info)` compare the actual and expected file sets, types and hashes. Verify required runtime paths and bin execute mode. Keep switch/rollback untouched.
- [x] Change `cmdAdminReleaseBuild` to exclusive claim, copy and validate owner-only staging, `lstat` then single `rename`, and cleanup its own paths only. Return an optional cleanup warning once published; emit it on stderr in the `release build` CLI branch. Hide reserved claims/stages. Test a post-rename claim cleanup failure without adding production fault-injection hooks.
- [x] Re-run the scoped runner and inspect the full result; run `git diff --check` and confirm only the planned paths changed. Keep the branch and working changes for independent review.

## Observed evidence · 2026-12-12

Run `#685 / docs/685-release-publication-20261211`, from ccmem `fa7d2f725fb374db61fdc3041d432b45f7dc182a`, macOS, Node `v24.13.0` selected by the runner. The focused re-review requested a local commit of these bytes, not a merge or push. Logs below are private to this worktree under ignored `node_modules/.cache/ccmem-685/` and are not committed.

| Check | Command | Observed result and log |
|---|---|---|
| Actual v1 writer modes | `sh scripts/run-tests.sh node_modules/.cache/ccmem-685/legacy-probe.hHllIp/legacy-modes.test.mjs` (writer and paths module extracted from `fa7d2f7` via `git show`) | Under umask `022`, freshly created ancestor/data/releases/snapshot were `0700`; in an existing `0755` ancestor/data/releases tree, those modes were retained and the snapshot was `0700`. `legacy-modes.log`. |
| Release criteria and actual v1 round-trip | `sh scripts/run-tests.sh tests/integration/admin-release-command.test.mjs tests/integration/admin-release-use.test.mjs node_modules/.cache/ccmem-685/legacy-probe.hHllIp/legacy-new-reader.test.mjs` | 43 pass, 0 skipped. `legacy-green.log`. Before the read-mode correction, the new `0755` fixture failed with `release-root-unsafe` (`legacy-red.log`, same two integration files without the probe). |
| Branch witnesses | In an ordinary `git clone --local`, apply the candidate diff and, one mutation at a time, run `sh scripts/run-tests.sh --test-name-pattern='<witness>' tests/integration/admin-release-command.test.mjs` | 8 mutations failed as intended: required hook/plugin paths, owner, write mode, read mode, occupied cleanup, late destination, duplicate metadata keys, and payload config digest. Full outputs and matching before/after patches in `mutations.odNEkt/`. |
| Full suite | `npm test` with a clean environment, private `HOME`, blocked installed `ccmem`/`launchctl`, and `NODE_OPTIONS=--test-reporter=dot` | Exit 1. The runner reported LLM failover A10: expected `[claude, codex]`, observed `[codex]`. **Not a green gate.** `full.log`. |
| A10 reruns, not a gate | `sh scripts/run-tests.sh '--test-name-pattern=^A10:' tests/integration/llm-failover.test.mjs` under the same private environment, on the candidate and a pristine `fa7d2f7` `git clone --local` | Both exit 1 with the same assertion. `failover-candidate-rerun.log` and `failover-baseline-rerun.log`. |

Review delta: `legacy-review-fix.diff` in the same scratch directory. The shared verifier's required-file witnesses do not independently pin deletion of the builder's earlier required-file rejection; that separate branch witness is deferred. Reading from an owned `0755` root does not grant publication access, and a fallback row from `list` is not a verification result; `show --verify` is the explicit diagnostic. No change to either behavior in this review close-out. A10 is outside #685; wait for the combined gate before considering integration.
