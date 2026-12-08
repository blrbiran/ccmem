# LIKE fallback: explicit tie-break, then drop LOWER() — implementation plan

Orca #644 round seven, session `43877970`, 2026-12-09, based on ccmem `main` `8883821`. Spec:
[2026-12-09-trigram-fts-design.md](../specs/2026-12-09-trigram-fts-design.md) (§3.3 choice, §6 criteria as revised in §11).
Scope: `likeSearch` in `scripts/lib/retrieval.mjs` (one SQL string), one new unit test, one new bench script. Nothing
else — another agent is changing the hook service files and may touch code near `retrieval.mjs`.

1. **Baseline.** Make a `.backup` copy of the live store in the scratchpad (read-only source). Run the new bench
   script with `--repo <main checkout> --save-baseline base.json` so the baseline comes from unchanged code.
2. **Commit 1 — `id ASC` (test first).** Add `tests/unit/like-search-lower.test.mjs` with the tie case (index on
   `decay_status`, `probation` row with the smallest id) and the oracle comparison. Watch it fail on `main`'s
   `likeSearch`. Add `, id ASC` to the `ORDER BY`. Watch it pass. Bench `--baseline base.json` → 110/110, exit 0
   (no-regression check; the corpus has no tie at the cut). Commit with the bench script.
3. **Commit 2 — drop `LOWER()`.** Extend the test: the token table (ASCII case, `_`, `%`, CJK 2/4, emoji, `ß`,
   `ÉTÉ`/`été`, Greek, dotted I, Kelvin, combining accent, scope/status/expiry rows) at limits 1/3/18/∞ against the
   inline `LOWER(content) LIKE … , id ASC` oracle, plus the seeded 20,000-pair canary. This is an equivalence refactor,
   so the new assertions are green before and after; their guard value is shown by the mutations in step 4. Replace
   `LOWER(content) LIKE ?` with `content LIKE ?`. Bench `--baseline base.json` → 110/110; bench without a baseline
   prints old/new p50/p90 with `uptime`.
4. **Mutations, each in a `git clone --local` copy under the scratchpad, never in the worktree:** (a)
   `PRAGMA case_sensitive_like = ON` on the test connection; (b) drop `, id ASC`; (c) predicate → `MATCH` on
   `memories_fts`; (d) an empty `scripts/migrations/025_x.sql` against criterion 5. Each must be seen red; output to a
   file, read back whole.
5. **Gate.** `npm test` (the whole ccmem suite) to a file, read whole; criterion 5 commands. Do not merge into `main`
   and do not push: the main checkout is live; the main session merges after the hook-service work lands (a rebase
   may be requested).
