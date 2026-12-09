# Plan: hook service round eight (Orca #644)

Spec: `docs/superpowers/specs/2026-12-09-hook-service-concurrency-design.md` (as revised by its §14). One branch per
slice, off ccmem `main`, each in its own worktree under `/Users/biran/code/skills/orca/ccmem-wt/`. No merge and no
push by the implementing agent: the controller merges slice by slice, and a merge deploys live (plugin symlink +
daemon #581 self-restart).

Per slice, in this order:
1. **Test first.** Write the failing criterion test and run it red on the unchanged code (log to a file).
2. **Code**, minimal.
3. **Green:** the slice's tests, then `npm test` (`scripts/run-tests.sh`), with PATH starting with a working nvm node
   that has fts5. Log to a file and read it whole.
4. **Mutations** in a `git clone --local` copy of the branch: apply each named mutation, run the criterion, and see it
   red. Restore proof: `git diff | wc -c` and `git diff --cached | wc -c` in the worktree are 0 before and after.
5. **Commit** (trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`) and report the branch, commits, gate
   log and mutation log.

| step | slice | branch | criteria | notes |
|---|---|---|---|---|
| 1 | (g) keep_alive | `perf/644-r8-keepalive` | G1, G2, M, T | `resolveOllamaKeepAlive` in `config.mjs`; `embedBatch` sends it; default in `DEFAULT_CONFIG` + `config.default.json` |
| 2 | (a) part 1: metrics fields | `perf/644-r8-acceptor` | A0, T | `service_wait_ms`, `load1` on the client; `service_queue_ms` later with the acceptor |
| 3 | (a) part 2: acceptor + admission | same | A1–A5, A8, A9, M, T | acceptor module + compute thread split of `hook-worker.mjs`; protocol v2 |
| 4 | (a) gate | same | A6, A7 | `docs/research/2026-12-10-acceptor-probe.mjs`; valid only at load1 ≥ 40 (exit 2 otherwise: re-run later, never synthesise load) |
| 5 | (p) ProcessType | `perf/644-r8-processtype` | P1 | only if step 4's readout opens it |
| 6 | (d) literal wildcards | `fix/644-r8-like-escape` | D1, D2, M, T | `likeSearch` only; D2 on a `.backup` copy; count recorded in the spec's as-built section |
| 7 | (f) BM25 CJK ranking | `feat/644-r8-lexical-bm25` | F1, F2, M, T | the eval runs on the frozen bundle; judge calls printed first, `--max-calls 120`; default flips only on a passing verdict, in its own commit |

Stop rules: if a slice's gate cannot be met, report the numbers and do not start the slices after it that depend on
it ((p) depends on step 4; (f) on (d)). If the session nears the token budget (Rule 6), commit, write the handoff
state into the report, and stop.

## State after session `20e64d09` (2026-12-09, 11:00 +08:00)

Steps 2–5 and 7 are built; numbers are in the spec's §16. For the controller, each branch merges on its own:

| step | branch | head | gate | merge note |
|---|---|---|---|---|
| 2–4 | `perf/644-r8-acceptor` | `38e98b7` (main `d3e7770` merged in) | A0–A9, M, T 1592/1592; A6 exit 0, A7 +11.9 MB | deploys through the #581 self-restart; protocol 2 means an older client meets `protocol` and runs inline until its next session |
| 5 | `perf/644-r8-processtype` | `0c0a373` (off `d3e7770`) | P1, M, T 1587/1587 (a first run 1585/1587 under load, §16.4) | live only after a person runs `ccmem admin daemon restart` |
| 7 | `feat/644-r8-lexical-bm25` | `994fa75` (off `310853d`) | F1, F2, M, T 1588/1588; **verdict keep** | default stays `"recency"`; the code is the reproducible arm, nothing changes live |

Open: none of this plan's steps. Not done: the live readouts of §11 (after deploy, by whoever deploys).
