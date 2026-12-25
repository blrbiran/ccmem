# Plan: an Orca run gets its memories from the one ranking

Spec: `../specs/2026-12-25-run-memory-one-ranking-design.md` (Orca's part: its spec `2026-12-25-run-memory-by-task-design.md`).
Orca session `c0a392e9`, 2026-12-25. Each step ends with its tests green; the mutations run in throwaway copies.

1. `scripts/lib/retrieval.mjs`: `projectOnly` scope, signature after load, load failures counted, bookkeeping that cannot fail the
   answer, `privateText`.
2. `scripts/lib/cmd/export.mjs`, `cli/commands/export.mjs`, `cli/registry.mjs`: the v2 answer, the goal on stdin, one fixed line for a
   bad call and one for a failure, the 5 s request limit. Tests: `run-memory-export`, `cli-contracts`, `cli-intent`.
3. `orca-correction upsert` queues the vector. Test: `orca-correction`.
4. Remove `task-recall`, the private corpus and its commands; move what `history-eval` needs; lifecycle and lexical fixtures read
   through the ranking. Whole suite.
5. Orca: one parser, no order or filter of its own, no switch, no evaluator. Tests: `bundle`, `memoryEnvelope`, `outcomeOutbox`.
6. Both real programs together, old with new in each direction, timing on a copy of the store.
7. Merge ccmem first, then Orca, then deploy Orca: in between, runs start without memory and say so.
