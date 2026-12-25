# The weekly synthesis after the backend's quota runs out

Orca session `c0a392e9`, 2026-12-25, ccmem base `16bdf45`. Status: for independent review, not implemented. No schema migration.

## 1. What is wrong

The registered gap (reference R4, 2026-10-17) said that a week that meets a used-up quota is skipped and not retried. Since #761
(2026-12-21) that is only partly true. Observed on `16bdf45` with the real `runTask` and `dispatchTask`, a synthetic store of four
scopes (global, a, b, c) with one cluster and one stale check each, and a fake `claude` that prints the usage-limit envelope:

| The fake backend | Calls made | What happens to the week |
|---|---|---|
| answers 2 calls, then the quota is used up | 8: 2 answered, then 6 refused | a retry waits for the reset (60 min); it makes all 8 calls again, the 2 answered ones included |
| answers the first cluster with an unusable verdict, then the quota is used up | 8: 1 unusable, 7 refused | **no retry.** The task fails, the lease fails |
| refuses only the last call, a stale check | 8 | **no retry.** The lease is completed and that scope has no stale check this week |

Four causes, all in `scripts/daemon/tasks/weekly-synthesis.mjs`:

1. **It hammers.** Every failed call is caught per cluster, and the loop goes on to the next one. With `claude`, whose calls are not
   stopped by a recorded exhaustion (`resolveBackend`), each is a new process that is refused.
2. **The first failure speaks for all.** `throw failures[0].error`: an ordinary failure before the refusal hides it from
   `scheduleRetry`. The failed lease can be claimed once more, after an hour, and only while it is still the configured weekday
   (`scheduleCronTasks`, pinned by tests). A quota that is back on Monday comes too late.
3. **A failed stale check is only an audit row**, whatever failed it.
4. **A retry starts from the beginning.** The task's payload names only the lease, so answered clusters are paid for again. The
   GAP 3 design warns against this: do not throw an error back to the daemon and pay again for calls that succeeded.

## 2. Invariants

- W1. After the backend refuses a call because its quota is used up, the run makes no further model call.
- W2. Work that a run did not get done because the backend gave no answer is done by a queued retry of the same lease, whatever else
  failed in that run and whatever weekday the retry falls on.
- W3. A retry does not repeat a cluster or a stale check that was answered and settled (committed, or validly found empty).
- W4. A retry waits as every other exhausted task does (`exhaustedRetryDelay`: the reset, at least a minute, or at once after an
  approved switch). No second scheduler, no new timer.
- W5. The lease is completed only when no work is left over. An ordinary failure on its own ends the week as it does today.
- W6. The retry and the settlement of the run stay one transaction (R11 of 2026-12-23).

## 3. Design

- **D1. Work is a list.** A run is a list of scopes, each `{ scope, clusters: [[id, ...], ...], stale: [id, ...] | null }`. A new
  week has the list of scope names, and selects and clusters each scope when it gets there, as today. A retry has the list that
  the run before it left over.
- **D2. What is left over**, when a run ends with a failure: per scope the clusters that failed or were not reached, and the ids of
  the batch if its stale check was not answered; then the names of the scopes not started. A cluster whose verdict was unusable is
  put back too, but only beside a failure that is retried anyway: it gets the second chance the failed lease gives it today.
- **D3. Stop on exhaustion** (`error.exhaustion`) at once: the rest of the scope's clusters, its stale check and the later scopes are
  left over. After any other failure the run goes on, as today: a timeout says nothing about the next cluster, and three failed
  starts are what moves work to the fallback backend.
- **D4. Which error is thrown**: an exhaustion if there is one, else the first one the daemon retries, else the first one.
- **D5. The list travels in the retry's payload.** The thrown error carries `retryPayload` (the task's payload plus `resume`, the
  list), and `insertRetryTask` writes that instead of the old payload. It is written with the settlement (W6), survives a restart
  as the queued row does, and needs no new table or column. It holds ids and scope names only, never content: at most 50 ids per
  started scope.
- **D6. A retry reads the rows again.** Ids that are no longer eligible (the predicate of `selectBatch`) are dropped; a cluster of
  fewer than two is done; a stale check of fewer than five is done. The verdict is about the rows shown now, and
  `sourceRowsForCommit` checks them again at the commit, unchanged. `existing` is loaded fresh, so what the first run wrote is in
  the "already captured" list.
- **D7. A failed stale check** that the daemon would retry (exhausted, timed out, not started) is a failure of the run like a
  cluster's. Any other stays an audit row, as today.
- **D8. Attempts.** A retry with a shorter list is different, smaller work, so it starts with `attempts` 0; a retry of an unchanged
  list counts on. Otherwise a week that is used up four times and then has one timeout would be dropped (`RETRY_ATTEMPTS_MAX`).
- **D9. The audit** `weekly_synthesis_run` stays one row per run with that run's counts, which the readers sum, plus
  `left_over: n` when something is.

What it displaces: `failures[0]`, `failedIds` (a cluster left over is excluded from the scope's stale check because the check
waits for it), and the full second pass after a timeout.

## 4. Not chosen

- **Only a better choice of the error (D4) and a stop (D3), no list.** Smallest, but pays again for every answered cluster at each
  reset. With a five-hour window that is smaller than a week's work, the run never gets past the same point.
- **The checkpoint of GAP 3** (dispatch markers, receipts, fencing). It is for a daemon that dies during a call, whose outcome is
  unknown. Here the process is alive and the refusal is definite. This design neither replaces nor blocks it; a daemon that dies
  during a run still loses that run's list, as today.
- **Catching a missed week up on other weekdays.** Tests pin that the week is not claimed off its weekday, and a queued retry does
  not need it.

## 5. Known, and left as it is

- A refused refiner call puts its whole cluster back, so that cluster's first call is paid for twice.
- If the quota stays used up past the next weekly day, two leases wait. Both run after the reset; the second selects from what the
  first left behind.
- A lease that waits for a retry reads as `zombie` in `admin cron list --issues` after ten minutes. True today for every retry of
  a leased task; not part of this change.

## 6. Acceptance

Through the real `runTask` and `dispatchTask`, with a fake backend that counts its calls and fails on an unexpected one. Each with a
mutation seen red in a copy.

1. Two answers, then used up: one refused call, one retry marked `backend_exhausted:claude:`, outcome `backend_retry`, lease still
   `running`. The retry makes the 6 calls that are left and no other, then the lease is `completed`. (W1, W2, W3, W5)
2. An unusable verdict, then used up: a retry is queued, and it asks for the unusable cluster again. (D2, D4)
3. Used up at the last stale check: the retry makes that one call. (D7)
4. Used up at every retry with one more answer each time: the list shrinks and the week ends completed, with no cluster asked twice.
5. Used up four times without progress, then progress, then one timeout: still queued. (D8)
6. A cluster timed out among answered ones: the others are still asked in that run, and the retry asks for the timed-out one only.
7. A row archived between the runs is not shown; a cluster left with one row is not asked; new rows wait for the next week. (D6)
8. The retry due on another weekday than the configured one, after a daemon restart (`reclaimOrphanedTasks`): it runs. (W2)
9. An ordinary failure alone: failed task, failed lease, no retry, as before. (W5)
10. A failing insert of the retry leaves neither the settlement nor the retry. (W6; the existing R11 test, with a `resume` payload)

## 7. Questions for the review

- D8 resets `attempts` only on progress. The alternative is that an exhausted wait never spends an attempt, as an unavailable
  backend's does not. It is simpler, but `llm-failover.test.mjs` pins the count at 6 after six exhausted runs.
- D2 puts an unusable cluster back beside a retried failure. Dropping it instead would end the week `failed` after the resumed run.
