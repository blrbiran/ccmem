# Shared Recall Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Use one weighted scoring implementation across ccmem recall paths; an absent FTS hit contributes exactly zero.

**Architecture:** Build a branch-local score lookup in one traversal of the real FTS rows and one lookup per candidate. Keep candidate, admission, transport, and result contracts; preserve the combined hybrid and shadow semantics.

**Tech Stack:** Node 22/24, SQLite FTS5 trigram, node:test, isolated ccmem runner.

**Spec:** `docs/superpowers/specs/2026-12-15-shared-recall-evidence-design.md` (independently reviewed, fault attribution corrected before this plan).

## Global Constraints

No provider call, new persisted index, migration, change to default flags, taps into user data, or envelope/pin change. Treat the case where no FTS row exists separately from the case where a returned row has normalized rank zero. Preserve arithmetic order, fallback and telemetry. Private replay requires authorized source/destination; real-host and real provider tests require separate isolation and delivery witnesses. Perform mutations in a local clone, never the product worktree.

## Review Focus

- One real hit and one LIKE-only row: absent membership cannot borrow the tied/singleton score.
- Distinct negative ranks: missing is zero, not a negative result; the weaker real rank can also normalize to zero.
- Empty FTS plus valid LIKE: zero FTS evidence and the same lexical arithmetic.
- Actual vector-only candidate: hybrid ranking and existing score components stay the same.
- Shadow pool differs from main AND pool: OR keeps its own support and does not affect selected main rows.

### Task 1: Share weighted score evidence

**Files:** Add `tests/integration/recall-score-evidence.test.mjs`; modify `scripts/lib/retrieval.mjs` only for shared weighted scoring and the exact legacy score lookup.

**Interfaces:** Keep `retrieveMemories(db,prompt,projectKey,config,options)` and `retrieveExactIdentifier(db,identifier,projectKey,config)` unchanged. Private `ftsScoresById(rows) → Map<id, number>`; private `scoreCandidates(rows, ftsRows, promptTokens, weights, cosineScores?)` returns rows with `fused`, `ftsScore`, `jaccardScore` and (when supplied) `cosineScore`.

- [ ] Add real SQLite tests with `amber semaphore`: a newer LIKE-only row loses to a singleton hit with FTS weight one and Jaccard weight zero; distinct real negative ranks retain scores 1 and 0 while the LIKE-only row gets 0. Assert explicit `B-lexical-only`, exact candidate count and expected IDs/components. Add a no-match `amber semaphore` case with word-specific LIKE rows to pin no phantom score. Add frozen-embedding Path A compatibility for a vector-only row and an OR shadow test whose winner is not in the AND FTS pool; compare plain result rows with shadow-on rows.
- [ ] Run `TMPDIR=/tmp sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/recall-score-evidence.test.mjs` and capture two intended lexical failures (singleton order, unequal missing score), with all characterization cases green.
- [ ] Implement the helpers and replace the three weighted ranking loops; use the prepared FTS map also in the exact legacy probe. Keep the token-hit fallback separate. No API or metric shape changes.
- [ ] Run the preceding command and the neighboring `applicable-memory`, `recall-intent-hook`, `eval-replay`, `eval-query-vector-seam`, `shadow-or-583` and `run-memory-export` cases on both Node runtimes. In a clone mutate missing score, tied case, extreme-rank normalization and shadow-pool argument; verify their respective witnesses and both diff sizes on restoration.
- [ ] Request an independent product review, run `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<Node 24> npm test -- --test-concurrency=1 --test-reporter=spec` in an isolated frozen checkout. Compare only scores/order intentionally affected by this change. Commit with the spec and plan, fast-forward only the verified tree, then run the same gate at the actual main tree in isolation.

### Qualification tracks outside the product diff

- Host isolation uses the existing reviewed scoped-recall plan. Stop before launching hosts unless the allowed TCP positive and descendant negatives pass; record the exact result. Cache/paid arms are not substitutes for missing delivery evidence.
- #686 uses its independently approved existing disk-only plan. A reviewed candidate can land only when its concrete blockers, named mutations and frozen gate are resolved. No production lifecycle changes follow from the qualification run.
