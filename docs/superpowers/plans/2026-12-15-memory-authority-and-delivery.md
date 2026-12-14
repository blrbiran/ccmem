# Memory Authority and Delivery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Qualify actual host delivery separately from a bounded shared opt-in recall correction.

**Architecture:** Keep SQLite scope/time/revision authority local and stable and dynamic delivery separate. This patch does not migrate persisted state, activate new defaults, add an on-path model call, or change ccloop.

**Tech Stack:** Node 22.23.4/24.22.3, node:sqlite FTS5/trigram, node:test, existing CLI/hook, actual installed agents when isolatable.

**Spec:** `docs/superpowers/specs/2026-12-15-memory-authority-and-delivery-design.md`, independent review disposition controlling.

## Global Constraints

Use private HOME/config/data/project, synthetic content, no inherited credentials for the loopback arms, no actual installation or live migration. Keep capable FTS, current byte/wire caps and legacy paths. Existing numeric IDs, query payload and frozen ccloop bundle retain semantics. Preserve failure and skip evidence. Target designs on background correction remain non-executable; no new producer.

## Review Focus

A cheap refusal is not an empty result; a trigram table cannot return purely two-character Han hits; one mixed-language result can be missed if it only matches two short cues; a raw fallback with large foreign history must refuse before reading bodies; FTS names alone do not establish an actual trigram store; an observed `Read` request is not observed provider prompt content until its next request contains the tool response.

### Task 1: Host delivery qualification

**Files:** existing `scripts/acceptance/e2e-codex-omp.mjs`, `integrations/{omp,pi}/ccmem-extension.ts`, `hooks/hooks.json`; add one synthetic acceptance runner only for host(s) which can be reached in safe mode, or preserve a private spike if not yet reusable.

- [ ] Inventory per-host route, startup and transport independently. Load actual plugin from this checkout and use private redirections. Keep a synthetic marker only in the task recall memory, never in the fake model's original prompt/response.
- [ ] Capture loopback requests: on the current default arm the marker is absent before file access, then present in the tool result on a subsequent request; disable the ccmem arm to verify the marker/read is absent. Attempt explicit switch/compaction wherever the same host can exercise it. Report actual launch flags, exited status and coverage separately from provider hit/use claims.
- [ ] Attempt a paid cold/warm arm only after the isolation and actual delivery are proved for that host and a single public synthetic payload. Missing provider cache evidence keeps defaults unchanged. No live switch.

### Task 2: Correct the shared applicable decision

**Files:** `tests/integration/applicable-memory.test.mjs`, `scripts/lib/{db,retrieval}.mjs`, `scripts/analysis/lexical-fixture.mjs`.

**Interfaces:** `selectApplicableMemories(db,{projectKey,identifiers,words,forRun,asOf})` keeps list/null. `applicableWords(text)` keeps cap of eight, admits normalized two-Han words while keeping existing longer-word behavior. `hasCompatibleTrigramFts(db)` checks known table definition plus runtime support. Applicable fixtures permit `unavailable:true` instead of labels/empty; `path:'applicable-unavailable'` and `availabilityMismatch:true` distinguish a mismatch. An omitted flag cannot turn unavailable into a passed empty case.

- [ ] Add actual export test: insert 256 wrong-project/expired exact distractors before one valid scoped row; expect sole valid ID. Add mixed and all-short Han positive and single-term/topical negatives through actual export. Add physical scope oversized refusal independent of eligible count, and a plain table named `memories_fts` negative. Add replay tests expecting named refusal, and default-empty expecting nonzero on refusal. Run focused `sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/applicable-memory.test.mjs tests/integration/eval-replay.test.mjs`; watch asserted gaps in old code. Existing >256 *eligible* cap stays a refusal, not an old criterion rewrite.
- [ ] Keep fast FTS raw 257-id cap. When saturated or a task has >=2 short words, probe raw 4,097 row IDs with no predicate/order; if <=4,096, requalify at most 257 with the same eligibility SQL and no body scoring. Run one read savepoint across operations. Rank the complete <=256 eligible pool by existing literal match/count and ID tiebreak, and enforce existing size and output bounds. No raw full-table fallback, no change to exact legacy entry. Fix replay to preserve a named unavailable distinction. Reserve body matching for bounded eligible rows.
- [ ] Verify focused suite on Node 22/24, actual loader/legacy scope where possible. In local clones remove caps, scope/expiry, Han classification, FTS validation and replay distinction as named witness mutations; keep both git diff byte counts at zero after restoration. Explain in `EXPLAIN QUERY PLAN` why raw LIMIT bounds rows without order or predicate; report skipped measurement if not observed.
- [ ] Independent review, ccmem `npm test` in isolated candidate, fast-forward clean main only, repeat `npm test` in exact merged clone. Handoff records the small-store exception and larger store refusal, no deployment and no provider claims outside witnessed data.
