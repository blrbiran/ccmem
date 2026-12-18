# Plan: write-time convergence, slice S1 (shadow)

Spec: `docs/superpowers/specs/2026-12-18-write-time-convergence-design.md` §3.1, §3.2 step 1 (validation only), §3.4,
§9 row S1, with the owner rulings of 2026-12-18 appended to it (Q1/Q2 accepted, Q3 not authorised, Q4 separate change,
Q5 decided later from shadow's neighbour-cosine histogram). Base `396f644` (`main`), branch `feat/converge-shadow-s1`.
Tests use `sh scripts/run-tests.sh` (isolated HOME/data root, stub `claude`).

## Scope

In: the shown set, the prompt and schema fields, per-item `converge_shadow` audits, `converge.mode` (default
`shadow`), validated `same_as` made audit-only (a keyed `memory_restated` audit instead of an insert).

Out (later slices): any `replace` write, `UPDATE memories` for a restatement, C10, the backstop/exact lane, the triage
call and its cap (S2/S3), the backlog (S4, not authorised), deleting the weekly audit or `dedupCheck`'s drop (S5; Q5
keeps the weekly audit until shadow's histogram is read).

## Invariants (named, each with its witness)

- **I1 off is today.** `converge.mode = "off"`: prompt bytes, schema, writes and audits are exactly today's. Witness:
  an `off` run with a session-own row produces the same prompt as `buildSummarizePrompt(excerpt)` and no
  `converge_shadow`/`memory_restated` row. Mutation: ignore the mode → red.
- **I2 Nothing shown, nothing changes.** With an empty shown set the prompt and schema are today's even in shadow
  (the R1.2 pattern of #570). Witness: the existing #570 "nothing injected" test stays green under the shadow default.
- **I3 Session lane.** The shown set holds this session's still-injectable rows (newest first, cap
  `converge.session_candidates_max`, full text) plus the injected candidates (`readUsedCandidates`, unchanged). Witness:
  a restated session-own row → `converge_shadow` says `same`, no row inserted. Mutation: omit the session lane → a
  row is inserted (spec §9 S1).
- **I4 Validation.** A `same_as` counts only when the id is in the shown set (C4 shown-set) and the item is near the
  target: cosine ≥ `converge.op_floor` (0.75) under the current embedding signature or trigram Jaccard ≥ 0.3 (C4a);
  inside one `BEGIN IMMEDIATE` the target is re-read and must still be injectable with the SHA-256 captured when it was
  shown (C4). Anything else takes today's path and the audit names the reason (`not_shown`, `dissimilar_target`,
  `target_changed`, `both_ops`). Witnesses: an id not shown → inserted; a dissimilar shown target → inserted;
  target edited between show and apply → inserted. One mutation per check.
- **I5 Shadow writes no more rows than off on the fixture.** Inserts in shadow ≤ inserts in `off` on the same fixture (a fixture result, not a claim about live traffic); every item that
  reaches the write loop has exactly one outcome (`inserted`, `skipped_duplicate`, `restated`, `insert_refused`,
  `insert_error`) and exactly one `converge_shadow` audit. Witness: a mixed fixture run under both modes.
- **I6 Replace is recorded, never written.** A `replaces` op is validated and its would-be gate result recorded (shown
  in full, C4a, C5 authority: pinned / `user_explicit` / `orca-correction` / scope / `episode`|`consolidated`; C6
  chronology; digest), plus `cross_type` when rule↔fact; the item is written as today. Witness: a pinned target is
  recorded `gate: pinned`, the target stays active, the item is inserted.
- **I7 Keyed restatement.** `memory_restated` is written once per (target, session, item digest): a replayed task
  restates again without a second audit and without inserting. Mutation: drop the key check → two audits.
- **I8 Fail-open.** A failure while writing a shadow audit never fails the task or its items (C7).
- **I9 Histogram data (Q5).** Every non-restated item's `converge_shadow` carries its best same-scope neighbour (id,
  cosine, Jaccard, whether it was shown), from the scan `dedupCheck` already runs — no second scan.

## Steps

1. Spec: append the owner rulings (named correction, verbatim-attributed).
2. Config: `converge: { mode: "shadow", session_candidates_max: 30, op_floor: 0.75 }` in `DEFAULT_CONFIG` and
   `config.default.json` (sync/parity tests); `converge_shadow` into `retention.audit.actions` on both sides;
   `memory_restated` into `HARMLESS_AUDIT_ACTIONS`. A mode other than `off`/`shadow` runs shadow and the audit records
   `requested_mode` (S1 has no apply).
3. `dedup.mjs`: `nearestNeighbour()` (best candidate, no threshold) under `findNearDuplicate()`; `dedupCheck()` returns
   `nearest` on the non-duplicate result; export the trigram Jaccard helper. Behaviour of both existing functions
   unchanged.
4. `llm-parse.mjs`: keep `same_as`/`replaces` (integer or `m<digits>`) and `kind` (`refine`|`contradict`) when present.
5. `scripts/lib/converge.mjs`: mode, shown set (+ digests), op classification, would-be replace gate, shadow
   restatement transaction, shadow audit writer.
6. `summarize-pending.mjs`: build the shown set in shadow; `buildSummarizePrompt(transcript, used, sessionShown)` adds
   the session list and the op instructions only when shown is non-empty; converge schema variants (base and judged);
   the loop applies I4–I9; `summarize_pending_applied` gains `restated_count` in shadow only.
7. Tests (`tests/integration/converge-shadow-s1.test.mjs`) first, red before step 5/6; then green; then the named
   mutations, each observed red and restored (`git diff --stat` byte counts).
8. Gate: `npm test` (the repository runner), log in the worktree git dir, read in full.

## Review corrections (independent review, 2026-12-18)

- **B1 cover.** A `same_as` is suppressed only when the target covers the item: a global target, or a project target of
  the item's own project for a project item; a non-expiring target unless the item is time-bound; not an `episode` or
  `consolidated` row. Otherwise `valid: false` with `reason` `scope` / `lifetime` / `type`, and today's path.
- **S1 fail-open.** `readShownSet` and `classifyOp` faults put the task / item on today's path (`classify_error`);
  both are seams of `runSummarizePending`, like `insert`.
- **S2 injected lane.** Whenever `same_as` is offered the prompt says a refinement is not `same_as`; an injected-lane
  `same_as` (shown cut, no `replaces` on offer) is suppressed only at dedup level (dedup's scope isolation and
  thresholds), else `injected_not_duplicate`.
- **S3 cost.** I5 is a fixture result. Refinement (`refineContentToLimit`) still runs before classification, as it does
  for every item today; a restatement over 500 characters the model now returns where it used to omit it costs one
  refiner call that is then not written. Skipping refinement for to-be-suppressed items is not done: classification
  needs the final content.
