# Contradiction audit: recently injected pairs first, then a watermark so a finished cycle is not paid again

Status: design. Written 2026-12-02 by an implementing subagent of Orca session `9dc99821` (Claude Opus 5.5), on branch
`fix/audit-and-small-batch` from ccmem `967c26f` (+ the scan fix `b07511d`, same branch).
**No schema migration**: all new state lives in the existing `config_kv` row `contradiction_audit_progress`.
**No default changes**: `cosine_threshold` stays 0.7, `max_llm_calls_per_week` stays 700 (the controller sets config later).

Human ruling carried in (controller's brief, this session): do **not** raise the cosine threshold — the hit rate is flat
between 0.70 and 0.90, so raising it drops real contradictions in proportion. Spend the calls in a better order instead.

## 0. Measured inputs

All read-only (`sqlite3 "file:$HOME/.claude/ccmem/global.db?mode=ro"` or `node:sqlite` with `readOnly: true`),
2026-12-02 ~23:50 CST, code at `b07511d`.

| What | Value | How |
|---|---|---|
| active embedded memories (all scopes) / scopes | 17,474 / 37 | `scratchpad/measure-cycle.mjs` (loads every scope as the audit does) |
| candidate pairs at 0.7, all scopes (= one full cycle) | 740,856 ≈ 24,696 calls at 30 pairs/call | same |
| … of which a member was created in the last 7 days | 33,801 | same (`created_at > now − 7 d`) |
| … of which a member was injected in the last 14 days | 156,051 | same (`recent_injections.mem_ids`, `created_at > now − 14 d`) |
| memories created in the last 7 days | 1,066 | same |
| distinct ids injected in the last 14 days | 1,540 | same; `recent_injections` retention is 14 days (oldest row 2026-11-18) |
| active memories whose `updated_at` moved in the last 30 days | **17,464 of 17,464** | `SELECT count(*) … AND updated_at > now − 30 d` |

The controller's brief (measured earlier the same day) gives 18,814 active memories, 400–1,600 new per week and
739,608 pairs per full cycle; the table above is this session's own re-measurement and agrees to within the day's drift.

**The last row decides one design choice (§2.4):** `revalidation.mjs` stamps `last_scanned_patterns_version, updated_at`
on every active row it rescans, so `updated_at` says "a background scan looked at it", not "it changed". A watermark on
`updated_at` would make every cycle a full cycle.

## 1. Problem

At 700 calls/week a full cycle (~24.7k calls) takes ~35 weeks, and today's order is by memory id: the memories an agent
is actually being shown are no more likely to be checked this month than ones nobody has retrieved for a year. And once a
cycle completes, the next one starts from the first pair again and re-pays all 740k pairs, although almost none changed.

## 2. Design

### 2.1 Two phases per run

`runContradictionAudit` scans every scope (the scan is now ~15 s for the global scope and yields; `b07511d`), applies the
existing filters (30-day alert dedup, person-settled pairs) plus the watermark (§2.4), and then sends batches in this order:

1. **Hot phase.** `hot` = distinct ids in `recent_injections.mem_ids` with `created_at > now − 14 d`, read at run start.
   A pair is hot if at least one member is in `hot` and not yet in `hot_done` (§2.2). Its **owner** is the smallest such
   member id. Hot pairs are sent ordered by (owner, partner id); batches never mix scopes (an owner's pairs all live in
   the owner's scope; a batch is closed when the next pair's scope differs).
2. **Cold phase.** Today's positional order — scope (`global` first, then project keys), then (a.id, b.id) — resuming at
   the positional `cursor`, and skipping every pair with a member in `hot_done` (it was sent in the hot phase).

The cold phase starts only when the hot phase of the same run has sent everything it had. The weekly budget
(`max_llm_calls_per_week`, per lease, shared by retries and manual runs) counts both phases; nothing about the budget,
the consecutive-failure stop, the backend stop or the per-batch skip changes.

### 2.2 Progress state (same `config_kv` key, new fields)

```
contradiction_audit_progress = {
  lease_key, calls,               // unchanged: per-week budget
  cursor,                         // unchanged meaning: last cold pair sent {scope, a, b}, or {scope, MAX, MAX} = scope done
  hot_done: [id…],                // hot owners all of whose pairs were sent this cycle
  hot_partial: {id: partner},     // an owner stopped mid-way: its pairs with partner ≤ value were sent
  cycle_started_at,               // ms; set when a cycle's first run starts
  watermark                       // ms or null; cycle_started_at of the last completed cycle
}
```

A pair is **already sent this cycle** — and skipped by both phases — if any of:
(a) it is positionally at or before `cursor` (scope earlier than `cursor.scope`, or same scope and not past it);
(b) a member is in `hot_done`;
(c) a member `m` has `hot_partial[m] = p` and the other member's id is ≤ `p`.

After each hot batch is sent (success or a skipped failure, exactly as the cold cursor advances today): every owner whose
last pair is in or before this batch moves to `hot_done` (and out of `hot_partial`); the owner of the batch's last pair,
if it still has pairs left, gets `hot_partial[owner] = that pair's partner`. A backend stop does not advance anything
(the batch was not sent), as today.

**Why no pair is lost within a cycle when `hot` changes between runs.** Owners are processed in ascending id order and an
owner joins `hot_done` only after every pair it owns was sent; a pair it does not own has a smaller hot owner, which was
processed (and finished) first. So "member in `hot_done`" ⇒ the pair was sent. `hot_partial[m] = p` with other id
`x ≤ p` ⇒ the pair was in `m`'s list when `m` was processed (if `x` had been a hot, unfinished, smaller owner, `x` would
have finished before `m` started), so it was sent. A memory that leaves `hot` (14 days pass) keeps its `hot_done` /
`hot_partial` entries until the cycle ends, so the cold phase still skips what it already got. The only pairs a cycle can
miss are ones that did not exist (or were not candidates) when the scan passed their position — a memory created while
the cursor was already past its place — and §2.4 picks those up in the next cycle.

**Duplicates** are possible only where today's code also has them (a failed batch is skipped, not retried) — the hot
phase never re-sends a pair the rules above mark as sent.

`hot_done` grows by at most the number of hot owners per cycle (1,540 distinct ids per 14 days today; a 35-week first
cycle could accumulate ~10–20k ids ≈ 100–150 KB of JSON in one `config_kv` row — acceptable; it is cleared when the
cycle completes).

### 2.3 Cycle end

When the cold phase passes the last scope without a stop: `watermark := cycle_started_at`, and `cursor`, `hot_done`,
`hot_partial`, `cycle_started_at` are cleared. The run reports `cycle_complete: true` as today. The next run starts a new
cycle and sets `cycle_started_at := its start time`.

**Legacy progress** (a `cursor` written by `b07511d` or earlier, no `cycle_started_at`): the cycle is treated as having
started at 0, so the watermark it leaves is 0 and the next cycle is a full one. Safe (never skips a pair); production has
no progress row today (`SELECT … WHERE key LIKE 'contradiction%'` returned nothing), so this costs nothing in practice.

### 2.4 Watermark: which pairs a later cycle audits

With `watermark = w` (not null), a pair is a candidate only if `max(a.created_at, b.created_at) > w`.

- **`cycle_started_at`, not the completion time,** because a memory created during the cycle may have landed behind the
  cursor (§2.2) and never been checked; everything created after the cycle began is re-checked next cycle.
- **`created_at`, not `updated_at`** — reversible decision. The brief says "created/updated after the watermark", but
  `updated_at` is bumped on every active row by revalidation (§0: 17,464 of 17,464 in 30 days), so it would select
  everything. Content is never edited in place (no `SET content` anywhere in `scripts/`; a new version is a new row), so
  `created_at` captures new text. **Known gap:** a memory that becomes a candidate again without a new row — `promote`
  (project → global), `alias` (project key change), `resurrect`/`revert`/repair (back to active), a re-embedding by
  `vec-backfill` — meets its unchanged partners only in a full cycle. Remedy if that matters: delete the
  `watermark` field (or the whole `contradiction_audit_progress` row) and the next cycle is full. Not adding a command
  for this (Rule 2); revisit if the gap is observed.

### 2.5 Run record

`contradiction_audit_run` gains `hot_ids` (size of `hot`), `hot_calls` (calls spent in the hot phase) and `watermark`.
Everything else unchanged.

## 3. Expected cost (estimate, from §0; not measured behaviour)

- **Steady state** (incremental cycles): pairs with a member created in the last 7 days = 33,801 ⇒ **~1,130 calls/week**
  at 30 pairs/call, before the dedup and settled filters remove some. Scaling linearly with the brief's 400–1,600 new
  memories/week: **~430–1,700 calls/week**. At the current cap of 700 the incremental cycle keeps up only below ~650 new
  memories/week; above that the backlog grows — but the hot phase means what is left behind is the never-injected tail.
- **First hot phase**: 156,051 pairs ≈ 5,200 calls ≈ 7.4 weeks at 700/week (the hot set keeps changing, so this is an
  upper-bound shape, not a schedule).
- **First full cycle** (no watermark yet): 740,856 pairs ≈ 24,700 calls ≈ 35 weeks at 700/week.

The cap is the controller's to set; these numbers are the input for that, not a recommendation from this spec.

## 4. Tests (each with the mutation that must turn it red)

1. Hot first: with `m3` injected, the first batches are m3's pairs, then the rest positionally.
   Mutation: skip the hot phase → positional order.
2. Cursor stays correct while `hot` changes: budget 2/week, W1 hot={m3}, W2 hot={m1,m3}, W3: every pair sent exactly
   once across the three weeks, cycle complete. Mutations: drop `hot_partial` → a duplicate; drop the `hot_done` skip in
   the cold phase → duplicates.
3. Watermark = cycle start: a global memory created while the cursor is in a project scope is missed by that cycle and
   audited by the next one; nothing else is. Mutations: watermark := completion time → not audited; ignore watermark →
   the next cycle re-sends everything.
4. Legacy progress (cursor, no `cycle_started_at`) completes and the next cycle is full. Mutation: default
   `cycle_started_at` to now → next cycle sends nothing.
5. `contradiction-audit-batch-failure.test.mjs` W3 ("a new cycle starts over") changes meaning: after a completed cycle
   with no new memories nothing is sent; a new memory's pairs are. Mutation: never reset the cursor → nothing ever again.

## 5. Not in scope

Threshold changes (ruled out), cap changes (controller), a per-pair "last audited" table (would need a migration), a
command to force a full cycle.

---

## Revision 1 (same author, after one independent review; supersedes §2.2–§2.5, §3 and §4 where they differ)

The reviewer (a separate subagent given the spec and the code, not the author's conclusions) found three blocking
problems; all three are accepted. The text above is kept as written (it is the record of what was reviewed).

**R1.a — §2.2 rule (b) loses pairs.** "Member in `hot_done` ⇒ pair sent" is false for a memory created after that
owner finished: m5 finishes in week 1; m900 is created and injected in week 3; (5, 900) is skipped by rule (b) in both
phases and waits for the next cycle (~35 weeks) — precisely the new-and-used case the hot phase exists for.

**R1.b — failed batches are lost forever under a watermark.** Today a skipped batch is re-sent in the next full cycle;
with a watermark there is no next full cycle for two old members.

**R1.c — watermark = `cycle_started_at` re-audits most new work.** The next cycle re-sends every pair of every memory
created since the previous cycle began, including the ones the hot phase already sent; §3's ~1,130 calls/week was a
floor, not an estimate.

### R1.1 One per-memory high-water mark replaces cursor, `hot_done`, `hot_partial` and the timestamp watermark

```
contradiction_audit_progress = {
  lease_key, calls,                   // unchanged: the per-week budget
  threshold,                          // cosine_threshold the marks were built with
  sent: { <scope>: { <id>: <hwm> } }, // every candidate pair (id, x) of this scope with x <= hwm was sent
  retry: [[scope, a, b], ...]         // pairs of failed batches, sent once more at the start of the next run
}
```

A pair (a, b) in scope s is **sent** iff `sent[s][a] >= b` or `sent[s][b] >= a`. Nothing is ever "a new cycle": a
pair that was sent stays sent. That is the watermark — per memory instead of one timestamp — and it answers R1.a and
R1.c together: a memory created later has a larger id than any mark written before it existed, so its pairs are pending
exactly once, whichever phase sends them.

**Order of a run** (pending = candidate, not sent, not alerted within the dedup window, not settled by a person):
1. `retry` pairs that are still candidates and still pending (R1.b). A retried pair that fails again is dropped and
   counted (`retry_dropped` in the run record) — a poison pair must not be retried forever. `retry` is capped at 600
   pairs (20 batches); overflow is dropped and counted the same way.
2. **Hot owners**: ids injected in the last 14 days, grouped by scope (global first, then project keys), ascending id.
3. **Cold owners**: every other id, same grouping, ascending id.

An owner's pending pairs are sent ordered by partner id. Batches never mix scopes and are otherwise filled across owners
(so the cold phase spends calls exactly as today's positional order did). After a batch is **sent** (success, or a
skipped failure — whose pairs go to `retry`), for each owner in it: if its last pending pair was in this batch,
`sent[s][owner] = max id loaded in scope s this run` (finished), otherwise `sent[s][owner] = last partner sent`
(partial). A backend stop marks nothing (the batch was not sent), as today.

**Why no pair is lost.** Within a scope owners are processed in ascending order, hot before cold. A finished owner's mark
is the scope's max loaded id, so it covers exactly the partners that existed when it finished; a later memory has a
larger id and is not covered (R1.a). A partial mark p covers partners ≤ p of that owner, which were all in its sorted
list and sent. A pending pair (m, x) with x < m and x not finished cannot exist when m is processed in the same order
(x was processed first) — except that x became hot only now, in which case x is processed now and the pair is still
pending, so it is sent once.

**Scopes are the map's first key** (R1 SHOULD-FIX 5): a memory moved by `promote` or `alias` has no marks in its new scope,
so its new partners are pending.

**`cycle_complete`** in the run record now means "no pending pair was left when the run ended".

### R1.2 What resets the marks

- `cosine_threshold` differs from the stored `threshold` ⇒ `sent` and `retry` are dropped (a lower threshold creates
  candidates the marks claim to cover). Reviewer SHOULD-FIX 4, cheap half.
- A progress row from before this revision (has `cursor`, no `sent`) is ignored: the first run starts a full pass. Prod
  has no progress row (§2.3), so this costs nothing.
- **Remaining gap — reversible decision, put to the person in the report:** marks are by id, so a memory that becomes a
  candidate again without a new id against partners it was never compared with — `resurrect` / repair back to active
  (partners created while it was archived), or a `vec-backfill` re-embed — is not re-compared until someone deletes the
  `contradiction_audit_progress` row (the next run is then a full pass). The literal brief said "created/updated"; using
  `updated_at` instead would make every run a full pass, because revalidation bumps it on every row (§0).

### R1.3 Scan cost (measured, read-only, prod, code at `b07511d` + this session's measurement script)

All 37 scopes, 17,479 embedded memories, 740,895 candidate pairs at 0.7: **38.7 s** wall (load average 7–8), peak RSS
**287 MB** with pairs released per scope. A run now scans every scope (hot owners can be anywhere); it keeps only pending
pairs, so steady-state memory is small and a first pass holds at most ~741k small pair objects plus the scope rows.

### R1.4 Expected cost (estimate from §0's counts — not measured behaviour)

Each pair is sent once (R1.1), so the steady state is the pairs new memories bring: **33,840 pairs/week with a member
created in the last 7 days ⇒ ~1,130 calls/week** at 30 pairs/call (dedup and settled filters remove a few). Scaling
linearly over the brief's 400–1,600 new memories/week: **~420–1,690 calls/week**. **At the current cap (700/week) the
audit does not keep up above ~660 new memories/week; this week's 1,071 is above that, so the pending backlog grows by
~430 calls' worth a week.** What is left behind is never-injected memories, because hot owners go first. The first pass
over the existing 740,895 pairs is ~24,700 calls ≈ 35 weeks at 700/week, hot owners (156,066 pairs ≈ 5,200 calls)
first. The cap is the controller's to set.

### R1.5 Tests (replace §4)

1. Hot first: with one id injected, its pairs are sent before any other. Mutation: skip the hot phase → red.
2. Cursor correctness while `hot` changes: 6 memories, budget 2/week, hot set changes so that an owner is partial when a
   smaller id becomes hot; over the weeks every pair is sent exactly once. Mutations: finished mark = owner's last
   partner instead of the scope max; drop partial marks → duplicates.
3. R1.a: an owner finishes; a later memory similar to it is created and injected; the pair is sent in the next run.
   Mutation: a timestamp-free "finished ⇒ all partners" rule (mark = +∞) → never sent.
4. R1.b: a failed batch's pairs are sent at the start of the next run, and dropped (counted) if they fail again.
   Mutation: no retry list → never re-sent.
5. After everything is sent, a run sends nothing; a new memory's pairs are then sent once (replaces the W3 assertion in
   `contradiction-audit-batch-failure.test.mjs`). Mutation: ignore the marks → everything re-sent.
6. Threshold change resets the marks. Mutation: skip the reset → nothing sent.
7. Scope move: a memory moved to another scope meets its new partners. Mutation: a scope-less map → not sent.

### R1.6 Correction found while writing test 7 (same author, before implementation was committed)

R1.1's sentence "a memory moved by `promote` or `alias` has no marks in its new scope, so its new partners are pending" is
**wrong**: the partners' own marks cover it. A finished owner's mark is the scope's max id at that time, and a memory
that joins later **with a smaller id** (promote, alias, and also resurrect / repair back to active) falls under it,
although it was never compared. Fix, still no migration:

- the progress row also keeps `members: {scope: [ids loaded last run]}` and `entered: {scope: [ids]}`;
- a run marks as **entered** every id now in a scope that was not in last run's member list and is ≤ that list's max
  (a larger id is simply new and already pending), and deletes the entered id's own old mark;
- other members' marks do not vouch for a pair with an entered member; the entered member owns all its pairs; it leaves
  `entered` when it finishes as an owner (or has nothing left to send). Marks of ids that left the scope are pruned.

This also closes R1.2's resurrect/repair gap. **Remaining gap (reversible decision):** a `vec-backfill` re-embed of an
existing row changes its candidate pairs without changing its id or scope; it is re-compared only if someone deletes
the `contradiction_audit_progress` row. Rows in a scope with fewer than two embedded memories are not tracked (no pairs).
The JSON row now holds up to ~17.5k member ids plus ~17.5k marks (a few hundred KB), written once per batch.

## Correction (2026-12-18, #698)

Superseded in production by the bounded audit. Prod 2026-12-13 showed the all-pairs candidate set (~790k pairs over ~20k
memories) could not be finished at 700 calls a week (~750k still pending after a full week, ~3.6 h of daemon time per
run) while the 2,735 alerts it produced were never acknowledged. The per-memory marks, the hot-first order and the
next-run retry of failed batches described above were removed. The audit now checks only memories written in the last
`contradiction.audit.recent_days`, each against its `neighbours_per_memory` nearest memories, closest pairs first, within
`max_llm_calls_per_week` (default 100). The text above is kept as the record of the earlier design.
