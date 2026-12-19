# Plan: daemon schema repair revision 3 (spec 2026-12-19-daemon-schema-repair-design.md §8)

Orca session `ce93dd9a`, 2026-12-19, ccmem base `8eb28f2`. Executed inline by the session that wrote the spec.

1. `feedback-schema.mjs`: export `tableLayout` (moved from the repair) and `convergibleLayout(live, shipped)` (R3.1, R3.8,
   R3.10); `describeShape` uses it for the "daemon can rebuild" message (R3.9); `LEGACY_MESSAGES` reworded (N4).
2. `repair-legacy-schema.mjs`: both layout gates call `convergibleLayout`; `planFills` counts NULLs per tightened column
   and resolves the bound literal default (R3.2, R3.7) or refuses `null_<t>_<c>` / `fill_<t>_<c>`; `rebuild` entries and
   the contract carry `fills` (R3.4, R3.13, `PLAN_REVISION = 'v2'`); `changes` derived from the definitions,
   `CHECK_CHANGES` removed; `rebuildTables` coalesces with bound values; `checkSelectedRows` compares filled columns with
   `coalesce(b.c, $v)` only in the post-rebuild check (R3.6).
3. `auto-schema-repair.mjs`: audit row carries the fills.
4. Tests: T6, T7, T9–T11 and R3.11's T8 in `auto-schema-repair.test.mjs` / `admin-repair-legacy-schema.test.mjs`;
   update R3.12's two existing cases. Mutations in a `git clone --local` copy.
5. Full `npm test`; merge `--ff-only` into main; restart the live daemon and read back the dev store (no drift there: expect
   no audit row).
