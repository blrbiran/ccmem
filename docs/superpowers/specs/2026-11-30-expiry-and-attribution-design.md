# ccmem #568 + #576 Design — explicit memory expiry and honest attribution

Status: draft for independent review. Scope: issues #568 (time-bound is only a label) and #576
(attribution has no agent/session dimension). Source observation: ccmem main
`docs(handoff): the daemon freshness design`. This document claims no implementation yet.

## Purpose

Two fields promise more than the system delivers:

- `memories.temporal_type = 'time-bound'` reads as "this expires on a date", but there is no
  date column and no reader. Only `permanent` is consumed (`priority.mjs`), so `time-bound` never
  changes behaviour. `llm-prompts/weekly-synthesis-v2.mjs` tells the model to emit it, so the field
  actively misleads.
- Attribution has no agent dimension in the measurement surfaces: `recent_injections` and
  `memory_feedback` carry no `agent`, and `metrics.jsonl` carries neither `agent` nor `session_id`.
  The only agent fact is the `session_context.agent` join, which is unreliable (last writer wins on a
  reused session; a SessionStart-only session has no row).

Goal: make expiry real and explicit-only, and make attribution observable per agent, without
changing default behaviour for existing data or making the daemon write more than it must.

## Alternatives (chosen before the design below)

1. **Infer `expires_at` from the model.** Rejected. A hallucinated date silently deletes a memory.
2. **Auto-expire existing `time-bound` rows by `last_touched_at + half_life`.** Rejected: there is no
   reliable date in those rows, and inventing one is the same silent loss.
3. **Recommended: an explicit `expires_at` with a hard `save --expires` flag, a maintenance pass that
   archives (never deletes) expired rows, retrieval/injection filters, and a diagnose contradiction
   for the legacy `time-bound`-without-date rows; plus a per-write `agent`/`session` stamp on the
   three measurement surfaces.** Explicit input only; existing rows keep today's behaviour until the
   person sets a date or the diagnose row tells them the label is inert.

## Part A — explicit expiry (#568)

### Schema (migration 023)

```sql
ALTER TABLE memories ADD COLUMN expires_at INTEGER;      -- epoch ms, NULL = no explicit expiry
ALTER TABLE memories ADD COLUMN expire_reason TEXT;     -- e.g. 'explicit'
```

Rollback in the file header, the same shape as 022. No rewrite of existing rows.

### Write path

- `ccmem save --expires <ISO8601|+Nd|+Nh|+Nm>` sets `expires_at`. Absent flag: `NULL`, byte-identical
  behaviour to today.
- Refuse `temporal_type = 'permanent'` together with `expires_at` (mutually exclusive semantics).
- `time-bound` without `--expires` is allowed (the model's output still parses), but `admin diagnose`
  reports it as `time-bound-without-expiry` — a label with no effect, now visible.

### Read path (expired is never injected or retrieved)

- `injectable.mjs` adds `AND (expires_at IS NULL OR expires_at > :now)`; the stable cache writers and
  the `selectStableRows` reader already share that predicate, so one term covers all three (this is
  the same lesson as #585).
- `retrieval.mjs`: the FTS, LIKE-fallback and vector candidate SQL each add the same term. A row is
  either expired everywhere or nowhere; the evaluator in the frozen-corpus design measures the loss.
- `list`/`show` keep showing expired rows with their state; only injection/retrieval drop them.

### Maintenance (archive, never delete)

- `daily-maintenance.mjs`: rows with `expires_at <= now` and `decay_status != 'archived'` become
  `decay_status='archived'`, `expire_reason='explicit'`, with an audit row `memory_expired`.
- No hard delete. `forget` stays the only destructive verb, and it archives already.

### Diagnose

- A contradiction row for `temporal_type='time-bound' AND expires_at IS NULL` (count + a saved search),
  so the remaining misleading label is named, not silent.

### Tests

- `save --expires +1s` retrieves now, not after 1.5 s.
- `injection_cache` rebuild after expiry drops the row from `member_ids` (not just from retrieval).
- `permanent` + `expires_at` is refused.
- The migration on a copy: 22 → 23, four columns/terms present, existing rows unchanged, rollback
  restores 22.

## Part B — honest attribution (#576)

### Schema (same migration 023)

```sql
ALTER TABLE recent_injections ADD COLUMN agent TEXT;
ALTER TABLE recent_injections ADD COLUMN session_id TEXT;   -- already has session_id? see note
ALTER TABLE memory_feedback ADD COLUMN agent TEXT;
```

Note (review): `recent_injections` already has `session_id`; only `agent` is missing there.
`memory_feedback` has `session_id`/`injection_source`; only `agent` is missing.
`metrics.jsonl` is a log line, not a table; it gains `agent` and `session_id` keys at write time.

### Write path

- `hook.mjs` already knows `--agent`; `prompt-submit.mjs` and `stop.mjs` pass the resolved agent into
  the `recent_injections`/`memory_feedback` inserts and into the metrics line.
- `memories.origin_agent`: the daemon's `summarize_pending` resolves its run's agent and writes it;
  `save` keeps `NULL` (a person's save has no agent — honest absence, not a guess).

### Diagnose

- `admin diagnose` gains a per-agent line: `agent=<k> sessions=<n> injections=<n> (retrieval
  feedback unknown=<pct>)`, computed by join, with `unknown` shown explicitly rather than folded into
  an average.
- `metrics.jsonl` gains `agent`/`session_id`; the rollup reports per-agent medians instead of one
  blended median.

## Non-goals

- No LLM-inferred expiry. No hard delete. No re-dating of existing `time-bound` rows.
- No change to `temporal_type` semantics for `permanent`/`temporary`.
- No new agent adapters here (that is #577).

## Risks and open questions (for the reviewer)

1. **Migration on a hot database.** The daemon writes `recent_injections`/`memory_feedback` on every
   session. Migration 023 adds columns to two hot tables. The documented order (stop daemon → backup →
   migrate → verify → start) must be rehearsed on a copy; the column-add itself is metadata-only in
   SQLite, but the rehearsal proves the tooling and the copy.
2. **Expiry timing.** `expires_at > now` uses the daemon's clock at maintenance time and the hook's
   clock at read time; a small skew means a row may be readable one moment past its expiry. Accepted
   (a memory expiring a second late is harmless; the opposite — a read path that never sees a row the
   maintenance pass has not yet archived — is also acceptable because both filters agree).
3. **`time-bound` without date is still inert.** The design does not auto-expire it; it only makes the
   gap visible. A future change that re-dates legacy rows needs its own design and a human ruling.
4. **Metrics volume.** Adding two keys to every metrics line is cheap; the rollup must not scan more.

## Acceptance

1. `save --expires` writes a date; an unexpired row retrieves and injects; an expired one does
   neither and appears only in `list` with its state.
2. `injection_cache` rebuild never names an expired row (test reads `member_ids`).
3. `permanent` + `expires_at` is refused; `time-bound` without a date is reported by diagnose.
4. Migration 023 on a copy: 22 → 23, reversible, existing rows byte-unchanged; a fresh `npm test`
   shows the version assertions updated to 23, with `explicit-migration` / `migration-017`'s
   downgrade fixtures carrying the 023 rollback (as they carry 022's).
5. A prompt-submit against a fake agent records `agent` in `recent_injections`, `memory_feedback` and
   the metrics line; diagnose reports per-agent counts with `unknown` explicit.
6. Production is untouched by every test (isolated data root), verified by the existing Rule 17
   snapshot guard.