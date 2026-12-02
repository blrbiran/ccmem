# Plan: fact supersession (spec 2026-12-02-fact-supersession-design.md, Revision 1)

Written 2026-12-02 by the implementing subagent of Orca session b1bc857e, on `feat/fact-supersession` from `772ee44`.
No migration (R1.9 #18). Ships with `contradiction.auto_resolve.mode = shadow`; production config is not touched.

1. `scripts/lib/supersede.mjs` — `scopeAllows`, `supersedeInTxn`, `supersedeMemory`. `save --replaces` uses it, with
   the scope precheck before insert. Tests: R1.9 #1–4, #14.
2. `revert` replacement branch. Tests: #5, #6.
3. Pair acknowledgement + person-settled lookup (`contradiction-resolve.mjs`); `resurrect --contradictions` keep_a/keep_b
   via `supersedeMemory`, list filtered to live pairs; stats pending count. Tests: #11, #12, #13.
4. Audit prompt (1,000 chars, created dates, `direction`), parser (`conflict` default), evidence; settled pairs skipped
   before the LLM; resolver with gates, mode, cap, shadow dedupe, run summary; config defaults. Tests: #7–#10, #15.
5. `export` / `list` status filter. Test: #16.
6. `scripts/analysis/supersession-verdict.mjs` (dump + verdict). Test: #17.
7. Mutations in `git clone --local` under `/private/tmp/claude-mut-gap1`; gate `TMPDIR=/tmp npm test` to a file.
