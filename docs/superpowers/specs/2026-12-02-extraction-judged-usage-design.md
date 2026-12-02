# Extraction also judges which injected memories were used (#570)

Status: design. Written 2026-12-02/03 by an implementing subagent of Orca session `9dc99821` (Claude Opus 5.5), on
branch `fix/audit-and-small-batch` (ccmem, from `967c26f`). **No schema migration, no new LLM call.**

## 0. Measured (read-only, `sqlite3 "file:$HOME/.claude/ccmem/global.db?mode=ro"`, 2026-12-03 ~00:30 CST)

| What | Value | Query (abridged) |
|---|---|---|
| `memory_feedback` outcomes | unknown 8,926 · unhelpful 963 · helpful_implicit 2 | `SELECT outcome, count(*) … GROUP BY 1` |
| … by evidence | (none) 8,926 · neg_keyword 905 · assistant_self_correction 58 · assistant_reference 2 | `… GROUP BY evidence` |
| `recent_injections` rows / sessions | 1,472 / 189 (14-day retention) | `count(*)`, `count(DISTINCT session_id)` |
| distinct injected ids per session | avg 35.7, max 140 | `json_each(mem_ids)` grouped by session |
| mean length of an injected memory's content | 300 chars (1,553 distinct ids) | `avg(length(content))` |
| summarize prompt today | instructions ~2.4k chars + transcript excerpt ≤ 4,000 chars (`summarize.transcript_excerpt_max`) | `buildSummarizePrompt`, `config.mjs` |

So the only "was it used" signal (`helpful_implicit`, a verbatim quote or `m<id>` in the reply) fired twice in 14 days;
`recall-report` cannot tell a memory that shaped the work from one that was ignored.

## 1. Design

### 1.1 Candidates (code, no model)

At extraction time, `runSummarizePending` reads this session's `recent_injections` rows, newest first, and keeps the
distinct ids, **at most 50** (`SUMMARIZE_USED_CANDIDATES_MAX`), that still exist in `memories`. Each candidate goes in
the prompt as `m<id>: <content, first 200 chars>`. No candidates ⇒ the prompt and the call are exactly today's.

### 1.2 The same extraction call answers one more question

The prompt gains a short section (only when there are candidates):

> Memories that were shown to the agent earlier in this session (id: text). In "used_memory_ids" list the ids whose
> content the transcript shows the agent actually applied — followed, relied on, or cited. Not ones that were merely
> shown or are on the same topic. [] if none or unsure.

`SUMMARIZE_PENDING_JSON_SCHEMA` gains an optional top-level `used_memory_ids: integer[]` (`synthesized` stays the only
required key, so a backend or a mock that omits it behaves as today).

### 1.3 Code checks and records (no model)

- Parse with the existing `parseRawLlmOutput`; keep only integers that are among the candidates (a hallucinated or
  out-of-list id is dropped); dedupe.
- If the field was present (even `[]`), write/merge **one `memory_feedback` row per session**:
  `injection_source = 'summarize_pending'`, `outcome = 'used_by_extraction'`, `outcome_locked = 1`,
  `injected_ids` = the used ids, `evidence` = `{"by":"extraction","judged_ids":[…candidates…]}`, `agent` = the
  session's agent. A later snapshot of the same session (summarize runs per Stop snapshot) **merges** — union of used
  ids, union of judged ids — so the row says "of the ids ever judged for this session, these were used".
- Field absent (old backend output, mock) ⇒ no row: the session stays unjudged, not "judged unused".
- Distinct from the verbatim signal: `outcome` is not `helpful%`, so `recall-report`'s `referenced` (verbatim) and
  everything that looks for `outcome = 'unknown'` rows (`getLastUnknownFeedback`, L1/L2.5 inference) are unaffected.
  **Trust is not moved** (feedback has not moved trust since #570's first fix; `trust.mjs`).

### 1.4 `recall-report`

Per memory: `used_count` (sessions whose judgment lists it). Totals: `judged_sessions`, `judged_memories` (distinct
judged ids), `used_memories` (distinct used ids). The text report adds a `used` column and one line
`judged by extraction: S sessions, U of J judged memories used`, and a note: "used is the extraction model's judgement
over the transcript excerpt it saw (the last ~4,000 chars): a memory applied earlier in a long session is missed, so it
is a lower bound too, but a different one from `referenced`".

## 2. Cost (estimate from §0, not measured)

Added input per extraction call ≈ candidates × (≤200 chars + ~8) ⇒ **average ≈ 35.7 × ~190 chars ≈ 6.8k chars ≈ 1.7k
tokens; at the cap 50 × 208 ≈ 10.4k chars ≈ 2.6k tokens** (4 chars/token). Output grows by the id list (~10–30 tokens).
Against today's task prompt (≤ ~6.4k chars ≈ 1.6k tokens, plus the backend's own system prompt) this roughly doubles the
task-specific input. No new call is made.

## 3. Tests (each with the mutation that must turn it red; fake claude via `CCMEM_CLAUDE_P_COMMAND`)

1. The prompt the fake claude receives lists the session's injected ids (newest first) and no other session's; at most
   50; each text ≤ 200 chars. Mutations: drop the cap; read all sessions.
2. A used id among the candidates is recorded as one `used_by_extraction` row with the judged ids; an id not among the
   candidates is dropped. Mutation: skip the candidate filter.
3. A second snapshot merges into the same row (union). Mutation: insert a new row each time.
4. Output without the field writes no row. Mutation: treat a missing field as `[]`.
5. No injections in the session ⇒ the prompt has no candidate section (byte-identical to today's builder output).
6. `recall-report` counts `used_count` and the judged totals; `referenced` is unchanged by a `used_by_extraction` row.

## 4. Not in scope

Moving trust from this signal; a separate judging call; judging memories that were never injected.

---

## Revision 1 (same author, after one independent review; supersedes §1–§3 where they differ)

Not implemented in this branch (see "Status of this revision" below). Review findings, all accepted:

- **R1.1 (blocking) Judge only what the excerpt can show.** The excerpt is the last ~4,000 chars *after cleaning*
  (`readTranscriptExcerpt` `.slice(-limit)`), about the last one or two turns, while a session's injections span up to
  20 prompts (`recent_injections.max_per_session`). Candidates become the ids of injections created **after the
  previous judgment of this session** (`judged_through`, the newest injection `created_at` already judged) and at or
  before the task's snapshot, still capped at 50. Only those go into `judged_ids`, so "U of J judged" no longer counts
  "unobservable" as "unused". `used` then means "applied in the turns the extractor saw", not "anywhere in the session"
  — **for the person to confirm**; whole-session coverage would need a separate judging call (§4 rules it out).
- **R1.2 (blocking) Codex strict schema.** `backends/codex.mjs` `strictSchema` makes every optional property required
  and nullable, so codex always returns the field. The extended schema is passed **only when there are candidates**
  (so a call without candidates is byte-identical to today's, schema included); `null` means absent; no candidates ⇒
  never a row, whatever the output says.
- **R1.3 (blocking) Bare arrays.** The prompt still allows "an array or an object"; OMP has no structured output and may
  return an array, losing the field. With candidates the prompt requires the object form; a bare array ⇒ no row.
- **R1.4 Feedback totals.** `recall-report` `feedback.rows` / `by_agent.feedback_rows` / the unknown % exclude
  `injection_source = 'summarize_pending'` rows, which get their own bucket.
- **R1.5 Evidence.** `evidence = 'extraction'` (keeps `GROUP BY evidence` usable); the judged ids go in a second row
  `outcome = 'judged_by_extraction'` whose `injected_ids` are the judged ids (json_each-joinable, no migration).
- **R1.6 Merge.** Read-modify-write in one transaction keyed on (`session_id`, `injection_source='summarize_pending'`,
  outcome); min id wins if two exist; `recorded_at` moves to the latest snapshot; a superseded or skipped task writes
  nothing.
- **R1.7** A fixture where the excerpt contains the injected block verbatim and nothing applies it ⇒ not recorded
  (check first whether `extractEntryText` keeps hook context).
- **R1.8 Cost, re-estimated (estimate).** 28 % of injected memories contain CJK (~1–1.5 chars/token), so the 50-cap case
  is ~4–5k tokens, not 2.6k; with R1.1 the typical candidate list is one or two injections (~6.6 ids each ⇒ ~7–13
  candidates ≈ 0.4–1.5k tokens). 536 applied summarize tasks in 14 days (~38/day; reviewer's read-only count).
- **R1.9 Tests added:** agent attribution via `storableAgent`; `used_by_extraction` rows never picked by the
  `outcome = 'unknown'` readers (`getLastUnknownFeedback`, `inferPositiveFeedback`, `updateNegativePrompt`); a candidate
  deleted from `memories` is dropped; ordering ties `created_at DESC, id DESC`.

**Status of this revision:** design only. The implementing agent stopped here because its context budget (CLAUDE.md
Rule 6) would not cover the implementation and the full gate; no product question blocks it. One point is for the
person to confirm (R1.1's meaning of "used").
