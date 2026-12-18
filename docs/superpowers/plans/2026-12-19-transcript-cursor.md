# Transcript Cursor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `summarize_pending` extracts each part of a session's conversation exactly once, from a per-session byte cursor over the transcript, with one conversation boundary per host (#742 #743 #746).

**Architecture:** Stop records only a target byte in `session_context` and calls one enqueue helper; the task reads `[observed_byte, target_byte)` streamed, renders conversation text through `conversationText`, extracts one ≤16 K-character chunk, and advances the cursor in the same small transaction as its audit. Supersede machinery, the tail window and `scanTranscript` go.

**Tech Stack:** Node ≥22 ESM (`.mjs`), `node:sqlite` via `scripts/lib/db.mjs`, `node:test`; runner `TMPDIR=/tmp sh scripts/run-tests.sh <files>`.

**Spec:** `docs/superpowers/specs/2026-12-18-transcript-cursor-design.md` — rev1 §2–§3 as amended by Rev2, Rev3, Rev4 and **Rev5** (later rules over earlier). Read the whole spec before Task 1.

Written 2026-12-19, Orca session `d82914f6`, base ccmem main `62d30e4` plus the spec commits on branch `work/2026-12-19-transcript-cursor`.

## Global Constraints

- Extraction input is user prompts plus agent prose only (owner ruling 2026-12-19); tool calls, tool results, thinking, hook context, attachments other than queued prompts never reach the prompt.
- `summarize.transcript_excerpt_max` default 16000 characters; `min_transcript_after_clean` stays 200; `claude_p_timeout_per_task.summarize_pending` 180000 ms.
- One chunk per task; no `chunks_per_task` key.
- Context tail ≤ 1000 characters; legacy/reset seed window 8 MiB; line cap 4 MiB; chunk failure limit 3.
- `ensureSummarizeQueued` is the only writer of queued `summarize_pending` rows (no plain INSERT, no status flip to `queued` anywhere).
- Migration 025 is non-additive: hooks stay read-only until `ccmem admin migrate`; the daemon must be stopped to migrate.
- Every new criterion is red on the base (absent feature) or under a named mutation; record which in the commit body.
- Tests never touch the real `~/.claude/ccmem` (use the runner's temp data root).

## Review Focus

- A user correction typed while the agent works (queued attachment) must be extracted — Task 1 fixture.
- A transcript rewritten/truncated by the host (compaction, `/clear` into the same file) must not lose or double-extract text — Task 4 reset tests.
- A session whose chunk fails every time must not stall later text or re-pay forever — Task 4 failure test.
- A live database with legacy queued rows from two sessions must migrate without violating the new unique index — Task 3 migration test.
- A Stop arriving while a chunk is running must neither create a second queued row nor drop the newer target — Task 3/4 concurrency test.

---

### Task 1: One conversation boundary per host (#746, R4.1, R5.1, R5.3, R5.4)

**Files:**
- Create: `scripts/lib/transcripts/conversation.mjs` (shared: `CCMEM_MARKERS`, `stripClosedBlocks(text)`, `startsWithCcmemMarker(text)`, `NON_CONVERSATION_PREFIXES`)
- Modify: `scripts/lib/transcripts/claude-code.mjs` (replace `stripHostInstructions`/`HOST_INSTRUCTION_OPENINGS` with `conversationText(entry)`), `scripts/lib/transcripts/codex.mjs`, `scripts/lib/transcripts/omp.mjs` (import markers from the shared module; `includes` → start-of-text after strip)
- Test: `tests/unit/conversation-text.test.mjs`; rewrite the hook-context assertion in `tests/integration/summarize-host-instructions.test.mjs`

**Interfaces:**
- Produces: `conversationText(entry, agent) → { role: 'user'|'assistant', text: string } | null` exported from `scripts/lib/transcripts/conversation.mjs`, dispatching to the Claude Code rule for raw entries and to the normalized shape for codex/omp/pi entries.

- [ ] **Step 1: Write failing tests** with fixtures copied from real shapes (structure only): `api-request-blob` (system/user/assistant items), `attachment` hook_additional_context, `attachment` queued_command prompt (accepted, text = `attachment.prompt`), user with `tool_result` part + `toolUseResult`, `isMeta`, `isCompactSummary`, `isSidechain`, `origin.kind` `peer`/`task-notification`/`plugin`, user text starting `<local-command-stdout>`/`<task-notification>`/`<bash-stdout>`/`<bash-input>`, a queued attachment with `isMeta:true` (rejected), assistant `isApiErrorMessage`, `[Request interrupted by user]`, slash command entry (only `<command-args>` text kept), assistant with `tool_use`+`thinking`+`text` (only text), user text with a closed reminder (removed) and with an unclosed `<system-reminder` (kept), user prompt that quotes ccmem output mid-text (kept) vs one starting with `=== ccmem: ` (dropped). Assert exact `{role,text}` or `null` per fixture.
- [ ] **Step 2: Run** `TMPDIR=/tmp sh scripts/run-tests.sh tests/unit/conversation-text.test.mjs` → FAIL (module missing).
- [ ] **Step 3: Implement** per spec rules 1–5 + R5.1/R5.3/R5.4. Delete `stripHostInstructions` and its callers' use (the summarize excerpt switches in Task 4; until then keep the call site compiling by routing it through `conversationText`).
- [ ] **Step 4: Run** the new test, `tests/unit/v013-recall-loop.test.mjs`, the codex/omp transcript tests and the rewritten integration test → PASS. Mutation: let `api-request-blob` through → red; drop the queued-attachment branch → red.
- [ ] **Step 5: Commit** `fix(summarize): one conversation boundary per host -- prompts and agent prose only (#746)`.

### Task 2: Streamed range reader (R2.5, R4.5, R5.6)

**Files:**
- Modify: `scripts/lib/transcript.mjs` (add `readTranscriptRange`; delete `scanTranscript`, `handleLine`, `parseTranscriptByteRange` once Task 4 no longer calls it)
- Test: `tests/unit/transcript-range.test.mjs`

**Interfaces:**
- Produces: `readTranscriptRange(path, agent, startByte, endByte, { io = fs, maxLineBytes = 4 * 1024 * 1024, bufferBytes = 1 << 20 }) → { lines: Array<{ entry, endByte }>, oversizedLines: number, missing: boolean, size: number }`. Only complete lines (ending in `\n`) before `endByte`; `entry` is the per-agent normalized entry (`normalizeCodexLine` / `normalizeOmpEntry` / raw for claude-code; null entries skipped but their `endByte` still advances position via the last returned line's `endByte`); `.zst` → `missing: true`.
- Produces: `fingerprintBefore(path, byte, { io }) → string` (sha256 hex of the ≤4096 bytes before `byte`).

- [ ] **Step 1: Failing tests**: a 3-line file read from a mid-line start returns only lines after the first newline? — no: ranges always start on a line boundary (cursor values are line ends), so assert exact `endByte`s for `[0, size)` and `[line1End, size)`; an unterminated last line is not returned; a 5 MiB line is skipped, counted in `oversizedLines`, and following lines are returned; reading through a fake `io` with `bufferBytes = 1024` over a 10 KB range never allocates more than the buffer plus the longest line (assert via the fake's `readSync` lengths); a missing file → `missing: true`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** with one fixed read buffer and per-line accumulation up to `maxLineBytes`, discarding to the newline beyond it.
- [ ] **Step 4: Run** → PASS. Mutation: allocate `Buffer.alloc(endByte - startByte)` → the allocation assertion is red.
- [ ] **Step 5: Commit** `feat(transcript): stream a byte range as complete lines with their end offsets (#743)`.

### Task 3: Migration 025, the one enqueue helper, Stop, cron and loop (R2.1, R2.3, R2.8, R3.1, R3.6, R4.4, R5.2, R5.5, R5.8)

**Files:**
- Create: `scripts/migrations/025_transcript_cursor.sql`; `scripts/daemon/tasks/summarize-queue.mjs` (`ensureSummarizeQueued`)
- Modify: `scripts/handlers/stop.mjs`, `scripts/lib/admin/cron.mjs` (the `scanTranscript` call ~L360-373), `scripts/daemon/loop.mjs` (retry ~L389-426, stale-snapshot clause ~L339-399, reclaim ~L445-460, startup sweep), `scripts/lib/config.mjs` (`transcript_excerpt_max: 16000`, timeout 180000)
- Test: `tests/unit/summarize-queue.test.mjs`, `tests/integration/migration-025.test.mjs`, Stop tests updated

**Interfaces:**
- Produces columns on `session_context`: `target_byte INTEGER`, `observed_byte INTEGER DEFAULT 0` (existing rows set NULL in the migration = legacy), `observed_fp TEXT`, `observed_tail TEXT`, `observed_failures INTEGER NOT NULL DEFAULT 0`, `transcript_agent TEXT` (the parser kind Stop used; payload no longer carries it).
- Produces: `ensureSummarizeQueued(db, sessionId, { scheduledFor?, attempts?, mark? } = {}) → { taskId, inserted: boolean }` with exactly R3.1's merge policy (retry/backoff: `scheduled_for = max`, `attempts = max`, `error_excerpt = coalesce(new, old)`; plain Stop: `scheduled_for = min(existing, now)` only when no backoff mark).
- Produces: unique partial index `uniq_tasks_summarize_session_queued` on `json_extract(payload,'$.session_id')` WHERE `type='summarize_pending' AND status='queued'`.

- [ ] **Step 1: Failing tests**: migration on a fixture DB with two sessions × two legacy queued rows → one queued row per session, payload `{session_id}`, `target_byte` = newest row's `transcript_window.endByte`, others `superseded`, existing `session_context` rows have `observed_byte IS NULL`, new rows default 0; a second plain INSERT of a queued row for the same session fails on the index; `ensureSummarizeQueued` twice → one row; a retry with a backoff mark then a plain Stop → `scheduled_for` not shortened; Stop writes `target_byte = max(existing, completeEnd)`, writes `completeEnd` when file size < target, leaves it when the window has no complete line; Stop never calls the deleted `scanTranscript` and reads ≤ 2 MiB + one line of a 20 MB fixture (count bytes through the `io` seam); Stop with `target_byte ≤ observed_byte` enqueues nothing; daemon startup sweep enqueues every session with `observed_byte < target_byte`; a retry while a queued row exists neither throws nor duplicates.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**. Migration order per R3.6 (inside the migration transaction, before the index swap). Every former INSERT/flip of a `summarize_pending` row in `loop.mjs`, `stop.mjs`, `cron.mjs` goes through the helper. Remove the stale-snapshot/supersede clause for this task type and the old `uniq_tasks_summarize_session_seq`.
- [ ] **Step 4: Run** the new tests and every test file that references `last_message_seq`, `transcript_window`, `superseded` or `scanTranscript` (`grep -rl`), updating fixtures to the `{session_id}` payload + `session_context` target → PASS.
- [ ] **Step 5: Commit** `feat(summarize): a per-session target and one enqueue helper; migration 025 (#743)`.

### Task 4: The cursor task (I1–I3, I5, I8, R2.2, R2.4, R2.6, R3.2–R3.5, R4.2–R4.4, R5.2, R5.5, R5.7–R5.9)

**Files:**
- Modify: `scripts/daemon/tasks/summarize-pending.mjs` (replace `readTranscriptExcerpt`, `supersedeIfNewerTaskExists`, `newerSnapshotClause`, `olderSnapshotClause`, the `short_session` and `incomplete-snapshot` branches)
- Test: `tests/integration/summarize-cursor.test.mjs`; update `tests/unit/v015-transcript-excerpt-window.test.mjs` to the unread-prefix semantics

**Interfaces:**
- Consumes: `conversationText` (Task 1), `readTranscriptRange`, `fingerprintBefore` (Task 2), `ensureSummarizeQueued` and the columns (Task 3).
- Produces: `runSummarizePending(db, task, { insert, classifyOp, readShownSet, callModel = callClaudeP, now = Date.now })`; `callModel(prompt, opts) → string|null` replaces the `payload.llm_output`/`refiner_llm_outputs` seams (the refiner gets the same seam through `refineContentToLimit`'s options).
- Produces audits: `summarize_pending_applied {task_id, session_id, from_byte, to_byte, chars, context_chars, excerpt_sha256, oversized_lines, inserted_count, skipped_count, restated_count?}`; `summarize_pending_skipped {reason:'empty_range'|..., from_byte, to_byte}`; `observation_gap {reason:'chunk_failed'|'missing_file'|'zst', from_byte, to_byte, failures?}`; `transcript_reset {from_byte, to_byte, reason}`; `summarize_pending_deferred {reason:'short_chunk'}`.

- [ ] **Step 1: Failing tests** (spec §6 as amended): (1) no discarded result — a 2 s fake model, a second Stop during the call, both chunks inserted, no `superseded` row; (2) unread prefix — a turn of 40,000 rendered characters drains in 3 tasks (one chunk each), audits tile `[start,end)` without gap/overlap; (3) once only — three Stops with no new bytes: no model call; (4) crash replay — throw after the model call before the advance: `observed_byte` unchanged, retry covers the same range; (5) failing chunk — always-failing `callModel`: after the 3rd failure one `observation_gap{chunk_failed}`, cursor past the chunk, next chunk extracted, and the fake's call count stays 3 (no 4th call); each failure below 3 re-enqueues with backoff 60 s × 2^(failures−1) and settles `skipped:'chunk_retry'`; a non-retryable error in an ended session (no further Stop) still drains; backend-unavailable/exhaustion errors do not count; (6) reset — rewrite the file before the cursor: reseed by the 8 MiB walk, `observed_tail` cleared, one `transcript_reset`; identical copy at a new inode keeps the cursor; truncation below target handled by the same rule; (7) seed — legacy row (`observed_byte NULL`) extracts only the trailing ≤16 K-character span; a new session starts at 0; (8) short chunk — a 50-character preference defers (`deferred:short_chunk`, rescheduled to last Stop + 10 min) and is extracted by the flush when no Stop arrived; (9) context — the second chunk's prompt carries the first chunk's tail in the `CONTEXT (already processed; do not extract from it)` block, read from `observed_tail` (mutation: read it from the file → I/O-seam byte count exceeds the range → red); private text and reminders never appear in prompt or context; (10) chronology — a backlog's second chunk can `replace` an item its first chunk inserted; (11) stub — no model: stub audit, cursor advances; (12) applied audit has no `transcript_excerpt`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the loop body: read target fresh; seed/reset; read range; render via `conversationText`; cut at an entry boundary ≤ `transcript_excerpt_max` (a single entry over it is cut head+tail by the existing #699 helper); minimum/defer; build prompt with context block (excluded from every size decision); call; insert items as today; then one `BEGIN IMMEDIATE` transaction writing the applied audit and `observed_byte`, `observed_fp`, `observed_tail`, `observed_failures = 0`; if `observed_byte < target_byte` call `ensureSummarizeQueued` and return. On a counted failure (spec R5.2a/R5.2b) the task's own catch increments `observed_failures` (own small transaction) and re-enqueues with backoff, returning `{ skipped: 'chunk_retry' }`; at 3 it writes the gap, advances, re-enqueues and returns `{ skipped: 'chunk_failed' }`. It never rethrows a counted failure, so `loop.mjs` schedules no retry for it. Backend-unavailable/exhaustion errors are rethrown to the loop as today.
- [ ] **Step 4: Run** the new tests plus `hook-safety`, `#496`/`#444` skip/success tests, converge tests, `v015` → PASS. Mutations: re-add the post-call supersede → (1) red; take `slice(-limit)` → (2) red; drop the `to_byte ≤ observed_byte` short-circuit → (3) red.
- [ ] **Step 5: Commit** `feat(summarize): extract each part of a session once from a transcript cursor (#743)`.

### Task 5: Full suite, docs and the #698 correction

**Files:**
- Modify: `docs/superpowers/specs/2026-12-18-write-time-convergence-design.md` (append a named Correction: §8's "4,000-character tail window stays" no longer holds — rev5 cursor), README/config docs mentioning `transcript_excerpt_max` or the tail window
- [ ] **Step 1: Run** the full suite on Node 22: `TMPDIR=/tmp npm test > proof/full.log 2>&1; echo rc=$?`; read it whole. Expected: 0 failures.
- [ ] **Step 2: Commit** `docs(spec): correct convergence §8 for the transcript cursor (#698 #743)`.
