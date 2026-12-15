# Shared Task Recall Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Share one bounded compound-task decision between existing applicable hook, run export, and offline replay.

**Architecture:** Expand the pure planner in `recall-intent.mjs` and reuse the qualified exact/lexical selector under one read snapshot. Result limits and run tags remain consumer constraints; default retrieval and the wire formats are untouched.

**Tech Stack:** Node 22/24, SQLite FTS5 trigram, node:test, real CLI/hook in isolated roots.

**Spec:** `docs/superpowers/specs/2026-12-15-shared-task-recall-policy-design.md` (independent builder review, disposition controls).

## Global Constraints

No new persistent schema/index, embedding or generation calls, user data, installation, `ccloop-memory-v1` change, or new flag. Preserve `retrieval.intent` and existing default bytes. Input ≤16,384 UTF-8 bytes; ≤4 distinct declared action clauses, each capped at 4 identifiers and 8 long/2 short Han ordinary cues. Each qualified candidate pool ≤256 records; complete fallback ≤4096 physical records. Named optionals only.

## Review Focus

- Internal dotted names vs sentence-ending dots, and a command verb not spending a cue.
- A near-closer inside four backticks and a quotation under a list prefix.
- One earlier lexical lane vs later exact on the single interactive slot; run-only tag filter.
- An early complete match followed by an unavailable lane and a single impossible ordinary cue that must not query.
- A WAL commit in the middle of a read and duplicate lane head not spending a result slot.

## Task 1: Introduce the shared planner and decision at the real callers

**Files:** Modify `scripts/lib/recall-intent.mjs` (pure planner and existing callers), `scripts/lib/retrieval.mjs` (snapshot, reusable eligibility and clause ranking), and `tests/integration/applicable-memory.test.mjs` (existing real entry fixture).

**Interfaces:** Existing `selectTaskRecall(db,text,projectKey,{forRun,asOf}) → rows | null` stays. Private planner returns arrays of `{identifiers, words}` or `null` (over budget), `[]` (no usable request). `selectApplicableMemories(db,{projectKey,clauses,forRun,asOf}) → rows | null` consumes that representation. `applicableWords(text)` and candidate-token normalization share the same applicable-only tokenization. No change to `cmdTaskMemoryExport`, `augmentApplicableRecall` arities, or offline wire schema.

- [ ] Add real CLI tests: a middle instruction and single-line `Inspect amber semaphore.` return `[ordinary]`; a dotted candidate matches the plain query; `Investigate RIVER_WRITE_364\nInspect amber semaphore` returns `[exact,ordinary]`; two lanes `[a,b]` and `[a,c]` return `[a,c,b]`; with five effective clauses return exit 1 and no wire body. A 16,384-byte line is admitted; the transport refuses 16,385 bytes with exit 2. Pure continuation and quoted/fenced requests produce `[]`, with a corresponding unquoted request that selects the intended ID. A malformed fence close cannot expose the marker.
- [ ] Add hook positive/negative pairs under one frozen fixture: ordinary actionable line beyond the old head accepted and earlier ordinary line takes the sole slot over later exact; default arm does not deliver those items. Apply the same marker inside an unclosed fence/list quote and compare the enabled arm with its disabled control. An ordinary `retrieval_only` row remains available to TUI but not run. Add a replay fixture over the same type of cases with authored expected IDs and explicit unavailable; use current `applicable-v1` and unchanged no-policy replay.
- [ ] Add a real selector witness on WAL without the CLI outer transaction: after first clause and before second MATCH, commit a named row retirement from an independent writer. Both results describe the first snapshot and a subsequent call sees retirement. A saturated second clause with ≤4,096 physical but >256 eligible rows refuses the whole result. A singleton ordinary cue cannot consume the fallback on an oversized unrelated store. Make fixture data distinct across scopes/times so no earlier assertion can counterfeit a pass.
- [ ] Run `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<Node 24> sh scripts/run-tests.sh --test-concurrency=1 --test-reporter=spec tests/integration/applicable-memory.test.mjs`. Observe intended pre-implementation reds (middle, punctuation, compound, protected text and scope/budget/round robin where applicable), preserving characterization greens.
- [ ] Implement the planner and selector. Use the spec's verbs, fence, quote, and budget rules. Apply one snapshot and one physical/typed complete fallback pool per request, rank each clause to at most six candidate IDs, and advance ordered lanes skipping duplications before picking each output. Materialize return metadata only once after the final limit. Preserve current refusal for SQL errors and exact boundaries; avoid adding candidate normalization to the legacy tokenizer. Run the same focused command and neighboring `recall-intent-hook`, `eval-replay`, `recall-score-evidence`, `eval-query-vector-seam`, `applicable-memory-lifecycle`, `bounded-inline-injection`, and `run-memory-export` on both runtimes.
- [ ] Request independent code review. In a private `git clone --local` qualify named mutations for cue parsing, grammar protection, unavailable propagation, merge order and snapshot, including a positive test before mutation and both diff sizes after restoration. Freeze an ordinary `TMPDIR=/tmp CCMEM_INSTALL_NODE_PATH=<Node 24> npm test -- --test-concurrency=1 --test-reporter=dot` gate. Fast-forward the verified commit and rerun that gate against the actual main revision in isolation. Pair a real private CLI with Orca's existing frozen bundle consumer; verify tags/order, optional omission on unavailable, and old wire format without a pin change.

## Dependent follow-ups, not prerequisites

#701 has no qualified real-host isolation positive control yet. Do not start a private/provider run lacking that proof; cheap local tests support only hook/replay claims. Private replay requires a named, authorized source and destination. Keep the rejected migration/index, production lifecycle writer and legacy writer fence out; record these boundaries with the measured evidence in the handoffs.
