# Applicable memory selection implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Qualify shared, conservative current memory selection for normal TUI prompts and optional Orca bundles, plus an isolated lifecycle proof.

**Architecture:** A synchronous, bounded FTS decision over currently eligible rows complements the existing TUI path and serves a read-only Orca command. Use the existing replay and artifact freezing boundaries; keep old callers active by default.

**Tech Stack:** Node 22/24 SQLite FTS5, node:test and Orca TypeScript/Vitest with exact ccloop S14.

**Spec:** `docs/superpowers/specs/2026-12-14-applicable-memory-selection-design.md`, independent review disposition controls.

## Global constraints

Flags default off; ordinary unflagged bytes, provider inputs, frozen envelopes, no-ccloop-change. All data and commands for tests under isolated roots; no provider traffic required. Keep variant-specific claims narrow. Orca sends at most 16 KiB goal via stdin; new run response has at most 6 rows, 8 KiB per body, 512 KiB wire. Required gates: ccmem `npm test -- --test-concurrency=2 --test-reporter=spec`; Orca `npm test -- --base <base before patch> --maxWorkers=2 --force --cache=false --fsModuleCache=false` with exact pin. Do not run Orca full release gate. Inspect tracked and staged diff before committing, independent product review before FF, actual merged gate from the merged tree. Existing public specs unchanged.

## Review focus

- Expired, future, wrong-scope, wrong-tag and exact-suffix distractors crowding task candidates: Task 1 tests against excessive physical rows.
- A pipe or early-closing legacy producer must not leak goal, crash the parent, or send a fallback bundle: Tasks 1–2 exercise each boundary.
- Failures between effect and progress must not consume history or duplicate a replacement: Task 3 includes failure and retry.
- Original prompt, supported empty result and default-off artifact bytes must retain their distinct outcomes: Tasks 1–2 establish positive as well as empty cases.
- A fake extension/prompt hook is not provider delivery: Task 4 records these scopes separately.

## Task 1: ccmem current candidate and replay

**Files:** `scripts/lib/retrieval.mjs`, `scripts/lib/recall-intent.mjs`, `scripts/handlers/prompt-submit.mjs`, `scripts/lib/cmd/export.mjs`, `scripts/cli.mjs`, `scripts/analysis/lexical-fixture.mjs`, `tests/integration/applicable-memory.test.mjs`.

**Interfaces:** `selectApplicableMemories(db, {projectKey, identifiers, words, forRun, asOf})` returns ordered full export-shaped rows from a single query, `null` on unavailable FTS; callers derive bounded intent in `recall-intent.mjs`. `ccmem export --json --current-for-run --query-stdin` returns `{version:'orca-task-memory-v1',project_key,exported_at,memories}` or fixed rejection, with no provider/DB writes. `retrieval.applicable.enabled === true` adds at most one scoped exact match to existing TUI selection; no configuration migration. Synthetic fixture optional `policy:'applicable-v1'` routes to the product selector, missing stays old. For TUI map the one full row through the existing result renderer (no SQL token interpolation).

- [ ] Write integration witnesses: correct row vs suffix/foreign/future/expired/inadmissible correction crowded table; empty unrelated, blank and bad UTF-8; fixed-asOf fixture with actual future rows present, no gold in selection; same hook in four agent attribution modes yields exact first plus retained head context, default and miss bytes stable, tool/body absent from logs.
- [ ] Run `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/applicable-memory.test.mjs` and see red at the new path (not setup).
- [ ] Implement bounded cue derivation and candidate selection as in the controlling spec, using one MATCH and an evidence UDF before LIMIT. Validate input before DB and use no network, migration or provider for run projection. Hook keeps old dataflow and looks up new evidence after the baseline await. Include synthetic run protocol exercise before claim.
- [ ] Re-run new and adjacent legacy tests on Node 22 and 24. Mutate scope/evidence precedence or ordering in separate clones with unchanged production proof. Inspect diff and commit.

## Task 2: Orca frozen task bundle

**Files (Orca):** `src/memory/bundle.ts`, `src/memory/ccmemExport.ts`, `src/control/executionDriver.ts`, `tests/memory/bundle.test.ts`, `tests/control/memoryEnvelope.test.ts` or a new peer test if reusing fixtures cleanly.

**Interfaces:** `produceMemoryBundle` accepts optional `taskGoal:string`; when `env.ORCA_CCMEM_TASK_RECALL==='1'` and goal supplied, take explicit v1 task protocol. A2 supplies `contract.objective.goal` only. `parseCcmemTaskMemory(stdout)` verifies only its new version, same row shape and applicability envelope bounds. Order supplied by ccmem enters existing whole-row budget (do not rank twice).

- [ ] Write tests: valid selected order beats pinned/recency, different confirmed goals go through stdin only, empty sends no memory and does not call again, both valid legacy versions fail, early EPIPE/RPC error redacts a unique synthetic value. Defaults continue to match prior fixture; preserve recovery/no-config guards.
- [ ] Run `vitest run tests/memory/bundle.test.ts tests/control/memoryEnvelope.test.ts --maxWorkers=2` with exact S14 to see red. Implement with bounded execFile and safe stdin error listener. Map all flagged failures to value-free reasons (do not persist stderr or schema values).
- [ ] Run above plus ccmemExport tests, and real CLI cross-repository counterpart with two goals and rejected context. Show negative behavior per changed branch, then independent review/commit.

## Task 3: lifecycle witness only

**Files:** `tests/integration/applicable-memory-lifecycle.test.mjs` (ccmem). Database and receipt are fixture-only; actual `runSummarizePending`, `supersedeInTxn`, current reader and `cmdRevert` are exercised without a production change.

- [ ] Create a synthetic model-input capture showing the old bounded tail misses a middle rule. Seed dated rows with identical current-task applicability and a source window with digest.
- [ ] Assert old-only, fail after update and receipt but before commit, old-only and no new audit/receipt, successful retry new-only, byte-identical retry no duplicate, changed bytes at identical offset refused, later suffix retained; legacy real revert reopens old without retiring new. Distinguish experimental receipt correctness from implemented lifecycle.
- [ ] Run `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/applicable-memory-lifecycle.test.mjs`; fix tests or further scope as needed before claiming coverage. Commit witness and evidence limitations.

## Task 4: integration

- [ ] Independent review of both final candidate diffs; fix verified blockers. Compile/test and collect exact complete logs, distinguish model delivery from shared hook/fake transport. Keep defaults off if no matching provider cache experiment or if broader utility is unproved.
- [ ] FF current main only with documented gates (or replay on clean updated main and requalify). Verify actual merged product trees. Update ccmem, Orca and ccloop rolling handoffs with no raw local data or current hashes; list issue disposition without changing tester ledger. Check live remotes immediately before authorized ordinary push, report any refusal once; no force, deployment, repin, or changes to SyncSkill.
