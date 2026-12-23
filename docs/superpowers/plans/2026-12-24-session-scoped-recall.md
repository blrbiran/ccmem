# Plan: session-scoped recall

Spec: `docs/superpowers/specs/2026-12-24-session-scoped-recall-design.md`. Branch `feat/701-deliver-once`.

1. **Orca first** (own branch): `scoreSchema` accepts `{fused, semantic, lexical}`; older shapes keep parsing. Merge, release.
2. **Score**: `scripts/lib/retrieval.mjs` reduced to pool, score, select; `vector-index.mjs` unchanged. Delete the modes, their
   config keys, readouts, evaluation arms and tests. Unit cases: empty pool, one row, token in every row, no calibration, clock.
3. **Delivery**: `scripts/lib/delivery.mjs` (render, window, record); handlers use it; `context-file.mjs` keeps only the stable
   section and the clean-up of old files. `live()` through `runWithBudget`. omp and pi adapters send after a compaction.
4. **Readers**: extraction candidates, Stop matcher, diagnose, metrics, reports, docs, acceptance scripts.
5. **Evidence**: replay equality, no-embedding arm, latency on a store copy, three-arm live sessions, Codex and omp once each.
6. Mutations in a clone, full `npm test`, merge fast-forward, read the live hooks back.
