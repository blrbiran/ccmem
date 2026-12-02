# Plan: extraction judges which injected memories were used (spec 2026-12-02-extraction-judged-usage-design.md, Revision 1)

Written 2026-12-03 by an implementing subagent of Orca session 9dc99821 (Claude Opus 5.5), on
`feat/570-extraction-judged-usage` (from `b29159b`). No migration, no new LLM call. Accepted (per the controller):
"used" = applied in the turns the extraction model saw (R1.1), not the whole session.

1. `summarize-pending.mjs`
   - `judged_through` lives in the `judged_by_extraction` row's `recorded_at` (the snapshot bound the last judgment
     covered: `snapshot_observed_at`, else the task's start). Candidates = distinct ids of this session's
     `recent_injections` with `created_at` in `(judged_through, bound]`, ordered `created_at DESC, id DESC`, that still
     exist in `memories`, capped at 50; text = first 200 chars.
   - `buildSummarizePrompt(transcript, candidates = [])`: no candidates => byte-identical to today; otherwise the
     object form is required and a candidate section precedes the transcript. The judged schema
     (`used_memory_ids: integer[]`, optional) is passed only with candidates (R1.2).
   - After the call: `parseRawLlmOutput`; the field counts only on a non-array object with an array value (`null`, a
     bare array or no field => no row). Keep integers among the candidates, dedupe. In one `BEGIN IMMEDIATE`: merge the
     `judged_by_extraction` row (union of judged ids, `recorded_at = max`) and, when any id was used, the
     `used_by_extraction` row; `injection_source = 'summarize_pending'`, `outcome_locked = 1`,
     `evidence = 'extraction'`, `agent = storableAgent(origin)`. Min id wins. Superseded / skipped tasks write nothing.
2. `recall-report.mjs`: per-memory `used_count`; `extraction: { judged_sessions, judged_memories, used_memories }`;
   `feedback` and `by_agent` feedback counts exclude `summarize_pending` rows (R1.4); text column `used`, one
   `judged by extraction:` line and a note.
3. Tests: `tests/integration/extraction-judged-usage.test.mjs` (fake claude via `CCMEM_CLAUDE_P_COMMAND` = node +
   a recorder script) for spec section 3 items 1-6 and R1.9; existing recall-report expectations gain `used_count`.
4. Mutations in a `git clone --local` copy under `/private/tmp`; then `TMPDIR=/tmp npm test`.
