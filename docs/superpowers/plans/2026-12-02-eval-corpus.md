# Plan — eval corpus, AND vs OR (gap 4)

Spec: `docs/superpowers/specs/2026-12-02-eval-corpus-pooled-model-labels-design.md` (Revision 1 wins). Branch `feat/eval-corpus`.
No schema migration, no production write. Tests use temp `HOME`, `CCMEM_DATA_ROOT`, `CCMEM_EVAL_DIR` and fixture transcripts.

Success command per task: `sh scripts/run-tests.sh <files>` exits 0, and each new branch's named mutation is seen red in a
`git clone --local` copy under `/private/tmp/claude-mut-gap4`. Final gate: `TMPDIR=/tmp npm test`.

| # | Task | Files | Criteria (R1.5) |
|---|---|---|---|
| 1 | v1 runner: `snapshotTree` without `require`; config frozen to DEFAULT + bundle.config in its own root | `scripts/analysis/retrieval-eval.mjs`, `tests/integration/retrieval-eval-runner.test.mjs` | 2 |
| 2 | Cases from transcripts: cli-only, filters, secret skip, dedupe, stratified seeded sample; 10 synthetic | `scripts/analysis/eval-corpus/cases.mjs`, `tests/unit/eval-corpus-cases.test.mjs` | 10 |
| 3 | Snapshot: read-only VACUUM INTO, 0700/0600, expired drop on the copy, frozen config without secrets, manifest | `scripts/analysis/eval-corpus/snapshot.mjs`, `tests/integration/eval-corpus-snapshot.test.mjs` | 1 |
| 4 | Replay both arms at k=6 on a fresh copy with the frozen config; refusals by name; diff sets minus same-session | `scripts/analysis/eval-corpus/replay.mjs`, `tests/integration/eval-corpus-replay.test.mjs` | 3, 4, 5 |
| 5 | Judge: daemon claude backend helpers, isolation env, two seeds, label cache, `--max-calls`, cost sum | `scripts/analysis/eval-corpus/judge.mjs`, `tests/integration/eval-corpus-judge.test.mjs` | 6, 7, 8 |
| 6 | Decision rule v2 + report (deterministic JSON, flip rows) | `scripts/analysis/eval-corpus/decide.mjs`, `tests/unit/eval-corpus-decide.test.mjs` | 8, 9, 11 |
| 7 | CLI `scripts/analysis/eval-corpus.mjs` (build / replay / judge / report / smoke); CLAUDE.md data table row for `~/.claude/ccmem-eval/` | — | — |
| 8 | Real run (paid, authorised): canary smoke, build, replay, judge under `--max-calls` and a 15 USD stop, report | `~/.claude/ccmem-eval/` only | — |
