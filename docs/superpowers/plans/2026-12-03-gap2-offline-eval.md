# GAP 2 Offline Segmented FTS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add one opt-in synthetic paired replay that isolates the effect of segmented Chinese/mixed FTS AND queries.

**Architecture:** Validate named experiment inputs before selecting the existing replay loop; run both arms with the existing A config and frozen vectors. Pass an internal AND-query override only for Han cases in arm B, and write the named result to stdout without touching the old pool artifacts.

**Tech Stack:** Node ESM, `node:sqlite` with FTS5 trigram, `node:test`, `Intl.Segmenter`; no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-03-gap2-offline-eval-design.md` (the appended Independent review resolution takes precedence).

## Global Constraints

- Work only on `design/gap2-offline-eval` in its dedicated worktree; no rebase, merge, or push. Synthetic temporary inputs only; do not read the user's local bundle, database, config or transcripts. No paid run, provider load/embed, or judge process.
- Keep the legacy no-selector CLI stdout/output files, A/B behavior, tokenization, candidate floor, ranking, scope, fallback, production config, schema and defaults unchanged. No new persistent artifacts or label reader.
- Focused gate, from repo root: `CCMEM_TEST_MODE=1 node --experimental-sqlite --test tests/integration/eval-corpus-replay.test.mjs`. Capture and read the entire output. Test mutations one at a time in a `git clone --local` copy only; record command/commit and observed red, then confirm unmutated green.

## Review Focus

- A malformed named invocation of `build` or `judge` must fail without entering that handler (Task 1 CLI test).
- Bundle traversal, symlink escapes and a hard-linked DB must fail before scratch (Task 1 path test).
- A valid early case followed by a bad vector must not start retrieval (Task 1 preflight test).
- An empty B query and a one-character early return must not be merged into one execution path (Task 2 query test).
- Identical membership with reordered IDs is churn, not a relevance gain; an owner-session row is not pooled (Task 2 readout test).

---

### Task 1: Named replay admission and offline preflight

**Files:** `scripts/analysis/eval-corpus.mjs` (dispatch and root guard), `scripts/analysis/eval-corpus/replay.mjs` (bundle/scratch validation), `tests/integration/eval-corpus-replay.test.mjs` (synthetic CLI fixtures/tests).

**Interfaces:** Add `experiment` (optional exact string `gap2-segmented-and`) to `replayBundle({ bundleDir, manifest, cases, dataRoot, experiment })`. Keep its return type (paired row array); only named rows gain diagnostic fields in Task 2. Named dispatch must not call legacy `replay()`'s artifact writer.

- [ ] Add a synthetic current-schema fixture with matching hashed `snapshot.db`, `config.json`, `cases.jsonl`, a frozen manifest/signature/dimension, valid floor and k, and no expiring rows. Start the CLI in child processes with a fake home, isolated temporary roots and fail-on-call provider `load`/`embed` and judge guards. Snapshot no-selector stdout and `replay.jsonl` from the original code on that fixture before modifying dispatch; retain a below-floor row rescued only by OR as the discriminator.
- [ ] Add `gap2 rejects invalid selector and non-isolated inputs before scratch`: test missing/unknown/duplicate selectors (including the unsupported equals form) and wrong verbs, missing root, `.`/`..`, path escape, symlinked bundle/file, hard-linked file and a canonical alias of the synthetic inherited/default protected paths. Assert nonzero, zero stdout, unchanged inputs/artifacts and zero scratch opens. Test valid input with unrelated inherited data/config sentinels: neither is opened. Record and assert zero forbidden provider/judge invocations independently of CLI exit (a caught provider error is still a failure).
- [ ] Add `gap2 validates all inputs before A/B`: mismatch/absence of each required hash, ignored extra manifest keys, mismatched manifest/DB schema, non-trigram table or failed probe, missing/mismatched signature/dimension, invalid k/floor, malformed or duplicate IDs, malformed strings/vector, NaN/infinity, Float32 overflow/underflow-to-zero and an invalid final case. Assert refusal with no retrieval calls. Assert missing ICU fails instead of using legacy A twice (through a test-only runtime stub).
- [ ] Run the focused gate and observe new tests red. Implement named dispatch validation before any handler; use only explicit isolated roots, canonical component containment, per-file `lstat`/single-link checks, and reject actual protected paths without opening them. Capture inherited paths for denial checks only; clear their env overrides before scratch pinning. Use the existing private run directory/cleanup; do not change the no-selector route.
- [ ] Implement named-only preflight in `replayBundle`: fixed hash allowlist (including cases, checked before using them); canonical guarded file reads; compare manifest and on-disk schema to the branch's current version and probe the unmodified scratch copy with a bound `MATCH` in SQLite before the normal open. Resolve provider identity locally from scratch (never load/embed); compare signature, provider and manifest dimensions; validate finite floor, k and all cases/vectors as in the spec. Normalize validated case vectors once for reuse by both arms, without altering legacy rows. Name refusals using the eval error convention; publish success only once all pairs finish.
- [ ] Re-run the focused gate; prove each refusal test goes red by bypassing that exact guard in the clone, and prove the valid-run guard goes red when frozen vector forwarding is removed. Commit this task's code and tests only once the named experiment is fully wired by Task 2; do not publish an interim named result that runs the legacy pair.

### Task 2: Query-only B arm and readout

**Files:** `scripts/analysis/eval-corpus/replay.mjs` (query builder/arm mapping), `scripts/lib/retrieval.mjs` (internal option), `scripts/analysis/eval-corpus.mjs` (named-only serialization), `tests/integration/eval-corpus-replay.test.mjs` (SQL, relevance, serialization, regression).

**Interfaces:** Internal option `options.evalAndFtsQuery` (`string | undefined`); ignored for OR and without a frozen vector, nullish override in AND. Named replay rows add `bucket: 'han-eligible' | 'han-empty' | 'non-han'` and preserve existing `id/k/A/B/pathA/pathB/excluded/onlyA/onlyB`; retain `null` path for existing early return. Stdout adds experiment and arm names, the three input hashes, Node/ICU versions, rows and per-bucket counts (`noEligible`, paths, membership and order-only changes). No raw content or accuracy/timing verdict.

- [ ] Add `gap2 changes MATCH only`: instrument retrieval's actual SQLite `MATCH` statement bindings and IDs, excluding the schema probe. Pin `中华人民共和国，Apache，Go` → `"共和国" "apache"` on the fixture ICU; assert separated-term gold wins a slot, one-term distractor is not an FTS hit, both-term below-floor row is excluded and a wrong-project row stays out. Add duplicates, more than 20 eligible terms, a two-code-point supplementary-plane word and literal punctuation controls. Test that `evalAndFtsQuery` is ignored both in OR with a frozen vector and in ordinary AND without one (synthetic stub/cache only).
- [ ] Add `gap2 preserves fallback, early return and membership pool`: `你好世界` is B-empty with no B bound `MATCH` but still returns a fallback/vector result; `中` is B-empty with both paths `null`; non-Han keeps identical bound query/IDs. Check buckets and denominator, rank-only counting, and existing same-session exclusion. Assert stdout-only named result, unchanged bundle and legacy artifacts, and byte-exact no-selector baseline.
- [ ] Run the focused gate to observe red. Construct an `Intl.Segmenter('zh-Hans', { granularity: 'word' })` for named replay; detect Unicode Han on the same truncated retrieval text. Keep word-like segments of at least three code points, lowercase, dedupe, cap first 20 and quote literal terms. Map named A and B to the same existing A config, calculate B's override and bucket in replay, and hand B's override to retrieval. Implement the nullish option at the existing AND query selection, without disturbing the pre-query early return or shared fallback paths. Serialize the named result separately using the existing paired pool and keep the default writer unchanged.
- [ ] Run the focused gate. One mutation per change in a local clone: remove B routing; switch B to OR; remove each guard on override; use `||`; turn off B's floor; apply B to non-Han; keep short terms/use UTF-16 units; omit quoting, dedupe or cap; drop empty or early pairs; change bucket tallies; compare sorted ID sets for order-only; remove same-session exclusion; write a legacy artifact or change default routing. Require observed red for each, then unmutated green. If elapsed measurements are made, keep them separate as specified; no real-bundle comparison or claim of quality.
- [ ] Commit only scoped implementation/tests on the existing worktree branch. Handoff: exact verification commands, commit, failed/skipped gates or mutants, and synthetic-only/quality limitations. Do not merge, rebase or push.
