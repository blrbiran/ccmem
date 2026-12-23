# Transcript cursor: extract each part of a session once (#742 / #743, with #744)

Status: draft rev1, 2026-12-18, Orca session `952abb46`, written against ccmem main after `fix(llm): run every claude -p call isolated from the interactive setup`.
Human ruling (2026-12-18, the same session): adopt #743's direction. Write the spec now, have it independently reviewed, and implement after review. The S1 convergence shadow week restarts when the cursor ships, because it should measure the input it will live with.

## 1. Problem

`summarize_pending` extracts memories from a transcript snapshot taken at each Stop.

**What a task reads.**
- The Stop hook enqueues a row with `last_message_seq` and `transcript_window` (a 2 MB tail byte range, `scripts/handlers/stop.mjs:84-108`).
- The task parses that range and keeps the **last** `summarize.transcript_excerpt_max` characters: `joined.slice(-limit)`, 4000 by default (`scripts/daemon/tasks/summarize-pending.mjs:189-219`).
- Only text parts are kept (`transcript.mjs:161-163`).

**Supersede.** A newer queued row for the same session supersedes an older one. This is checked twice:
- before the model call (`summarize-pending.mjs:425`);
- **after** it (`:544`). A Stop that arrives during the ~30 s call discards that call's paid result.

**Measured (2026-12-18, read-only queries on `~/.claude/ccmem/global.db`, last 30 days):**
- 386 `summarize_pending` tasks ended `superseded`. 120 of them ran longer than 5 s, so their model call was paid and then discarded.
- p50 new text per turn was 3,541 characters (production measurement in `tests/unit/v015-transcript-excerpt-window.test.mjs:9-20`). So more than half of turns lose the start of their new text to the 4000-character tail.
- The write-time convergence spec (`2026-12-18-write-time-convergence-design.md` §1.2) found 55–70% of near-duplicate neighbours come from the same session. The overlapping tail re-extracts text that was already extracted.

**Stop hook cost.** Stop also streams the **whole** file once (`scanTranscript`, `stop.mjs:37-41`) only to store `message_count`/`last_seq`. Local transcripts over 1 MB: p50 1.8 MB, p90 10 MB, max 45 MB, at about 1.2 ms/MB. That is waste, not a latency emergency.

**What changed today.** The `claude -p` isolation fix of 2026-12-18 removed the ~360K-token fixed context of every call. A call now costs roughly in proportion to its input. The old argument "one big call is cheaper than several small ones" no longer holds.

## 2. Invariants

- **I1. Each byte range is extracted once.**
  - The cursor (`observed_byte`) advances only in the transaction that records the chunk's result (`summarize_pending_applied` audit plus inserted memories) or its explicit skip.
  - A crash or a failed call leaves the cursor where it was. The retry re-reads the same range.
  - Per-item idempotence on replay still comes from dedup and the convergence session lane, not from the cursor.
- **I2. The window is the unread prefix, never the tail.**
  - A chunk is the complete entries from `observed_byte` onward, rendered and cut at `transcript_excerpt_max` characters at an entry boundary.
  - A single entry longer than that is cut head+tail with a `[… N chars omitted …]` marker; this is the existing #699 helper.
- **I3. A skip advances explicitly.**
  - An empty, short or filtered chunk writes its audit with the byte range and advances.
- **I4. Bounded backlog, visible loss.**
  - If `to_byte - observed_byte` exceeds the backlog cap, the cursor jumps to `to_byte - cap` and writes an `observation_gap` audit with the skipped bytes.
  - The cap is 8 chunks' worth, measured in bytes: 8 × the bytes the last chunk consumed, at least 256 KiB.
  - This jump is the only loss, and it is recorded.
- **I5. Time comes from the content.**
  - A chunk's `snapshot_observed_at` is its last entry's timestamp; the Stop time is the fallback.
  - The #570 feedback watermark and convergence's ordering read it.
- **I6. A rewritten file is not mistaken for the same file.**
  - Stored beside the cursor: `observed_fp`, the sha256 of the up-to-4 KiB before `observed_byte`.
  - If the file is shorter than the cursor, or the fingerprint differs, the cursor resets to `max(0, to_byte - one window)` and a `transcript_reset` audit is written. An identical copy on a new inode keeps its cursor.
- **I7. Stop does O(tail) work.**
  - No whole-file scan. Stop already parses a ≤2 MB tail for the L2/L2.5 inferences.
  - It records `to_byte = endByte` of that window (complete lines only), and counts from that window. For a file up to 2 MB the counts equal today's.
- **I8. One queued row per session.**
  - A partial unique index on queued `summarize_pending` rows by `session_id`.
  - A later Stop extends that row: `to_byte = max(to_byte, new end)`, `snapshot_observed_at` updated. It never adds a second row.
  - A running row is never superseded. The next queued row continues from wherever the running one leaves the cursor.

**Failing observation today.** Two Stops 10 s apart while a 30 s call runs: the first call's result is discarded, and an `audit summarize_pending_superseded` row is written after its usage was recorded in `daemon-cost.jsonl`.

## 3. Design

### 3.1 Data (migration 025, additive except one index swap)

```sql
ALTER TABLE session_context ADD COLUMN observed_byte INTEGER;   -- NULL: not initialised
ALTER TABLE session_context ADD COLUMN observed_fp TEXT;        -- sha256 of ≤4 KiB before observed_byte
DROP INDEX IF EXISTS uniq_tasks_summarize_session_seq;
CREATE UNIQUE INDEX uniq_tasks_summarize_session_queued
  ON tasks(json_extract(payload, '$.session_id'))
  WHERE type = 'summarize_pending' AND status = 'queued';
UPDATE tasks SET status = 'skipped', finished_at = <now>, error_excerpt = 'legacy-payload'
  WHERE type = 'summarize_pending' AND status = 'queued' AND json_extract(payload, '$.to_byte') IS NULL;
```

The update runs before the index is created, because two legacy queued rows for one session would violate the new index. The migration goes through the existing `pendingMigration` path:
- hooks stay read-only until `admin migrate` runs;
- the daemon restarts (#581).

Rollback: stop the daemon and restore the pre-migration backup that the migration path already takes. The new columns are ignored by older code.

### 3.2 Stop

1. Parse the tail window (unchanged).
2. Compute counts from the window (I7).
3. Upsert `session_context`, without touching the cursor columns.
4. Upsert the queued task with payload `{ session_id, transcript_path, to_byte, agent, origin_agent, snapshot_observed_at }`, extending `to_byte` on conflict (I8).

`last_message_seq` and `transcript_window` leave the payload. Fail-open stays: a failure here drops this Stop's schedule only.

### 3.3 Task

1. Read `observed_byte` and `observed_fp`.
2. If not initialised, seed it:
   - a session with an earlier Stop (`last_seq > 0`): seed at the start of the last chunk-sized span before `to_byte`. The first post-upgrade task then reads the same text the old tail would have, and older text is treated as already extracted;
   - a new session: seed at 0.
3. Check the fingerprint (I6).
4. Apply the backlog cap (I4).
5. Loop while `observed_byte < to_byte`:
   - parse complete entries in `[observed_byte, to_byte)`;
   - drop `isMeta` and `isCompactSummary` entries;
   - strip host instructions (#698 Q4) and `<private>…</private>` spans;
   - render the entries;
   - take a chunk of at most `transcript_excerpt_max` characters, ending at an entry boundary;
   - make one model call;
   - in one transaction, insert the results (or record the skip), write the audit with `from_byte` and `to_byte`, and advance `observed_byte` and `observed_fp`.

   The loop processes at most `chunks_per_task` (default 4) chunks, then yields: the queued row's `to_byte` still exceeds the cursor, so the task re-queues itself.
6. The `short_session` skip uses the session's stored `message_count` as today.

Removed:
- `supersedeIfNewerTaskExists`, together with `newerSnapshotClause` and `olderSnapshotClause`;
- the stale-retry clause in `loop.mjs:339-399` for this task type;
- `uniq_tasks_summarize_session_seq`;
- the `.slice(0, lastMessageSeq)` and `slice(-limit)` lines;
- `scanTranscript`'s Stop call. `scanTranscript` itself goes if nothing else reads it; the admin cron path is rewritten to enqueue a `to_byte` row.

### 3.4 Read side (#744, folded in because it is small)

`context-file.mjs` `truncateRows`:
- the char-by-char `slice(0, -1)` loop goes;
- a row that does not fit is skipped whole, and filling continues with later, smaller rows;
- the retrieved budget is what the total budget leaves after the stable block, instead of a second constant;
- size is measured by the formatter's own output.

In production this branch is unreachable, because a memory is at most 500 characters. The change removes an inconsistency, not a live bug.

## 4. Alternatives

- **A: keep the tail, add `last_observed_seq`.** Rejected. It keeps the supersede machinery, the head loss and the full scan.
- **B: claude-mem's per-tool-call stream into a stateful model session.** Rejected. It needs an always-on worker, and it loses events when the worker is down, which claude-mem accepts (`SessionMessageBuffer.ts:64-84`). ccmem is daemon-optional and replayable.
- **C: one call per drain over the whole unread range (no chunking).** Rejected as the default. Yield above 4,000 characters per call was never measured (v015 measured 1k–4k), and after the isolation fix a call no longer has a large fixed cost to amortise. `transcript_excerpt_max` stays the per-call size, and the per-chunk audit makes later tuning measurable.
- **D: extract once at session end.** Rejected. Long sessions exceed the window, and memories would appear only after a session ends.

## 5. Interaction with S1 convergence (#698)

- Convergence keeps its role: it catches restatements across sessions, and makes a replayed chunk harmless.
- Its spec §8 premise ("the 4,000-character tail window stays") becomes false. A named Correction is appended to that spec when this ships.
- The S1 shadow observation week, which feeds the Q5 histogram and the S2 decision, restarts on the deploy date. Data from before the deploy is labelled tail-window input.

## 6. Verification (each criterion red on the base first; Node 22 full suite plus a hook budget check)

1. **No discarded result.** A fake model takes 2 s. A second Stop during the call. Both chunks' results are inserted, and there is no `superseded` row. Mutation: re-add the post-call supersede → red.
2. **Unread prefix, not tail.** One turn writes 10,000 characters of new text. Three chunks are extracted in order, and their audits' byte ranges tile `[start, end)` with no gap or overlap. Mutation: take `slice(-limit)` → red.
3. **Once only.** Three Stops with no new bytes enqueue nothing new and make no model call. Mutation: drop the `to_byte ≤ observed_byte` short-circuit → a call → red.
4. **Crash replay.** Throwing after the model call and before the commit leaves `observed_byte` unchanged. The retry covers the same range.
5. **Gap.** A backlog over the cap writes one `observation_gap` audit naming the skipped bytes, and the cursor lands at `to_byte - cap`.
6. **Reset.** Rewriting the file with different content before the cursor triggers a reset and a `transcript_reset` audit. A byte-identical copy at a new inode keeps the cursor.
7. **Seed.** An upgraded session with `last_seq > 0` extracts only the last chunk-sized span on its first task. A new session starts at 0.
8. **Stop does no whole-file scan.** A 20 MB fixture Stop never calls `scanTranscript`; this is pinned with a spy. The hook stays inside its existing p50 budget (`hook-safety.mjs`).
9. **Filters.** `isMeta`, `isCompactSummary` and `<private>` content never reach the prompt.
10. **#744.** A row longer than the remaining budget is skipped whole, and a later smaller row still fits. No output row is a prefix of a stored memory.
11. **Migration.** The old queued rows are settled `legacy-payload`. The new index rejects a second queued row for one session.

## 7. Cost and risks

- **Calls per turn.** A turn with more than 4,000 characters of new text now makes ⌈n/4000⌉ calls, where today it makes one call over the tail.
  - After isolation, a call costs about its input: roughly 1.5k–2.5k tokens of prompt plus the chunk.
  - The expected 30-day spend is far below today's. Measure it in `daemon-cost.jsonl` over the first week; report calls per day against the current ~113 per day.
- **Test migration.** About 18 test files reference `last_message_seq`, `transcript_window` or supersede. Most are fixture construction and move to a `to_byte` builder.
- **Other agents' transcripts.**
  - **Codex** `.zst` rollouts parse to 0 entries today, and that does not change.
  - **omp/pi** tree transcripts: a byte range observes the appended entries on whatever branch they are on. A branch switch re-observes nothing, which is the intended reading of "once".

## Rev2: independent review of rev1 (2026-12-18, same session)

The SQLite behaviour was checked on Node 22.13.1, 22.23.4 and 24.22.3. Where this section and rev1 differ, this section rules.

**R2.1 The target lives in `session_context`, not in the task payload (the review's simpler design; fixes B2, S4, S6).**
- Columns:
  - `target_byte`: the newest complete-line end Stop has seen;
  - `observed_byte`;
  - `observed_fp`.
- A queued row's payload is `{ session_id }` only. It never changes, so there is no max-merge, no stale payload and no legacy-payload branch.
- One helper, `ensureSummarizeQueued(db, sessionId)`, does `INSERT … ON CONFLICT(<partial index>) DO NOTHING`. Every path that wants work done calls it:
  - Stop;
  - a retry;
  - a task that yields after `chunks_per_task`;
  - `admin cron run`;
  - the reclaim of an orphaned running row;
  - a daemon startup sweep that enqueues every session with `observed_byte < target_byte`.
- No path ever does a plain INSERT or a status flip to `queued`. This is the fix for the retry that would otherwise hit the unique index and stop the daemon (loop.mjs:396-399, :589-591, :633-641).
- The task reads `target_byte` fresh from `session_context` when it starts, and again before each chunk.

**R2.2 At-least-once, stated honestly (fixes B1).**
- Items commit as today: refine, embed, the convergence helpers and their own transactions are all unchanged.
- After a chunk's items, one small transaction writes the `summarize_pending_applied` audit (with `from_byte`/`to_byte`) and advances `observed_byte`/`observed_fp`.
- A crash between the two replays that chunk. Dedup, the convergence session lane and the exact-hash lane absorb a replayed item. This is the same guarantee replay has today, and criterion 4 tests it.
- No write lock is held across a model call or an embedding.

**R2.3 The seed is decided in the migration (fixes B3).**
- `ADD COLUMN observed_byte INTEGER DEFAULT 0`, then `UPDATE session_context SET observed_byte = NULL` for the rows that exist at migration time.
- A NULL row is legacy. Its first task seeds at the start of the trailing span whose rendered text reaches `transcript_excerpt_max` characters, measured by walking entries back from `target_byte` (bytes come from R2.5).
- Every row created after the migration starts at 0. No hook changes.

**R2.4 Short turns wait; chunks carry context (fixes B4).**
- **Waiting.** A chunk whose rendered text is below `min_transcript_after_clean` (200) does not advance the cursor. It waits for more text. The startup sweep and a quiet-period flush (no Stop for 10 minutes) process it as-is, so a one-line preference such as "always use pnpm" is still extracted on its own.
- **Context.** Each chunk is preceded by up to 1,000 characters of already-observed text in a block labelled `CONTEXT (already processed; do not extract from it)`. The prompt instruction names that block.

**R2.5 Entries come with byte offsets, and ranges walk no branch tree (fixes S2, S3).**
- A line iterator yields `{ entry, endByte }`. It normalizes per line with the existing `normalizeCodexLine` / `normalizeOmpEntry`.
- A chunk ends at an entry's `endByte`.
- For omp/pi, a range observes appended lines whatever branch they are on: `activeBranch` is not applied to ranges.
- `parseTranscriptWindow` returns `completeEnd` (the byte after the last newline), and Stop stores that as the target. The task clamps to the last newline again before it reads.

**R2.6 Time and chronology (fixes S5).**
- A chunk's `snapshot_observed_at` is its last entry's timestamp. The codex/omp normalizers now carry timestamps through.
- The convergence chronology gate (converge.mjs:111) compares against processing time, not content time, so a backlog's second chunk can still `replace` what its first chunk just inserted.
- The #570 judgment watermark advances to the chunk's content time.

**R2.7 The backlog cap is a fixed byte count (fixes S6).** `summarize.backlog_cap_bytes`, default 2 MiB: the Stop window, which the cursor can never see beyond anyway.

**R2.8 The migration converts queued work instead of dropping it (fixes S1).**
- Order:
  1. For each session, the newest queued legacy row becomes `{ session_id }`, and `target_byte` takes its `transcript_window.endByte` (NULL meaning the end of the file at run time).
  2. The other legacy queued rows are settled `superseded`, which both CHECK shapes accept.
  3. Drop the old index.
  4. Create the new one.
- No `'skipped'` status is written, because the legacy CHECK rejects it.

**R2.9 Verification corrections (S7).**
- Criterion 8 counts the bytes read through the `io` seam that `parseTranscriptWindow` already takes. A 20 MB fixture's Stop reads at most 2 MiB plus one line.
- Criterion 3 compares Stop's enqueue against the cursor: Stop enqueues nothing when `target_byte ≤ observed_byte`.
- Criterion 4 also covers a daemon crash through the reclaim path.
- New criteria:
  - a retry while a queued row exists neither throws nor duplicates;
  - a 50-character preference turn is extracted after the quiet flush;
  - a backlog's second chunk can `replace` an item from its first chunk.
- Criteria 4–7 are red on the base because the feature is absent, not because of a mutation.

**R2.10 #744 is its own commit** with its own criterion: one greedy pass over measured row sizes, with a row that does not fit skipped whole. The retrieved budget uses the actual stable size; `RETRIEVED_MAX_BYTES` is already derived from it (context-file.mjs:25).

**Implementation status (2026-12-18).** Not implemented in this session. The design changed materially in rev2, and the human's rule for this round is "spec → independent review → plan → implement". A rev2 re-review is the next step, then the plan.

## Rev3 — second review ("no Blocking findings"; 2026-12-18). Rules over rev2 where they differ.

- **R3.1 `ensureSummarizeQueued(db, sid, { scheduledFor?, attempts?, mark? })` is the one place that defines the schedule policy.**
  - A retry or backoff merges as `scheduled_for = max`, `attempts = max`, and `error_excerpt = coalesce(new, old)`. This keeps `UNAVAILABLE_RETRY_MARK<n>`, `EXHAUSTED_RETRY_MARK<backend>:` and `RETRY_ATTEMPTS_MAX` working (loop.mjs:14, :396-426; backend-state.mjs:333-349).
  - A plain Stop merges as `scheduled_for = min(existing, now)` only when the row carries no backoff mark. A Stop therefore never shortens a backoff.
  - Retry and reclaim read only `payload.session_id`, never the whole legacy payload.
- **R3.2 Quiet flush without a scanner.**
  - A task that declines a non-empty chunk below the minimum re-enqueues through the helper with `scheduledFor = lastStopAt + 10 min`, and settles `deferred:short_chunk`. Health reads ignore that outcome (loop.mjs:498-516).
  - When the deferred row runs, it flushes the chunk if no Stop arrived since; otherwise it defers again.
  - The startup sweep's `observed_byte < target_byte` is NULL, and so excludes, a legacy row or a row with no target. That is intended.
- **R3.3 A range always terminates.**
  - An empty rendered range advances with a skip audit (rev1 I3).
  - A missing file, a file truncated below the target, or a codex `.zst` rollout sets `observed = target` with a `transcript_reset` or `observation_gap` audit.
  - "Wait" applies only to non-empty text below the minimum, and only until the flush.
- **R3.4 The context prefix is excluded from every size decision.**
  - The minimum check, the chunk cut and `cleanTranscript` metrics count only the new text.
  - The prefix comes from the same filtered render (meta, compact summaries, host instructions and `<private>` removed).
  - The `applied` audit carries `context_chars`.
  - New criterion: private text and host instructions placed in the prefix never reach the prompt.
- **R3.5 Chronology.** Processing time replaces content time only when the target was inserted by this session's earlier chunk; cursor order guarantees chronology there. Any other target keeps content time (converge.mjs:111). The #570 watermark stays monotonic (`max`, `recordJudgment` :168).
- **R3.6 Legacy conversion SQL, inside the migration transaction, before the index swap:**
  ```sql
  UPDATE session_context SET target_byte = (
    SELECT json_extract(t.payload, '$.transcript_window.endByte') FROM tasks t
    WHERE t.type = 'summarize_pending' AND t.status = 'queued' AND json_extract(t.payload, '$.session_id') = session_context.session_id
    ORDER BY t.enqueued_at DESC, t.id DESC LIMIT 1)
  WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.type = 'summarize_pending' AND t.status = 'queued' AND json_extract(t.payload, '$.session_id') = session_context.session_id);
  UPDATE tasks SET status = 'superseded', finished_at = :now
  WHERE type = 'summarize_pending' AND status = 'queued' AND id NOT IN (
    SELECT max(id) FROM tasks WHERE type = 'summarize_pending' AND status = 'queued' GROUP BY json_extract(payload, '$.session_id'));
  UPDATE tasks SET payload = json_object('session_id', json_extract(payload, '$.session_id'))
  WHERE type = 'summarize_pending' AND status = 'queued';
  ```
- **Accepted.** A chatty session can occupy the serial daemon for up to `chunks_per_task` (4) calls per turn.

**Status.** Spec reviewed twice: rev1 had blocking findings; rev2 and rev3 have none. The plan and implementation are the next session's first ccmem task.

## Rev4 — sizes in conversation characters, no loss path, one conversation boundary (#746); 2026-12-19, Orca session `d82914f6`. Rules over rev1–rev3 where they differ.

Human ruling (2026-12-19, same session): extraction input is the user's prompts plus the agent's prose, nothing else; adopt the rev4 proposals below; spec → independent review → plan → implement.

**Measurement behind this revision** (read-only script over the 300 most recent `~/.claude/projects/**/*.jsonl`, 1,204 turns, turn = from one real user prompt to the next, conversation text filtered by R4.1):
- conversation text is **0.18 %** of transcript bytes; the rest is tool calls, tool results, hook context, `api-request-blob` copies and attachments;
- conversation characters per turn: p50 2,630 · p90 8,490 · p95 11,159 · p99 27,486 · max 34,709;
- transcript bytes per turn: p50 690 KB · p90 6.5 MB · p99 12.1 MB · max 23 MB;
- share of turns over 4,000 / 8,000 / 16,000 conversation characters: 35.1 % / 11.1 % / 2.2 %;
- user prompts are 34 % of the conversation characters, agent prose 66 %.

**R4.1 One conversation boundary per host: `conversationText(entry) → string | null` (#746).**
- It is the only function that turns a transcript entry into extraction text. The chunk render, the minimum check, the context tail (R4.4) and the legacy seed walk all call it; nothing else reads `message.content` for extraction.
- Claude Code rule, in order:
  1. only `type ∈ {user, assistant}` with `message.role === type`; `api-request-blob`, `attachment`, `system`, `summary` and every other type are not conversation (the blob carries hook context that is *not* wrapped in `<system-reminder>`, measured: 268 of 299 system-role blob items in one session are `PostToolUse … hook additional context`);
  2. drop entries with `isSidechain`, `isMeta`, `isCompactSummary`, `toolUseResult`, `origin.kind === 'task-notification'`, or any `tool_result` content part;
  3. user text = string content or `text` parts; assistant text = `text` parts only (no `tool_use`, no `thinking`);
  4. remove every *closed* `<system-reminder>…</system-reminder>` and `<private>…</private>` block (an unclosed opener is kept verbatim, so a user who writes the words is not cut);
  5. a user entry that contains a ccmem marker (`CCMEM_MARKERS`, now exported once from a shared module and used by the Codex parser too) is ccmem's own injected text and is dropped, closing the recall loop for older Claude Code versions that put hook context at the head of a user entry.
- `stripHostInstructions` and `HOST_INSTRUCTION_OPENINGS` are deleted: rule 1 and rule 4 cover the instruction-file reminders (#698 Q4) together with every other reminder.
- Codex and omp/pi keep their normalizers, which already emit only user/assistant prose, and pass through the same rule 4/5 strip. Tool calls stay out for every host.
- Rationale for excluding tool calls and results (owner-confirmed): durable knowledge — decisions, preferences, facts, conclusions — is stated by the user or in the agent's prose; tool output is one-off evidence and the main source of noise and secret leakage.

**R4.2 Every size decision is in rendered conversation characters; byte offsets are positions only.** Replaces I4, R2.7 and verification criterion 5.
- There is no backlog cap and no `observation_gap` for backlog. A task processes at most `chunks_per_task` chunks, then re-enqueues through `ensureSummarizeQueued` and yields; the next task continues at the cursor. Nothing is dropped. The daemon's queue order interleaves other sessions between those tasks.
- Why the byte cap is wrong: at 0.18 % density, 2 MiB of transcript holds about 3.7 K conversation characters; a quarter of turns exceed 2.7 MB, so the cap would fire routinely and its tail-ward jump discards exactly the turn's opening prompt.
- `observation_gap` remains only for R3.3's unreadable cases (missing file, truncation below target, `.zst`).

**R4.3 Chunk size: `summarize.transcript_excerpt_max` default 4,000 → 16,000.**
- 16,000 characters holds 97.8 % of turns in one chunk; 4,000 splits 35 % of turns. After the isolation fix a call costs about its input, so fewer, whole-turn calls cost no more and give the model the turn's full context.
- Not yet measured: extraction quality at 16 K. The value stays a config key; the S1 week reports items per chunk and `converge_shadow` duplicates by chunk size, and the value can be lowered without a migration.
- `chunks_per_task` stays 4 (≤ 64 K characters per task).

**R4.4 The context prefix is stored, not re-read: `session_context.observed_tail TEXT`.**
- After each chunk, the same transaction that advances `observed_byte`/`observed_fp` writes the last ≤ 1,000 characters of that chunk's rendered new text.
- The next chunk's `CONTEXT (already processed; do not extract from it)` block is this column. No backward file read (which at 0.18 % density could need megabytes).
- A reset (I6/R3.3) clears it. Migration 025 adds the column (NULL).

**R4.5 Bounded, streamed reads.**
- The range reader streams `[observed_byte, target_byte)` with a fixed read buffer and yields complete lines with their `endByte`; it never allocates the whole range (local transcripts reach 45 MB). A single long line is accumulated (Claude Code lines up to ~26 MB exist).
- The legacy seed walk (R2.3) reads forward once over `[max(0, target_byte − 8 MiB), target_byte)`, renders with R4.1, and seeds at the start of the trailing span whose text reaches `transcript_excerpt_max`; if the window holds less, it seeds at the window start. It also fills `observed_tail` from the text just before the seed. One-time per legacy session, I/O bounded by 8 MiB.

**R4.6 `target_byte` only moves forward.** Stop writes `max(existing, completeEnd)`; a tail window with no complete line (one line longer than the window) leaves it unchanged.

**R4.7 Verification changes.**
- Criterion 5 becomes: with `chunks_per_task = 1`, a 40,000-character backlog drains in three tasks; the applied audits tile the byte range with no gap; no `observation_gap` is written.
- New #746 criteria, using fixtures copied from real shapes (`api-request-blob` system/user/assistant items, `attachment` hook context, `type:user` with `tool_result` parts and `toolUseResult`, `isMeta`, `isCompactSummary`, `isSidechain`, task-notification, assistant `tool_use`/`thinking`): none of their text reaches the prompt; real user and assistant prose does, exactly once (the blob's duplicate prompt is not counted); an unclosed `<system-reminder` written by a user is kept; a closed reminder inside user text is removed. Mutation: let `api-request-blob` through → red.
- New: `observed_tail` is the context of the next chunk and is cleared by a reset; mutation: read the prefix from the file → the I/O-seam byte count exceeds the chunk's range → red.
- New: `target_byte` never decreases (a Stop whose window has no complete line).
- The `summarize-host-instructions` integration test's assertion that hook context reaches the prompt is rewritten: hook context is not conversation.

## Rev5 — independent review of rev4 (2026-12-19, Orca session `d82914f6`; verdict "revise and re-review", 2 Blocking, 6 Should-fix). Rules over rev1–rev4 where they differ.

The reviewer measured structure only (no prompt contents) over the 40 newest >200 KB and 400 newest (60 days) local transcripts.

**R5.1 (B1) Queued prompts are conversation.** A prompt the user types while the agent is working is recorded only as `type:'attachment'` with `attachment.type === 'queued_command'`, `commandMode === 'prompt'`, `origin.kind === 'human'` (10 of 10 sampled had no matching user entry; they are typically corrections). `conversationText` accepts exactly that attachment shape and reads `attachment.prompt` as user text, then applies rules 4–5. Every other attachment stays out. Criterion: a fixture with only the queued attachment reaches the prompt; mutation: drop the branch → red. Checked: no user text exists only in `api-request-blob`, so excluding the blob is right.

**R5.2 (B2) A chunk that keeps failing cannot wedge a session.**
- `session_context.observed_failures INTEGER NOT NULL DEFAULT 0` counts failed attempts at the current `observed_byte`; the cursor-advance transaction resets it.
- A task failure that is not backend-unavailable or exhaustion (those are the backend's state, not the chunk's) increments it; a timeout counts.
- At 3 the cursor advances past the chunk with `observation_gap {reason:'chunk_failed', from_byte, to_byte, failures}`; the loss is recorded, the session continues.
- Criterion: an always-failing fake backend; after the third failure the cursor is past the chunk, one `chunk_failed` gap exists, and the next chunk is extracted.
- `claude_p_timeout_per_task.summarize_pending` goes 120 s → 180 s because inputs grow up to 4×; the S1 week reports call duration p95 by chunk size.

**R5.3 (S1, N2) Origin whitelist and non-conversation user text.** A user entry counts only when `origin` is absent or `origin.kind === 'human'` (sampled: human 132, peer 53, task-notification 43, plugin 5 — `peer` is another agent). Text whose remainder after rule 4 starts with `<task-notification>`, `<local-command-stdout>`, `<local-command-stderr>`, `<bash-stdout>` or `<bash-stderr>` is dropped; an assistant entry with `isApiErrorMessage` is dropped; `[Request interrupted by user]` is dropped; a slash-command entry (`<command-name>…`) keeps only the text inside `<command-args>`. `isMeta` showed no false positives; image parts were absent in the sample, and rule 3 takes text parts.

**R5.4 (S2) The ccmem marker rule looks at the start, after stripping.** Rule 5 applies after rule 4 and drops an entry only when the remaining text *starts with* a ccmem marker. A user who pastes ccmem output into a prompt keeps the prompt. `transcripts/codex.mjs` and `transcripts/omp.mjs` change from `includes` to the same start-of-text test through the shared helper.

**R5.5 (S3) One reset rule; the target follows a shrunk file.**
- Stop: if the file size is below `target_byte`, it writes `target_byte = completeEnd` (the reset signal); otherwise `max(existing, completeEnd)`; with no complete line, unchanged. This replaces R4.6.
- Reset (fingerprint mismatch, file shorter than `observed_byte`, or target below observed): reseed with the R4.5 walk (start of the trailing span reaching `transcript_excerpt_max` characters before `target_byte`, within 8 MiB), clear `observed_tail`, write `transcript_reset`. This one rule replaces I6's "`to_byte − one window`" and R3.3's "`observed = target`" for truncation. R3.3 still applies to a missing file and `.zst`.

**R5.6 (S4) Bounded line memory.** A line longer than 4 MiB is skipped by discarding bytes to its newline, without accumulating or parsing it, and counted in the chunk audit as `oversized_lines`. The largest sampled conversation entry was 1.9 MB.

**R5.7 (S5) The applied audit stops storing the excerpt.** `summarize_pending_applied` carries `from_byte`, `to_byte`, `chars`, `context_chars`, `excerpt_sha256`, `oversized_lines` and the counts; the excerpt text stays only in the stub audit (no model configured). The audit has no production reader and is not under retention.

**R5.8 Simplifications adopted.**
- `chunks_per_task` is removed: one chunk per task, then `ensureSummarizeQueued` and yield. At 16 K characters one chunk holds 97.8 % of turns, and one chunk per task is the fairest interleaving (the loop snapshots by `scheduled_for`).
- `short_session` (`message_count < 2`) is removed: the conversation filter, the minimum and the quiet flush cover it. Stop's counts become diagnostics only.
- `scanTranscript` is deleted; `admin cron run` calls `ensureSummarizeQueued`.

**R5.9 (N1, N3)** The model call goes through a `deps.callModel` seam of `runSummarizePending` (the `payload.llm_output` / `refiner_llm_outputs` test seams go with the payload; tests pass the seam). With no model configured (stub), the chunk is recorded as a stub audit and the cursor advances. Accepted: the legacy seed re-reads up to one chunk the old tail had already covered; dedup absorbs any repeat.

## Rev5 re-review (2026-12-19): "implementable"; two Should-fix and three Nits folded in here without another review

- **R5.2a (SF1) The failing task itself ends a dead chunk.** The counted failure is handled in `runSummarizePending`'s own catch. On the 3rd failure at one `observed_byte` that task writes the `chunk_failed` gap, advances the cursor to the chunk's `to_byte`, calls `ensureSummarizeQueued`, and returns normally (settles `skipped:'chunk_failed'`); it does not throw, so the loop schedules no 4th call.
- **R5.2b (SF2) The cursor owns retry for summarize.** Every counted failure below 3 re-enqueues through `ensureSummarizeQueued(sid, { scheduledFor: now + backoff })` (backoff 60 s × 2^(failures−1)) and returns `skipped:'chunk_retry'`; the loop's `isRetryableTaskError`/`RETRY_ATTEMPTS_MAX` no longer terminate a summarize task. Backend-unavailable and exhaustion keep the loop's existing backoff marks (R3.1) and do not count.
- **N1** `<bash-input>` joins R5.3's dropped prefixes. **N2** R5.1 also requires `!attachment.isMeta`. **N3** Criteria: after the 3rd failure the fake backend's call count stops growing; an ended session (no further Stop) drains its backlog after a non-retryable error.

## Rev6 — daemon sweep for a lost last Stop (2026-12-19, Orca session `d82914f6` follow-up; #656, #743). Adds to rev1–rev5; changes none of them.

**Gap.** Stop is the only writer of `target_byte`. A Stop whose write is dropped (`database is locked` after `busy_timeout`; `withHookSafety` exits 0) loses nothing when another Stop follows, because the next one raises the target past it. What is lost is the text after the target when no Stop follows: the session's last Stop failed, or the last turn ended without a Stop (Claude Code fires none for a turn the user interrupts). Nothing queues that tail, ever. The single-writer queue (#656) would close this and more; it is deliberately not built now. This closes the one loss path cheaply.

**R6.1 One target rule, two callers.** The CASE that moves `target_byte` (no complete line → unchanged; file size below the target → the complete-line end, the reset signal of R5.5; otherwise `max(existing, completeEnd)`) and the test "the cursor is not at the target → `ensureSummarizeQueued`" live once, in `summarize-queue.mjs`. Stop and the sweep both use them; neither spells the SQL.

**R6.2 The sweep.** From the daemon's tick (`scheduleCronTasks`), at most every 5 minutes, only in mode `active`:
- candidates: `session_context` rows with a `transcript_path`, `updated_at` (the last hook of any kind) inside `summarize.stop_sweep.lookback_ms` (default 72 h) and older than `summarize.stop_sweep.quiet_ms` (default 60 min), excluding a legacy row still waiting for its first cursor Stop (`observed_byte IS NULL AND target_byte IS NULL`, R3.2);
- per candidate one `stat`; skipped when the file is missing, when its `mtime` is newer than `quiet_ms` (the agent is still writing — a long turn, not a lost Stop), or when its size equals the target;
- otherwise the last complete-line end is found by reading the file backwards from its end in 64 KiB steps, bounded by Stop's 2 MiB window (the same bound, so the same answer Stop would compute); no line is parsed;
- the target moves by R6.1 in one `UPDATE … WHERE session_id = ? AND updated_at = <the value read>`: a hook that ran since the candidate read (a live Stop, a new prompt) makes it a no-op, so the sweep never overrides a newer Stop with an older size;
- when the target moved, the session is queued by R6.1 and a `summarize_stop_swept {session_id, from_byte, to_byte, size}` audit is written. The sweep never touches `observed_*` or `updated_at`; the task owns the cursor, seeds, resets and the short-chunk flush exactly as for a Stop.

**R6.3 Cost.** The candidate query scans `session_context` (one row per session, 2,535 rows on the real store 2026-12-19; no index, as for the latency probe's `MAX(updated_at)`; an index would need a migration for a sub-millisecond scan). Measured on the real store read-only 2026-12-19: 25 sessions inside 24 h. A session already at its target costs one `stat` per sweep; one that moved costs one bounded tail read once.

**R6.4 Observability.** `admin daemon status --json` `extraction.stop_swept_24h` counts the audits of the last 24 h. The audit is under audit retention.

**R6.5 Not covered.** A session whose *only* Stop failed has no `transcript_path` (only Stop records it), so the sweep cannot find its file. A turn quiet longer than `quiet_ms` (an agent waiting on a long subagent) can be swept mid-turn; the cursor extracts that part now and the rest after the next Stop — one extra call, no loss or duplicate.

**Criteria.** (1) A quiet session whose file grew past its target: one sweep raises the target to the last complete-line end, queues one row, writes one audit; a second sweep does nothing. (2) A file still being written (`mtime` fresh), a hook newer than `quiet_ms`, a legacy row without target, and a missing file: untouched. (3) A hook between the candidate read and the update: the update is a no-op (mutation: drop the `updated_at` guard → red). (4) The sweep reads at most the bytes after the last newline plus one step, never the file (I/O-seam count). (5) Stop's existing target tests stay green on the shared rule. (6) `stop_swept_24h` counts the audit.

## Rev7 — every hook registers the session's transcript; Stop becomes a hint (2026-12-20, Orca session `c7baf892`; #656). Adds to rev1–rev6; replaces R6.5's first sentence.

**Gap (R6.5, measured).** Only Stop writes `session_context.transcript_path`, and the sweep (R6.2) only looks at rows that have one. A session none of whose Stops landed is therefore never extracted. Measured read-only on the dev store 2026-12-20: of 10 Codex sessions in 48 h, 5 had no `transcript_path`; 2 of those have a rollout file on disk (≈78 KB each) and were never queued. (The Claude Code rows without a path in the same window have no transcript file at all — ephemeral `claude -p` runs — and the pi/omp rows are automated runs with no session file; neither loses anything.)

**Design principle.** The transcript is an append-only log and the daemon is its only reader by cursor. A hook's job is to say once where the log is; Stop is only a "look now" hint. Then no hook write carries anything that exists nowhere else, and a hook write that is dropped (lock held past `busy_timeout`, hook budget exceeded) delays extraction instead of losing it. This is why the single-writer queue that #656 proposed is not built.

**R7.1 One registration, three callers.** `registerSession(db, { sessionId, projectKey, attribution, transcriptPath, parser })` in `scripts/lib/session-context.mjs` is the only upsert of a session's identity columns from SessionStart and UserPromptSubmit; the two copies of `upsertSessionContext` in `session-start.mjs` and `prompt-submit.mjs` are deleted.
- Insert: as today (counts 0, `updated_at`, `agent` = attribution) plus `transcript_path` and `transcript_agent` (the parser) when the hook carried a non-empty path.
- Conflict: `project_key`, `updated_at`, `agent` as today; `transcript_path`/`transcript_agent` are replaced only by a non-empty path (`CASE WHEN excluded.transcript_path IS NULL THEN … ELSE excluded… END`), never cleared.
- It never touches `target_byte` or any `observed_*` column. Stop keeps its own upsert (it also moves the target, R6.1) and its path write is unchanged.
- Hook inputs: Claude Code passes `transcript_path` on every hook event; Codex 0.176.1 carries it in the common input every event shares (`session_id … transcript_path hook_event_name model permission_mode` in the binary's strings; it may be null, e.g. for an ephemeral run — a live capture was not possible because Codex skips untrusted hooks silently); the pi/omp extensions already send `sessionInput(ctx)` (with `transcript_path`) on every event. A host that sends none registers nothing new (today's behaviour).

**R7.2 What follows, with no other change.** A row created after migration 025 has `observed_byte = 0` (column default) and `target_byte = NULL`. Registered, it is a sweep candidate (R6.2 excludes only `observed_byte IS NULL AND target_byte IS NULL`). After `quiet_ms` the sweep moves the target from NULL by R6.1 (`max(coalesce(target, 0), completeEnd)`), queues the session, and the task extracts from byte 0 — exactly what the first successful Stop would have done. A legacy row (`observed_byte IS NULL`) stays excluded even when registered: it is still seeded by its first Stop (R3.2).

**R7.3 Cost.** One more column pair in an upsert the hooks already run (no extra statement, no read). The sweep's candidate set grows by the sessions that had no Stop; each costs one `stat` per sweep inside the 72 h lookback (a missing file is skipped, R6.2).

**R7.4 #656 consequence: the hook write inventory.** What hooks write, and what a dropped write costs:
- `session_context` identity and path (R7.1): idempotent, rewritten by every later hook; a dropped one delays nothing once any later hook lands.
- `session_context.target_byte` and the queued `tasks` row (Stop, R6.1): recovered by the sweep (R6.2/R7.2).
- `recent_injections`, `context_snapshots`, `context_write_log`, `memory_feedback` (injection receipts and the Stop L2 inference), `config_kv` (L2.5 probe), `audit_log`: diagnostics and usage signals; a dropped write is one missing receipt or inference.
- Memories themselves are written only by daemon tasks and by CLI verbs a person runs (which fail loudly).
So "a hook write dropped under a held lock loses memory input" no longer has an instance. #656's queue, idempotency keys, `queue_depth` metrics and old-writer exclusion are not needed for that guarantee; its criteria are rewritten to this inventory plus the end-to-end criterion C3 below.

**Criteria (each red on the base first).**
- C1 A new session whose only hooks were SessionStart and UserPromptSubmit (no Stop), transcript quiet for `quiet_ms`: one sweep queues it and the task's `summarize_pending_applied` audit starts at `from_byte` 0. Mutation: drop the path from `registerSession` → no queue → red.
- C2 A later hook without a path keeps the stored path and parser. Mutation: write `excluded.transcript_path` unconditionally → red.
- C3 End to end: a Stop that fails (the database write throws busy) after a registered prompt; after `quiet_ms` the sweep queues the session and the turn is extracted.
- C4 A legacy row (`observed_byte` NULL, `target_byte` NULL) registered by a prompt is not a sweep candidate.
- C5 `registerSession` never changes `target_byte` or `observed_*` (a row with a cursor keeps it byte for byte).
- Existing Stop, sweep, prompt-submit and session-start suites stay green.

### Rev7 review (independent reviewer, same session): implementable; 0 Blocking, 4 Should-fix, 4 Nits; all taken. Rules over the Rev7 text where they differ.

- **R7.R1 (SF1) One path rule, shared with Stop.** Stop's upsert also wrote `transcript_path = excluded.transcript_path` with `hookData.transcript_path ?? null`, clearing a path (the dev store has 3 Codex rows with `transcript_agent = 'codex'` and no path; omp's Stop takes its path from `event.session_file`, prompt-submit from `getSessionFile()`). The path-preserving assignment is one exported SQL fragment in `scripts/lib/session-context.mjs`, used by `registerSession` and by Stop. Criterion C6: a registered row followed by a Stop without a path keeps its path; mutation: Stop writes `excluded.transcript_path` → red.
- **R7.R2 (SF2) The gap, restated with the right evidence.** The Codex sessions named above never invoked Stop at all (no `stop` metric line); they are probe runs. The real loss is Stop never firing: over 7 days 7 Claude Code rows without a path have a transcript under `~/.claude/projects`, 4 of them interactive sessions with real conversation (10–17 user entries, up to 958 KB) that had `session_start`/`prompt_submit` metrics and no Stop — consistent with an interrupted turn and a quit. Stop's own error rate in `metrics.jsonl` is 2 in 1,295. Accepted consequence: Stop-less automated sessions (SDK/app-server/probe runs with a real file) are now extracted too, about one model call each, scoped to their own project.
- **R7.R3 (SF3) Every registration site is covered.** The four call sites (SessionStart and UserPromptSubmit, each in the legacy-recall and the replacement path) keep their places — their order relative to the context-file write is deliberate — and each calls `registerSession`. C1 runs for both hooks in both modes.
- **R7.R4 (SF4) A path change within one session.** Registration moves `transcript_path` without `target_byte`. The I6/R5.5 reset makes this safe (shorter file or fingerprint mismatch → reseed; at `observed = 0` the new file is read from 0). What the old file still held in `[observed, target)` is not extracted; Stop-only already had this loss, Rev7 only moves it earlier. Accepted.
- **R7.R5 (N3) The sweep's legacy exclusion goes.** `NEXT_TARGET_BYTE_SQL` handles a NULL target and the task seeds a legacy cursor (`observed_byte IS NULL`) exactly as for its first Stop, so a legacy row with a path is swept like any other; one predicate fewer, and R3.2's "legacy waits for its Stop" becomes "legacy is seeded by its first Stop or sweep". The lookback (72 h) bounds how many such rows exist. C4 changes accordingly: a quiet legacy row with a path is swept and its task seeds (`summarize_pending_seeded`) instead of reading from 0.
- **R7.R6 (N1, N4) Inventory and cost, completed.** `recent_injections` also feeds the extractor's used-judgment (its only reader is `recall-report`); the tier-1.5 prelude's DELETEs, the `memory_feedback` UPDATE, the `.ccmem/` context file, the `.git/info/exclude` append, `metrics.jsonl` and the wake file are also hook writes — all regenerable or diagnostic, none memory input. Ephemeral runs (`claude -p` without persistence, `codex --ephemeral`) register a path that never exists: one failing `stat` per sweep for 72 h each, the bulk of the new candidates, negligible.
- **R7.R7 (N2) C3's fault seam.** Stop's upsert throws `SQLITE_BUSY` through the real `withHookSafety` path (exit 0, nothing written); the sweep then recovers the turn.

## Rev8 (2026-12-23, session e9fcad69, base `9da0fd6`): a call that gave no answer is not evidence against its chunk

**Observed.** On 2026-12-22/23 11 calls hit the 180 s timeout while the backend ran at about half its usual speed. R5.2 counted each one, so two chunks (388 and 1,042 characters of conversation) became `chunk_failed` gaps after three attempts within minutes. Replayed the next morning, both were answered in about 10 s: the text was never the problem.

**Amends R5.2 ("a timeout counts").** `claude-p.mjs` marks an error `callFailed` when the call ended without an answer (a timeout or a non-zero exit). Such a failure is counted against the chunk only when another `summarize_pending` task succeeded after this row was queued, which for a retry means since the previous attempt failed. Otherwise the task rethrows and the loop retries it as it does an unavailable backend: no attempt limit, backoff doubling to one hour, cursor unmoved. An unusable answer and a fault while reading or applying count as before. No new state is stored.

**Consequences.** A backend outage delays memories instead of losing them. A chunk that really cannot be answered still ends as a gap, but only once the backend has answered something else between its attempts; on a machine with one active session it is retried at most hourly until then.
