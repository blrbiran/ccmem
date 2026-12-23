# Extract a conversation in batches; the later statement wins; only a person's words recall

2026-12-24 · Orca session `0bf4bcd6` · base `2b3c093` · amends `2026-12-18-transcript-cursor-design.md` (R2.4/R3.2, the
short-chunk rule) and `2026-12-18-write-time-convergence-design.md` (S2, narrowed) · #698 #742 #743

The owner approved the direction on 2026-12-24, including the change to the #698 observation week.

## 1. What is wrong, measured

Read-only, this machine's store, 2026-12-19 → 12-24, 859 extraction calls over 151 sessions (`summarize_pending_applied`
joined with `converge_shadow` by task):

| conversation chars in the call | calls | items per 1,000 chars | dropped as duplicate | model said "replaces" |
|---|---|---|---|---|
| < 1,000 | 294 | 2.90 | 40 % | 36 % |
| 1,000–2,000 | 181 | 2.36 | 37 % | 22 % |
| 2,000–4,000 | 186 | 1.67 | 31 % | 21 % |
| 4,000–8,000 | 119 | 1.26 | 39 % | 26 % |
| 8,000–14,000 | 48 | 0.63 | 31 % | 17 % |
| ≥ 14,000 | 31 | 0.55 | 38 % | 9 % |

- 55 % of calls read under 2,000 characters: 16 % of the text, 32 % of the items. The prompt has no item limit, so the
  density is not a cap. It is observational: large chunks may hold different conversation.
- A chunk holds 16,000 characters, but a chunk waits only while it holds under 200. Each call costs about 0.089 USD
  (tool-reported, 78.96 USD over the latest 887), much of it the fixed prompt and the rows shown.
- Of the valid `replaces` answers, 641 were dropped by dedup because the new text is close to the text it corrects, and
  the old text stayed (54 of them said `contradict`). 634 of the 642 named a row of the same session. The prompt already
  asks for "the complete updated memory, keeping every still-true detail", so the text thrown away was paid for.
- Of 1,373 prompt recalls in 7 days that match a transcript entry, 930 were for a background task's notice or another
  agent's message, not for a person.

## 2. Rules

- **B1. Text waits at most an hour, and less when a new conversation needs it.** A Stop queues its session for one hour
  later; the Stops that follow join that row. The run extracts everything there is. A session start makes whatever its
  project has waiting due at once.
- **B2. In one session the later statement wins.** A validated `replaces` naming a row this session extracted retires it.
- **B3. A person's words have one definition**, `conversation.mjs`; extraction and recall both read it. (Shipped first,
  commit `a13ce3e`: the prompt hook ranks `personWords(prompt)`; null recalls nothing and records nothing.)

## 3. B1 -- batches

- `summarize.batch_window_ms`, default 3,600,000. Stop queues at `now + window`. The existing merge, `min(existing, new)`,
  makes the first Stop decide and later ones join, so the wait is bounded whatever the session does.
- **Nothing is deferred any more.** A run takes what there is, in chunks of up to 16,000 characters, one per task as today.
  `min_transcript_after_clean`, the 10-minute quiet rule and the `deferred:short_chunk` path go. (`TASK_OUTCOME.DEFERRED`
  stays: stored task rows carry it.)
- **Due at once:** `dueNow(db, projectKey)` sets `scheduled_for = now` on the queued rows of that project's sessions that
  carry no backoff mark, and wakes the daemon. `SessionStart` calls it for every source. A new session has a new id after
  `/clear` and after a handoff, so the project, not the session, is what links the old text to its new reader.
- **A compaction also moves the target.** Mid-turn there was no Stop, so the target is behind the text being dropped:
  on source `compact` the hook first moves it by Stop's own rule (`lastCompleteLineEnd`, `NEXT_TARGET_BYTE_SQL`) and queues.
- **Wake.** A Stop leaves nothing due, so it does not wake the daemon; its debounce, `daemon.wake.now` and `wakeRecently`
  go. `daemon.wake` means "look now" and is written by `dueNow` and `admin cron run`. An idle tick sleeps until the next
  queued row is due, at most 300 s: rows start on time and the 5-minute `OVERDUE` line is not reached by sleeping.
- **Backoff merge, corrected.** A retry merged into a row that is only waiting for its window takes the retry's time; `max`
  is between two backoffs. (Before, the +1 h row would have stretched a 60 s retry to an hour.) `dueNow` and a person's
  `cron run` do not shorten a backoff.
- **Whose failure.** `backendAnsweredSince` compares with the task's start, not its enqueue time, which is now an hour
  earlier.

Simulated on the 864 calls since 12-19, with the real session starts:

| rule | calls | median chars | longest wait |
|---|---|---|---|
| today | 864 | 1,745 | -- |
| window 30 min + project start | 474 (-45 %) | 4,473 | 30 min |
| **window 60 min + project start** | **402 (-53 %)** | **5,421** | **60 min** |
| full chunk or 30 min quiet (first draft) | 384 (-56 %) | 5,618 | none |

The first draft saved 3 points more and had no bound: a session with a hook every 20 minutes and little prose never goes
quiet. It also needed a deferral, a flush flag and its merge rules.

**Cost.** Another already open session sees a new memory up to an hour later. A transcript deleted inside the hour is lost
(an `observation_gap`, as before, with a wider window).

## 4. B2 -- replace within the session

`converge.mode` gains `apply`, the new default; `shadow` and `off` stay as the way back without a code change.

In `apply`, an item whose op is `replace`, `valid`, gate `pass` is written by one transaction: re-read the target (still
injectable, digest unchanged), insert the new row, retire the old one with `supersedeInTxn(by: 'converge')`. It does not go
through dedup: its nearest neighbour is the row it replaces.

- **Gate**, on top of S1's: the target's `session_id` is this session (`other_session`; the lane is not the test, an own
  row delivered back to its session is in lane `injected`); its source is `auto_inferred` (`source`); the replacement lives
  at least as long (`lifetime`: a dated or temporary item never retires a lasting row, nor a dated row one dated later);
  an episode retires nothing (`type`).
- **A rule stays a rule.** 50 of 744 items typed the correction of a rule `fact`; the type is the model's guess, and a fact
  leaves the stable section. The new row is a rule when either is.
- Trust is not carried over: both rows are `auto_inferred`, trust is derived from source and tags and is derived again
  daily. (Drops C10's trust half; feedback stays with the old id, reachable through `superseded_by`.)
- Any refusal or error puts the item on today's path (dedup, then insert); convergence never fails a task (C7).
- `converge_shadow` keeps its name (retention and readers know it) and gains outcome `replaced`; `mode` says which ran.
- Undo: `ccmem revert <old id>`, as for a replacement a person made. It restores the old row and leaves the new one.
- **Known limits.** The model is shown the session's newest 30 rows; at least 12 sessions this week had more, and their
  older rows cannot be corrected. Two items of one answer naming the same row: the first wins, the second goes to dedup
  (0 of 744 this week).
- **Not in this slice:** rows of another session, triage of unseen near neighbours, the backlog, the weekly audit.

## 5. Before B1 goes live

A replay on a private copy of the store: real sessions of this week, extracted again in batches, compared blind with what
the present way gets from the same text. Budget 10 USD. **B1 ships only if it does not lose durable claims beyond the
noise between two runs of the present way.** B2 is judged separately: does the replacement keep every still-true detail of
the row it retires?

## 6. Tests that must be able to fail

- Stop queues at + window; a second Stop does not postpone it; a run extracts one short line; a run takes every chunk.
- a start of the same project makes the row due and wakes; another project's does not; a backoff is not shortened.
- a compaction mid-turn: text past the last Stop is extracted; a `clear` with a new id: the old session's row is due.
- a Stop during a run that then fails: the retry is due after its backoff, not after the window.
- an idle tick ends when the next row falls due.
- replace: old row superseded, new injectable, `revert` restores, a rule stays a rule; one refusal per gate: pinned,
  user_explicit, other source, orca-correction, other session, edited after shown, project over global, lifetime, episode.
- a write that fails inside the transaction leaves both rows as they were and the item goes on today's path.

## 7. Observation week

The #698/#742/#743 week that started 2026-12-19 ends when B1/B2 go live; its rows are saved as the baseline
(`~/.claude/ccmem-eval/2026-12-24-s1-baseline/`), and a new week starts then.

## 8. Rollback

No migration. `converge.mode: 'shadow'` stops replacing; `batch_window_ms: 0` extracts per turn again. A replaced row is
restored by `ccmem revert <old id>`; `ccmem audit list --action memory_replaced` lists them.

## 9. Independent review, 2026-12-24

One reviewer, read-only, before implementation: 1 blocker, 5 major, 7 minor. Taken: the flush missed the text being dropped
(§3, target move and project scope); a dated row could retire a lasting one (§4 `lifetime`); the window stretched backoffs
(§3); unbounded wait (§3, the window replaced the quiet rule); the idle tick met the overdue line (§3); trust carry-over
dropped; lane is not the session; the 30-row limit stated; failure attribution by start time; `<command-name>` anchored
(B3). `revert <new id>` never worked and is no longer claimed. The flush-flag findings fell with the flag. Two items naming
one row: stated as a limit, not handled.

## 10. Correction, 2026-12-24: B1 did not pass, B2 ships alone

Replay of four real conversation segments (27 production calls, 6-7 per segment), private outputs in
`~/.claude/ccmem-eval/2026-12-24-batch-replay/`. A blind model judged, for every memory of one arm, whether another arm
states the claim in full, in part or not at all. One judgment per segment; the segments are few, so these are directions.

- Noise, two runs of the present way: 7-13 % of the memories have no counterpart in the other run; 3-5 % of the
  important ones.
- **B1 as specified (16,000 characters, 60 minutes): 18-25 % have none, 7-8 % of the important ones, 30 % of the useful
  ones.** The model writes about as many memories per call however long the text is. This is beyond the noise: B1 is not
  merged. It stays on `work/2026-12-24-batch-extraction`.
- Two variants were tried after seeing that result, on the same segments, so they are leads and no acceptance. A
  6,000-character chunk: 17 % none, 0 % of the important ones, a third cheaper. The full chunk with an instruction to
  return every claim: 8 % none, 2 % of the important ones, 44 % cheaper, and 1.7 times as many memories.
- **B2 on the present per-turn chunks: 33 replacements, all read against the row they retired.** Every correction and
  addition is in the new row; three rewordings dropped a minor detail; no standing rule was lost. B2 ships without B1.
- Cost, from the tool: 10.82 USD, 0.82 over the 10 USD budget. The later arms were started without checking the balance.

Sections 3 and 5-8 describe B1 where they speak of the window, the wake file and `batch_window_ms`; none of that is in main.
Reopening B1 needs new segments, the variant chosen beforehand, and a new budget.
