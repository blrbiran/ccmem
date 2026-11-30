# Retrieval Evaluation Design

Status: draft for discussion. Scope: issues #570, #571, #572, #573 and #587. Author: current Orca session, 2026-11-30; source observation: ccmem main at `docs(handoff): record the daemon freshness design`. This design makes no claim about an implementation or production deployment.

## Purpose

Determine whether retrieval supplies relevant memories, where relevant items are lost, and whether supplying them improves task outcomes. Provide inspectable evidence for an operator without equating a rendered memory with one an agent read or used. The first implementation is offline and works on a deliberately frozen dataset; it must not change production retrieval, trust scores, memory contents, or database schema.

## Alternatives

1. Extend `admin retrieval-check` alone. This is small, but its current configuration turns embedding off and its substring-based corpus cannot establish production-path quality. Preserve it as a smoke check rather than treating it as a benchmark.
2. **Recommended: frozen labelled replay plus separate observational and controlled-outcome studies.** Replay identifies where retrieval loses labelled items; observation describes delivery and available read evidence; controlled tasks measure benefit. These measure different questions and do not substitute for one another.
3. Judge production transcripts automatically with an online model. This introduces cost, privacy exposure and an uncalibrated judge before a ground-truth set exists. It may later supplement, never define, the ground truth.

## Frozen evaluation bundle

A bundle is explicitly selected and exported by its owner into a private directory. It contains a manifest, a frozen test-only memory snapshot, query cases, judgements, configuration, and any precomputed query embeddings needed for replay. Record hashes, formats and versions of the snapshot, labels, retrieval configuration, tokenizer, embedding model/signature and query vectors. Use stable case IDs and snapshot-local memory IDs; verify every referenced ID and vector dimension. A changed memory body or embedding is a new snapshot, not a silent update to an old label. Verify the manifest and all hashes before a run; fail with a named error on missing, corrupt, or incompatible input.

Cases contain a query, project/scope context and one or more independently labelled memories. Labels distinguish relevant, irrelevant and uncertain; unjudged is not irrelevant. Include hard negatives, no-relevant-memory cases, Chinese and English, project/global scope conflicts, lexical identifiers, paraphrases, and distractors. Record who or what labelled each case and the rationale; hold out cases for final comparison and report disagreement where more than one person labels. A human-reviewed private corpus is the primary source. Public benchmarks such as LongMemEval are optional complementary tasks with a documented mapping, licence and scope; do not merge their scores with the private corpus as though they represented the same distribution.

The snapshot is user data: default to local-only storage with explicit destination and restrictive creation modes, no automatic upload, no implicit export of prompts, and no production writes. The owner chooses the corpus and any later sharing. Synthetic fixtures validate the evaluator but cannot establish real recall quality.

## Replay and stages

Drive the same retrieval implementation as the production hook. There is no injection seam today: `retrieveMemories(db, prompt, projectKey, config, options)` accepts no query vector, and it looks its own up in `query_embedding_cache` by `(prompt text, embedding signature)`, computing one from the provider on a miss. Replay therefore has exactly two zero-network routes as the code stands, and the implementation must pick one explicitly rather than assume either:

- **Seed the cache.** Write the frozen query vector into `query_embedding_cache` for the case's prompt text and the frozen signature before calling `retrieveMemories` unchanged. This runs the real function with no code change, but it writes to a table: it must run in an isolated data root on a copy, never the production database, and the write itself is recorded as evaluation state, not memory state.
- **The seeded cache is a write path.** `retrieveMemories` increments `query_embedding_cache.hit_count` and the provider circuit writes `config_kv`; any replay through the prompt hook also inserts `memory_feedback` and can move trust through `feedback.l1_positive`. `CCMEM_DATA_ROOT` redirects the whole store to a copy; the first implementation must run only there, take a before/after snapshot of that root, and prove production `~/.claude/ccmem` unchanged.
  The configuration identity frozen with each run includes `retrieval.fts.mode` (default `"and"`), `retrieval.weights`, `retrieval.min_cosine_by_signature`, `inject.max_per_prompt` and the embedding signature; a change to any is a new configuration.
- **Add a documented, evaluation-only injection point.** A `options.queryVec` (or equivalent) that bypasses the cache lookup and provider call, accepted only when a recorded signature matches. This is a small, reviewable code change; it is the cleaner seam and the recommended route, and it is itself part of the first implementation, not a later step.

Without one of these, a case can only be replayed if its prompt is already in the cache with its vector, which real data does not guarantee. A query whose embedding is unavailable must run the lexical path and say so by path, never be silently scored as if the semantic channel had run. Embedding calls are distinct from LLM calls and may still carry cost or privacy implications depending on provider; the first implementation makes none.

Expose stage outputs from the actual execution: eligible population; candidate IDs and ranks by source; the ordered scored list with component scores; each gate and its reason; final top-k; and the IDs actually rendered under byte limits and stable/retrieved deduplication. What is recorded today is far less: `recent_injections` keeps `mem_ids` and per-row `scores` only when `retrieval.timing` is set (prompt-submit.mjs), the lexical path returns `timing: null` so it records no scores at all, and nothing records prompt text, the ordered pre-truncation list, or a gate reason. Instrumentation must observe those stages rather than reimplement the algorithm. Record unavailable and truncated stages explicitly. Compare an identical frozen bundle across configurations with the same vector inputs and fixed code/config identities.

For each stage report judged-positive recall at k, precision among judged returned items at k with judged coverage, and false-positive results on judged negatives/no-relevant cases. Clearly state denominators and the population restricted by scope. For cases with multiple relevant memories, count relevant items rather than labelling a single first hit as full recall. Report per-case results and aggregate counts alongside rates; undefined denominators are unavailable, not zero. Compare paired per-query changes and slices, not just aggregate averages. Candidate depth and truncation are measured from stage records, not inferred from `matched + gated`. Treat FTS signal observed in returned rows as a diagnostic for those rows only, not proof of a corpus-wide FTS hit rate.

## Delivery, reading and use

Maintain separate evidence levels: selected by retrieval; rendered in inline output or a context file; file actually read as supported by tool-call evidence; explicit mention or other observable reference; and outcome under a controlled comparison. Record source and confidence for each. Missing telemetry means unknown, not a negative. Stable text never contains per-memory identifiers (`renderStableContext` emits `- (pinned) <content>`); the ids exist only in `injection_cache.member_ids`. Do not claim exact stable-row reading unless the snapshot and rendered bytes can be bound to the session with a documented reliable mechanism. A matching phrase or `m<ID>` can indicate a reference but cannot establish causation. Do not update trust on an uncalibrated semantic match -- and note that production already does: `feedback.l1_positive` (cosine ≥ 0.65, enabled by default) updates trust from a semantic match, so this is a live behaviour the evaluator must describe, not only a rule for new code.

Optional local archive analysis may calculate context volume and cache effects from owner-selected archives; joining on session identifiers is evidence of association only and requires validation. Do not retain or publish raw conversation content by default. To evaluate whether memory helps, use paired tasks with the same starting repository, prompt, agent/model and budget, varying only the memory condition where technically possible; retain failures and report repeated trials, costs when actually reported, and the limits of randomisation and sample size. No real provider call is part of the first offline implementation.

## Relation to earlier designs

`2026-11-25-fts-or-relevance-gate-design.md` §3 already calibrates retrieval on a store copy and deletes its prompts as user data; this design replaces that method (frozen labelled cases, staged readouts) and does not reopen its calibration conclusion. `2026-11-25-bounded-inline-injection-design.md` §5 is a paired A/B that changes a delivery default; the controlled-outcome study here cites it rather than restates it.

## Acceptance and rollout

1. Deterministic synthetic fixtures exercise production retrieval for embedding and lexical paths, through the injection seam or seeded cache chosen above. A known relevant item deliberately removed at each stage must be reported as lost at that stage; a no-relevant case and an unjudged item must not inflate recall or precision.
2. Same bundle and configuration produce the same stage identities and metrics. Altered hashes, incompatible dimensions, unavailable required vectors and missing labels are named failures; an explicitly requested lexical comparison identifies itself as such.
3. A frozen, human-labelled private pilot is reviewed for representation, disagreement and privacy before any score is used to change defaults. Report per-case evidence and denominators, including uncertain/unjudged cases.
4. Delivery and optional read/reference signals are shown separately. An unobserved read or reference is `unknown`; no source infers actual use from injection, repetition, semantic similarity, or task success alone.
5. Evaluation runs in an isolated root and leaves production data, config, daemon state and trust unchanged. Verify with before/after snapshots using the repository's existing data-safety rules.

Implementing a new default ranking, collecting additional telemetry, changing trust or installing a schema migration requires a separate reviewed design. Existing `retrieval-check` remains the lightweight lexical smoke test until a later change explicitly replaces it.
