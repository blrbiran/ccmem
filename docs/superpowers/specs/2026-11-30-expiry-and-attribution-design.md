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
6. Production is untouched by every test (isolated data root). The runner (`scripts/run-tests.sh`) gives every test a
   temp HOME/data root/TMPDIR; there is no snapshot-diff guard for the real `~/.claude/ccmem` today, so this criterion says
   "the runner's temp root isolates every test", not "verified unchanged".

## Review corrections (independent subagent, against HEAD)

A read-only review against HEAD verified the column claims and the shared `injectableWhere` (exactly three call sites:
`injection-cache.mjs:19`, `:43`, `context-file.mjs:234`), the upgrade order (`README.md:259-268`, `db.mjs:748,822`), and
that 023 is the next free number. It also corrected the following; this section supersedes the text above wherever they
disagree.

### Critical

- **C1 — the expiry predicate must be bindless.** The cache writers bind zero or one positional parameter
  (`injection-cache.mjs:20` `.all()`, `:44` `.all(projectKey)`, `context-file.mjs:235` `.all(JSON.stringify(ids))`), so a
  named `:now` (unbound → NULL) would drop every row that carries a date, and a bare `?` breaks those calls. Write the term
  with a literal: `AND (expires_at IS NULL OR expires_at > (strftime('%s','now') * 1000))`. The same literal goes in every
  retrieval statement. A golden test where every row has NULL still passes (all existing fixtures are NULL); the failure
  mode is a useful canary.
- **C2 — a SessionStart-only session DOES get a `session_context` row.** `session-start.mjs:129` upserts it (function at
  `:55-73`), as prompt-submit and stop do. The real defect is only last-writer-wins on a reused session; say that, not
  "no row".
- **C3 — there is no "Rule 17 snapshot guard"** in ccmem; acceptance 6 is reworded above.

### Important

- **I1 — `origin_agent` from `summarize_pending` is already implemented** (`summarize-pending.mjs:241-243,267,431`;
  `insertMemory` persists it; `transcript-parsers.test.mjs:434` pins it). Part B's new work is the rows that stay NULL:
  weekly/monthly consolidated (`weekly-synthesis.mjs:403-416`, `monthly-meta-synthesis.mjs:100-110`), import
  (`cmd/import.mjs:35`), Orca corrections (`cmd/orca-correction.mjs:97`), resurrect-merged (`cmd/resurrect.mjs:305`), and
  person saves (`cmd/save.mjs:208-215`).
- **I2 — the insert sites are: `recent_injections` from `session-start.mjs:156,160` AND `prompt-submit.mjs:125`;
  `memory_feedback` only from `prompt-submit.mjs:141-149`; `stop.mjs` inserts neither.** Metrics lines all go through
  `hook-safety.mjs:80-86`, whose only extensible channel is the handler's returned `_metricFields`
  (`prompt-submit.mjs:166`), so session-start and stop must return `{agent, session_id}` there (or `withHookSafety` gains
  a parameter; the agent is in scope at `hook.mjs:84,90,98`). `prompt-submit.mjs` has no local `agent` binding — hoist it
  above `:125` and `:166`.
- **I3 — a fourth injection path bypasses the predicate.** With `injection.file_based` false, `session-start.mjs:109-114`
  injects `rendered_text`/`member_ids` straight from the cache. Either apply `INJECTABLE_WHERE` to those ids too or state
  that file_based=false is out of scope. Chosen: apply it (one extra read of the named rows).
- **I4 — five candidate-population sites, not three.** `ftsSearch:203-223`, `likeSearch:225-246`,
  `legacySubstringSearch:248-280`, the A-path vector scan `:582-589`, and `loadRowsByIds:189-201`. Also
  `discriminativeTerms:77-83` computes the df denominator without the predicate, so adding expiry elsewhere changes
  `max_df_ratio` ranking; decide and state it.
- **I5 — `save --expires` needs `positionalArgs(['--expires'])`**, or the value is swallowed into the content
  (`cli.mjs:775-777` joins every non-`--` arg). `cmdSave` does not forward `type`, so the permanent+expiry refusal can only
  live in `insertMemory` and is unreachable from `save` today; say where the guard is and that it is INSERT-time.
- **I6 — "a saved search" does not exist.** Diagnose's pattern is a tuning suggestion plus an audit row
  (`admin/diagnose.mjs:433-441` `buildSuggestion`, `:1377-1382` `tuning_suggestion_emitted`), with matching ids in details.
- **I7 — per-agent medians need storage.** `metrics_daily_rollup` stores scalar p50/p95 per day
  (`metrics-rollup.mjs:277-340`); per-agent medians need new columns (a second schema change in 023) or a read-time scan of
  `metrics.jsonl`, which contradicts "the rollup must not scan more". Chosen: read-time per-agent medians from
  `metrics.jsonl` in `diagnose` only; the rollup is left scalar and that is stated.

### Minor (all applied)

- M1: write the expiry term with no leading identifier so the alias prefixer (`injectable.mjs:19`) cannot half-qualify it.
- M2: keep the Part B `session_id` note out of the SQL fence (a literal paste would add a duplicate column).
- M3: `stop.mjs` inserts neither table (see I2).
- M4: only plain `list`/`show` keep expired rows; `list --query` routes through `retrieveMemories` and will drop them.
- M5: `time-bound` is emitted from two prompts (`weekly-synthesis-v2.mjs:63`, `summarize-pending.mjs:40`).
- M6: `agent` columns get the same `CHECK (… IN ('claude-code','codex','omp'))` as `origin_agent`, safe because
  `hook.mjs:4-20` normalizes first.
- M7: `decay_status` stays `active` until the next maintenance, so `metrics_daily_rollup.mems_active`
  (`metrics-rollup.mjs:266-273`) over-counts for up to a day; accepted and stated.
- M8: `expire_reason` is an archive-time marker only, written by maintenance.

### Migration 023 rollback (mirror of 022, `022_…sql:5-15`)

```sql
BEGIN IMMEDIATE;
ALTER TABLE memory_feedback DROP COLUMN agent;
ALTER TABLE recent_injections DROP COLUMN agent;
ALTER TABLE memories DROP COLUMN expire_reason;
ALTER TABLE memories DROP COLUMN expires_at;
DELETE FROM schema_migrations WHERE to_version = 23;
UPDATE schema_meta SET version = 22;
COMMIT;
```
Drop any index on `expires_at` before its column (SQLite refuses an indexed column drop), restore the `.bak.<epoch>` with
every ccmem process stopped, and note that a rollback after maintenance has archived rows loses `decay_status='archived'` /
`expire_reason` — 022's "no row is rewritten" cannot be repeated verbatim.

### Version assertions and downgrade fixtures

Version 22 is pinned at `tests/unit/db.test.mjs:40,64,87`, `tests/unit/self-restart.test.mjs:47,48,60`,
`tests/integration/explicit-migration.test.mjs:106,177,360`, `db-write-transaction-busy.test.mjs:173`,
`admin-diagnose-command.test.mjs:271,300`, `migration-v1-to-v2.test.mjs:33,90,97`, `migration-017.test.mjs:32,46,82`,
`migration-016.test.mjs:17,36`. The v16 reconstruction (`migration-017.test.mjs:55-76`) and the migration-22 test's
pre/post rollbacks (`explicit-migration.test.mjs:345-348,391-395`, plus `version(),22` at `:360`) must carry 023's steps.
`explicit-migration`'s file-level fixture downgrade (`:28-37`) only reaches 19 and needs no 023 change — the sentence in
"Acceptance 5" above overstated that.

### Retrieval baselines

Every existing and fixture row has `expires_at NULL`, so the filter leaves the golden corpus and the #583/#584 baselines
unchanged; the evaluation spec's frozen configuration identity must nonetheless include the expiry filter, and the df
denominator change (I4) is a genuine ranking change for prompts whose only matching rows are expired.