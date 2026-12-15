# Task Recall Replacement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Qualify a real alternative to legacy interactive recall, without requiring a second ranker or changing defaults.

**Architecture:** Branch once in prompt-submit, before any legacy retrieval. The one task selector owns clause qualification, hard scope/time admission, ranking, and the decision before presentation; replay exercises the same interface. Keep the old path available without having it run on the candidate arm.

**Tech Stack:** Node ESM, `node:sqlite`, FTS5, `node:test`, actual hook and CLI.

**Spec:** `docs/superpowers/specs/2026-12-15-recall-replacement-design.md` (Orca session `0e0391`, including independent review disposition).

## Global Constraints

- `applicable.enabled:true` and `applicable.mode:"replace"` together choose replacement. Preserve default, historical replay, installed hosts, ccloop wire/pin/unary, and frozen packages. No schema migration, provider call, global-root operation, or private corpus access.
- Stop at a named incomplete query or failed delivery, not a weaker legacy guess. Count actual stable IDs, not the cache membership list. Work and output caps are separate.
- Red/green is actual output. Candidate and actual merged gates use Node 24.22.3 `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<node24> npm test -- --test-concurrency=1 --test-reporter=spec`; Node 22.23.4 repeats focused witness files. Redirect each run to its own log and read it back. `git clone --local` mutation only; restore and verify staged and unstaged diff bytes.

## Review Focus

- Exact candidates all already stable: the exact clause stays covered; no weak fallback (Task 1).
- SQL read refuses or input exceeds the bounded pool after a prior hit: eligible stable can survive, old dynamic cannot count as this turn (Task 1).
- Stale cache bucket references a wrong-project memory: neither stable nor dynamic on the candidate (Task 1).
- Whole-line quoted commands or no active branch: no inferred task (Task 1).
- Zero `inject.max_per_prompt`: no dynamic, classification and delivery remain explicit (Task 1).

### Task 1: Replacement from the actual hook and fixture replay

**Files:** `scripts/lib/recall-intent.mjs`, `scripts/lib/retrieval.mjs`, `scripts/lib/context-file.mjs`, `scripts/handlers/prompt-submit.mjs`, `scripts/analysis/lexical-fixture.mjs`, `tests/integration/applicable-memory.test.mjs`.

**Interfaces:** Extend `selectTaskRecall(db,text,projectKey,{forRun,asOf,replacement,limit,excludeIds})` and its existing synchronous selector without a second scoring implementation. `replacement:true` allows at most one eligible plain prose line when no explicit actions are present; `forRun` still controls run-only filtering and fields. File-stable preparation and any dynamic exclusion take the same short read snapshot. `writeContextFile` receives the prepared stable section optionally; default callers still build as before.

- [ ] Add real-hook cases: legacy flags simultaneously enabled plus repeated unrelated head yields `newPresent && !oldPresent`; versioned replay and hook choose the same synthetic middle/plain goal; quotations and bare continuation `returned=[]`; saturation after a successful selection clears that selection and says unavailable; a stable exact hit does not admit weaker text; stable ID excluded before quota of one selects a second valid item; foreign cached member never delivered; max_per_prompt zero returns no dynamic section. Use existing isolated CLI fixtures; no file written merely by a test counts as an observed delivery.
- [ ] Run `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/applicable-memory.test.mjs`, witness the new criteria fail under old code, preserve the log.
- [ ] Implement the options and early dispatch, preparation/refresh ordering and `replacement-v1`. Treat successful decision, unavailable and file failure separately. Maintain legacy shared-code defaults (run six, augmentation one). Existing qualified exact hits stay exact even after excluding all their IDs. A read exception can only attempt a cache-independent sentinel and must stay named unavailable; do not claim guaranteed clearing on failed open, file failure or hard timeout. Run the real hook/exports, fixture replay, stable constructor and both inline gates.
- [ ] Review, record named clone mutation reds, then stage reviewed spec/plan and the smallest product/test diff for commit `feat(memory): qualify an interactive recall replacement (#694)`.

### Task 2: Report provider cache as unmeasured

**Files:** `scripts/cli.mjs`, `tests/integration/admin-diagnose-command.test.mjs`.

- [ ] Extend the real `--injections` test: local counters present; `provider cache: unmeasured`; no `cache impact: ...`; update the exact section heading with a named operator ruling (Orca session `0e0391`). Run test before changing CLI.
- [ ] Change only the human summary emitted from `inj.cache`, never rename JSON keys or invent provider observations. Rerun diagnostic integration; review and commit `fix(admin): distinguish local delivery from provider cache (#701)`.

### Qualification follow-through

- [ ] Separate proof from activation: capture artifacts for large visible scopes (query plans, physical work, ineligible cases), semantic signature tests, and old/new callers. Default selection and deployment wait for real private read/quality and cache evidence; do not add another ranking arm or widen access merely to get green. Probe extensions only in approved copies; never use an unqualified paid host. #698/#703/#704 execute only the already reviewed temporary qualification; no production admission changes. Keep unrelated #646 and #678 separate rather than chaining their deployment or verification to recall.
- [ ] Review the actual candidate and run gates before/after a verified fast-forward; publish only if the authorization and active approval allow it. Record what actually ran, what remains blocked, and which selectors are still live in the rolling handoffs.
