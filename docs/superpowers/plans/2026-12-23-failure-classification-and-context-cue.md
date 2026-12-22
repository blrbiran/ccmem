# Task failure classification and stable-only delivery cue implementation plan

> **For agentic workers:** Use superpowers:subagent-driven-development or executing-plans task by task. Steps use checkbox syntax.

**Goal:** Make daemon/cron/rollup failure views distinguish real failures, restart reclaims, chunk retries and terminal gaps; give stable-only SessionStart a single dynamic-file read cue without changing captures or caps.

**Architecture:** A pure read-only task classifier is the one source for health projections. A pure deterministic session-start composer augments the currently returned read instruction; it does not alter token selection, cache, or file writers. Both tasks are independent but share ccmem's CLI/docs surface, so execute sequentially.

**Tech Stack:** Node ESM, SQLite, hooks, node:test.

**Specs:** `docs/superpowers/specs/2026-12-22-task-failure-classification-design.md` and `docs/superpowers/specs/2026-12-22-stable-only-context-cue-design.md` (including both 2026-12-23 review dispositions).

## Global Constraints

- Do not change task rows, schema, leases, scheduler replay, retrieval ranking, total context cap, `file_based:false`, or hooks that the user did not ask to change. No live daemon restart, provider, network or ccmem data writes. Use isolated stores and hooks where available.
- `inline_stable` and `inline_retrieved` are independent; legacy `inline_bounded:true` may turn both on. Preserve the 4 KiB stable cap and check the actual 10,000 UTF-16 unit full additionalContext; don't weaken fallbacks.
- Legacy `failed + skipped: prefix + suffix` handling must classify the same chunk retry/failure as native skipped rows, with exact suffix and nonempty reason. More than one cron failure surface needs handling.

## Review Focus

- Reclaim marker is independent of zero/null/negative timestamp policy and never hides a real last error.
- Health's pre-existing 200k row bound and unknown usage aren't changed to zero.
- SessionStart must not alter actual file output or duplicate the cue in the legacy file instruction. Empty stable/cue size is checked on the assembled hook response.
- Existing inline modes and non-inline hook behavior remain byte-equivalent except the intended cue.

### Task 1: Failure classifier and projections

- [ ] Add focused RED tests for marker-only/reclaimed_ms=0, real error then newer reclaim, reclaim then real error, queued/running, native and legacy chunk retry/gap/deferred, exact skip suffix/near-match, successful retry, and unrelated task type. Read existing task schema before editing; add `reclaimed_ms` to inserted fixture only within isolated test store.
- [ ] Create one pure classifier/SQL predicate module under `scripts/lib/` using existing skip helpers; derive its decisions from DB fields and allow one selected representation for SQL reporting. Avoid scanning beyond existing bounds; keep SQL validity checked. Update daemon `describeExtractionHealth` failed/last_error and add visible reclamation/gap facts only if compatible with existing consumers/tests; add cron `--issues` update for both latest row and recent window, using chosen issue names not stolen from actual failure. Daily rollup uses the same rule and preserves existing call-attempt accounting; do not rewrite prior day aggregates.
- [ ] Run focused unit/integration tests, production database untouched, capture RED/GREEN and one isolated guard-removal mutation. Verify complete output and exit status.
- [ ] Independent subagent diff review; commit product/tests separately, then continue after review.

### Task 2: SessionStart dynamic file cue

- [ ] Add RED tests through actual `handleSessionStart` and `handlePromptSubmit` (or real hook CLI wrapper if that is the narrowest public contract): stable-only with a matching dynamic prompt populates the context file and provides exactly one read cue; empty stable still cues enabled file delivery; inline_stable+inline_retrieved (legacy inline_bounded) keeps stable + retrieved behavior with no duplicate cue; file_based:false no cue; ordinary file mode unchanged; very large UTF-16 cue falls through established boundedInlineContext behavior without truncating the stable payload silently.
- [ ] Implement one cue helper and compose into SessionStart additionalContext alongside stable, without duplicating buildReadInstruction output. Keep normal file mode's existing words/bytes. Only add cue when file-based dynamic delivery is enabled and the returned additionalContext lacks it; the cue accurately says populated context is written at `.ccmem/context-<session>.md` and doesn't claim host read it. Keep bounded wrapper enforcing actual limit.
- [ ] Cover exact cue removal mutation, check file witness and final response; run adjacent hook tests with isolated CCMEM data/config/cwd and build/typecheck if available.
- [ ] Independent subagent review, fix findings, commit code/docs separately. After both tasks, run required ccmem tests and document build/coverage; do not push until full session work complete.
