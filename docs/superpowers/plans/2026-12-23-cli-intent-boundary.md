# CLI intent boundary and result rendering implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Validate affected ccmem command arguments/input before store side effects, apply one scope/pagination model to both list renderers, reject invalid import/write/mode/release/audit inputs, and return truthful structured output for diagnose and release reads.

**Architecture:** Use a small pure intent/validation helper for the affected command families and existing Node parsing. Keep explicit per-command contracts and shared result renders; do not rewrite unrelated commands. Split import validation from its writing step and reuse existing memory preparation/write invariants. Preserve current legacy exports and Orca current-for-run contracts.

**Tech Stack:** Node ESM, SQLite CLI, existing ccmem test harness.

**Spec:** `docs/superpowers/specs/2026-12-22-cli-intent-boundary-design.md`, including Independent review disposition (2026-12-23).

## Global Constraints

- No schema migration, format/version bump, production data writes, provider calls or external installation.
- Validation from argv/input occurs before database creation or writer effects; state-dependent validation uses read-only access before writes. Empty missing-root import creates nothing. Ordinary export with omitted scope stays all rows.
- Diagnostic lists reject scope and offset; JSON list retains v1 fields/no `origin_agent`/no text maintenance; Orca current-for-run exports and their row checks remain unchanged.
- Release verify mismatch report keeps exit 1 and report payload. Keep valid v0.6/v0.7 import compatibility and row-level failures.
- All tests use isolated redirected data roots; never read the live ~/.claude/ccmem database.

## Review Focus

- Missing data root must not become an empty DB on invalid or no-op commands.
- Read-only replacement checks must happen before Tier 1.5 maintenance and again at the transaction guard.
- Text vs JSON must share the same default and explicit list scope; diagnostics must not silently ignore scope/offset.
- Release verification's nonzero exit is a report, not the same outcome as an argument/load error.
- JSON no-data diagnostics must be distinguishable from all-zero populated diagnostics.

### Task 1: Command intent and strict argv entrypoints

**Files:** `scripts/cli.mjs` (affected branches and option parsing), optional focused parser module under `scripts/lib/`; tests under `tests/unit` or `tests/integration` using `tests/` isolation helpers.

- [ ] Parse explicit scope, limit, offset, days, mode, audit ID and admin-release options before `getDb` or mutations. Reject missing/unknown/surplus values with exit 64 and a named stderr message. Preserve Orca current-for-run exact branches and existing legacy no-scope `export`.
- [ ] Add CLI/argv regression tests proving each rejection returns the expected code, does not create a database or modify an existing store's bytes/journal mode, and does not create a release directory. Keep existing valid success fixtures.
- [ ] Run focused tests for RED and GREEN evidence; add an independent regression proof by removing one parser guard in an isolated copy.

### Task 2: Ordinary list visibility and pagination

**Files:** `scripts/cli.mjs`, `scripts/lib/cmd/list.mjs`, relevant list integration/unit tests (including JSON and Orca read fallback tests).

- [ ] Resolve list visibility once for text and JSON: default `project` (global + current project), explicit `project|global|all`; preserve ordinary query semantics, and refuse incompatible query scope. Use existing `cmdListJson` v1 shape, no `origin_agent`, no text Tier 1.5 maintenance.
- [ ] Keep `--quarantined`/`--never-injected` as existing cross-project diagnostics and reject explicit scope/offset before opening the store. Implement supported text pagination without changing JSON pagination or result shape.
- [ ] Test fixture rows across projects in both modes, default scope, all explicit scopes, query, paging, diagnostic rejection. Assert matching IDs/order and unchanged JSON schema.

### Task 3: Import and common write validation

**Files:** `scripts/lib/cmd/import.mjs`, `scripts/cli.mjs`, `scripts/lib/cmd/save.mjs` or existing shared validation utility; save/import/dedup tests.

- [ ] Split import document read/validate from the existing write step and reuse one insertion rule. Validate docs before effect: v0.6 and v0.7 object exports with memories array and valid row objects; reject unknown/missing versions and malformed docs 64/no writes. Empty array is successful no-op without creating missing root. Preserve existing per-row business failures.
- [ ] Validate non-empty Unicode-trimmed content in shared preparation and before CLI `getDb`; preserve non-empty content bytes. Check a missing/ineligible replacement read-only before Tier 1.5 maintenance and keep the transaction recheck.
- [ ] Add v0.6/v0.7 and no-version/malformed/shape/empty tests, missing-root and existing-store no-write/journal tests, row-level failure counts, and replacement guard tests. Keep existing internal callers working and provide valid version in the legacy dedup fixture if required.

### Task 4: Mode and audit behavior

**Files:** `scripts/cli.mjs`, `scripts/lib/cmd/mode.mjs`, `scripts/lib/mode.mjs`, `scripts/lib/cmd/audit.mjs`, focused unit/integration tests.

- [ ] Validate `mode [active|shadow|off]`, reject extra args, and enforce the same allowed-set in the library setter. Preserve query/success output and DB write only for valid set.
- [ ] Make `audit show` accept exactly one positive safe integer ID and optional `--json`, preserve row JSON; missing/invalid/unknown IDs return named non-zero error without `undefined`, checked before open for argv errors. Test both modes and no accidental DB creation.

### Task 5: Diagnostic and release rendering

**Files:** `scripts/cli.mjs`, `scripts/lib/admin/diagnose.mjs`, `scripts/lib/admin/release.mjs`, corresponding diagnose/release tests.

- [ ] Compute feedback/cost results once and render text or JSON; JSON supports populated and no-data discriminated shapes so no-data isn't all zeros. Keep valid default/`--days` behavior and reject invalid days/args before effects.
- [ ] Reuse existing release JSON error envelope for input/load failures where specified; preserve `show --verify --json` mismatched report bytes/fields and exit 1. Validate build/use/rollback input before build or activation effects. Update help/docs with implemented flags and modes.
- [ ] Test populated/no-data/error JSON parseability and text output, strict unknown args with no build directory, verify mismatch shape, and release use/rollback rejection pre-effect.

### Task 6: Reviews, gates, and local integration

- [ ] Give each independent task diff to the repository-required review; fix findings and re-test. Run the project build and required test gate, capture full logs and exit statuses. Check no live-root writes and no unrelated files. Fast-forward locally only after all evidence is green. Final push remains for the complete session check.
