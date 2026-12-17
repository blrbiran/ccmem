# Atomic save replacement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a current CLI replacement commit both memory effects or neither.

**Architecture:** Separate async preparation and sync persistence in `cmd/save.mjs`. The replacing branch owns one immediate transaction; the CLI reports auxiliary dedup errors separately from write status.

**Tech Stack:** Node 24, `node:sqlite`, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-17-save-replaces-atomicity-design.md`

## Global constraints

Only the current `save --replaces`, never an old-writer fence. No schema, v1/Orca wire, deployment, pin or provider change. CLI children use an isolated synthetic store and home; run with the private test runner on Node 24.

## Review focus

Lock acquisition after the embedding barrier; actual rather than requested scope; global and old project cache coverage; late rollback including audit targets; exit and stdout consistency when dedup or eligibility fails. Tests below exercise all five.

### Task 1: Make the current replacement one write

**Files:** `tests/integration/save-replaces-atomic.test.mjs`, `scripts/lib/cmd/save.mjs`, `scripts/lib/supersede.mjs`, `scripts/cli.mjs`.

**Interfaces:** Keep `insertMemory(db, options)` and `cmdSave(db, options)`; add private `prepareMemory(options)`, `writePreparedMemory(db, prepared, replaces = null)` and `checkReplacementTarget(db, id, newScope)`. Use `runInTransaction(db, synchronousWork)` and `supersedeInTxn(db, args)`. Optional `near_duplicate_warning` appears only for failed auxiliary reads after a committed replacement.

- [ ] Add CLI arms for guarded original correction and guarded project-cache UPSERT: exit 1, empty stdout, unchanged rows/cache/audits/links and real run-export. Clean v1 correction arm: commit, audit both IDs, export exactly unrelated and replacement. Project-to-global pinned arm: observe two cache keys each refreshed once, old pin 1 and new pin 0, old project cache cleared, both projects see new global.
- [ ] Add a Node child preload around the offline embedding stub to run the winning CLI while a second CLI is preparing. Winner exits 0 before the stub resumes; loser exits 64 with empty stdout and no row/cache/audit/link residue. Add a demoted project-vs-global refusal, a non-injectable expired replacement, active-mode maintenance control, and a dedup bad-LIMIT warning after successful commit.
- [ ] Run `sh scripts/run-tests.sh --test-reporter=spec tests/integration/save-replaces-atomic.test.mjs` with Node 24. Expect the unpatched write to leave residue and return incorrect error/output in affected arms; preserve the complete log.
- [ ] Reuse normalized row persistence for both save paths. Keep the existing preflight cheap; inside `runInTransaction` check again with effective scope, insert, supersede, audit, refresh cache once. Refuse non-injectable proposals without printing a provisional ID. Preserve Tier 1.5 at its existing prelude, outside the replacement transaction; the active-mode test requires a completed maintenance lease and a new row still visible. Catch failure only around optional dedup work for replacement and surface a warning in CLI without changing exit or stdout.
- [ ] Run the focused CLI and adjacent fact-supersession, dedup, correction, and quarantine files; then `npm test -- --test-concurrency=1 --test-reporter=dot` on Node 24. Read full captured logs; confirm no skips and report counts. Obtain independent code review, check the final diff, and commit only the isolated branch.
