# Statistics are computed when they are read

Date: 2026-12-26. Orca tester issues #814, #815, #817, #819, #820. Direction approved by the person on 2026-12-26, including
the loss of a 90-day trend and the rewriting of every criterion this needs. Revised the same day after an independent review
(12 findings, all taken in: the window start was off by one, and "the days a part covers" had no definition).

## 1. Problem

`diagnose --metrics` reads `metrics_daily_rollup`, one row the daily run writes for "yesterday".

- The row's day is a UTC day, the run's is local: at UTC+8 the 02:17 run writes the day before yesterday, cut at 08:00, and
  today and yesterday are never shown (#814).
- A day the daemon did not run is missing for good, and a daily percentile averaged over days is not a percentile.
- `diagnose --tuning` counts the rows to decide whether the store is old enough.

What `--metrics` shows of the row is still in the raw records when it is read: `metrics.jsonl` (two generations of about 8 MiB;
on the person's store they reach back six months), `audit_log`, `tasks`. The other statistics commands read those already.

Four smaller readings are wrong on their own: a session's duration that is never measured prints 0 (#815); the quality
gate's rejections are divided by another funnel's proposals (#817); `--feedback` reports a window it does not apply (#819);
`stats` and `recall-report` each define "helpful" and disagree (#820).

## 2. Design

### R1 No daily table

`getMetricsDiagnostics(db, {days, now})` computes from the raw records, over local calendar days: `--days N` is today and the
N-1 days before it, from the local midnight `new Date(y, m, d - (N - 1))`, never a multiple of 86,400,000.

| part | from | kept |
|---|---|---|
| hook p50/p95 | `metrics.jsonl`, both generations; percentiles over the window's calls | from the oldest line of the file |
| LLM calls | settled `tasks`, the call rule unchanged | the shorter of `retention.tasks.failed_days`, `success_days` |
| flow | `audit_log` | not pruned |
| embedding rate | `audit_log` `vec_backfill_run` | `retention.audit.days` |
| memory pool, embedded, pending | `memories`, now | -- |

Each part gives the `days` it covers: the local days from the latest of the window's start, the store's first `audit_log` row
and what retention keeps (nothing when that retention is off), to today, today counted; for the hooks, from the later of the
window's start and the oldest line of any kind, 0 without a log. An average per day divides by it. The text adds
`(N days)` to a part that covers fewer than were asked for. A manual prune with shorter ages is not seen.

The hooks alone have a trend, as before. It is given only when the log reaches back to the start of the N days before the
window; `compare_days` is N. `no_data` means that the window holds no hook call, no LLM call and no `audit_log` row; every part
is then null.

JSON loses `rows`, and with it the row's fields no text ever showed (retrieval path counts, `inj_*`, `synth_*`, noise and gate
counts: `--retrieval`, `--injections`, `--synthesis` and `--tuning` compute those). `memory_pool` loses `day_key`.

`writeMetricsDailyRollup`, its module and its call in daily maintenance go, with `metrics_rollup.enabled` and `retention_days`
(listed as deleted keys, in `config.default.json` too). The audit actions `metrics_rollup_written` and `metrics_rollup_error`
stay in the retention list until their rows are gone. The table and its rows stay where they are: no statistics code writes or
reads them, and dropping it waits for the next migration, so that this change needs none.

`min_days_for_tuning` stays. The days it is compared with, in `--tuning` and in `ccmem stats`, are the distinct local days with
an `audit_log` row in the tuning window (30 days); a larger setting is read as 30.

### R2 A session's duration is not shown

`session_context.duration_ms` was always 0. No command, rule or person used it. It leaves `diagnose --sessions`, and the
parser's stats lose `durationMs`; the column keeps its default until the next migration.

### R3 Two funnels, two lines

`diagnose --synthesis` prints the gate's rejections and their reasons, and the weekly proposals, accepted and rejected. No
rate is printed for the gate: what it passed is not recorded, and nobody has asked for the rate as such. The same number under
`--tuning` is already printed that way.

### R4 `--feedback` says the window it used

`days` is null when the decision stream is read, which has no window, and the number when the fallback is.

### R5 One definition of a feedback outcome's class

`feedback.mjs` exports the SQL that sums `memory_feedback` into `helpful` (every `helpful*`), `unhelpful` (every
`unhelpful*`), `unknown`, leaving out what the extraction model judged. `stats` and `recall-report` use it.

## 3. What fails without each

- R1a At 02:17 in UTC+8, `--days 1` holds a hook call of today 01:00 and not one of yesterday 23:00; `--days 2` holds both.
- R1b In New York across a clock change, a call at the first local midnight of the window is in it and one a minute earlier is not.
- R1c A window of 90 days over a store that keeps failed tasks 30 days gives the LLM part 31 days (the first is partial), and
  90 with that retention off; a store three local days old gives it 3 and divides by 3.
- R1d One day of 100 fast calls and one of 1 slow call: p50 is the fast one, not the mean of two medians. A log that is only in
  `metrics.jsonl.1` counts.
- R1e Daily maintenance writes no `metrics_daily_rollup` row; an existing one is not touched.
- R1f A trend is shown when the log's oldest line is at the prior window's start, not when it is a minute later.
- R1g An empty store is `no_data`; one with audit rows and no log has null hooks figures, `days: 0`, and finite averages.
- R1h Tuning is enabled with 7 local days of audit rows and an empty daily table, not with 6, nor with 7 rows of one day.
- R2 `--sessions` prints and returns no duration.
- R3 201 rejections and no weekly run: no percentage.
- R4 `--feedback --days 30 --json` has `days: null` with the decision stream and 30 with the fallback.
- R5 One `helpful_implicit` row: `stats`, `recall-report` and its `--by-agent` say 1; one written by the extraction
  (`injection_source = summarize_pending`) with the same outcome is in none of them.

## 4. Cost

`diagnose --metrics` parses the hook log (about 16 MiB at most, as `--injections` does), and `--tuning` and `stats` scan the
tuning window of `audit_log`, which has no index on time. The daily run does less. A comparison further back than the raw
records reach is no longer available. Today is a partial day: just after midnight `--days 1` shows little.
