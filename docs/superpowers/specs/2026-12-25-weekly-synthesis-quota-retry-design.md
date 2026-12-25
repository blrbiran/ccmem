# The weekly synthesis after the backend's quota runs out

Orca session `c0a392e9`, 2026-12-25, ccmem base `16bdf45`. Status: reviewed 2026-12-25 (§7), approved
for implementation. No schema migration.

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
- W2. Work that a run did not get done because of a failure the daemon retries (`isRetryableTaskError`, the one predicate) is done
  by a queued retry of the same lease, whatever else failed in that run and whatever weekday the retry falls on. The attempt limit
  applies as to every task; waiting for quota or for a backend that cannot start spends no attempt.
- W3. A retry does not repeat a cluster or a stale check that was answered and settled (committed, or validly found empty).
- W4. A retry waits as every other exhausted task does (`exhaustedRetryDelay`): at once after an approved switch; a minute when the
  backend that would run the next call can take it; else until the reset, at least a minute. No second scheduler, no new timer.
- W5. The lease is completed only when no work is left over. An ordinary failure on its own ends the week as it does today.
- W6. The retry and the settlement of the run stay one transaction (R11 of 2026-12-23).

## 3. Design

- **D1. Work is a list** of scopes, in the order they are done. An entry `{ scope }` is not started: its rows are selected and
  clustered when the run gets there, as today. An entry `{ scope, clusters: [[id, ...], ...], stale: [id, ...] }` is what an
  earlier run left over. A new week has one `{ scope }` per scope.
- **D2. What is left over.** Of a started scope: the clusters that were not reached, refused, or failed, and the ids of the stale
  check if that was not reached or not answered. Then the scopes not started. A cluster whose verdict was unusable is put back too,
  but only beside a failure that is retried anyway: it gets the second chance the failed lease gives it today. It is asked **last**,
  so one that never works cannot use up the quota in front of the rest: within a scope failed clusters come after unreached ones,
  and a scope with nothing but failures goes to the end of the list. (An exhaustion is not a failure of the cluster it met.)
- **D3. Stop on exhaustion** (`error.exhaustion`) at once: the rest of the scope's clusters, its stale check and the later scopes are
  left over. After any other failure the run goes on, as today: a timeout says nothing about the next cluster, and three failed
  starts are what moves work to the fallback backend. A short 429 (a retry-after without exhaustion) does not stop the run and its
  retries spend attempts, as before.
- **D3a. The wait when another backend is free.** The backend that ran out may itself be a fallback (claude down, codex exhausted,
  omp usable). Until now the next call of the same run went to omp; a stopped run would wait for codex's reset instead. So
  `exhaustedRetryDelay` gets the config: when the backend that `pickActiveBackend` names for the next call is neither exhausted nor
  down, the wait is a minute. The branch for an approved switch stays first and unchanged.
- **D4. Which error is thrown**: an exhaustion, else a backend that could not start, else the first one the daemon retries, else the
  first one. An error from writing an audit row never replaces a recorded failure.
- **D5. The list travels in the retry's payload.** The thrown error carries `retryPayload`: the task's payload, the lease key as
  resolved (also when the task named none), and `resume`, the list. `scheduleRetry` writes that instead of the old payload. It is
  written with the settlement (W6), survives a restart as the queued row does, and needs no new table or column. It holds ids and
  scope names only, never content: per started scope at most twice `consolidation.weeklyMaxBatch` ids (50 by default), once in the
  clusters and once for the stale check.
- **D6. A retry reads the rows again.** Ids that are no longer eligible (the predicate of `selectBatch`) are dropped. The threshold of
  a stale check, five rows, was met when its batch was selected; the retry asks while any row is left. A cluster of fewer than two
  is done: there is nothing to put together. `stale_check_enabled: false` is honoured at the retry. The verdict is about the rows
  shown now, and `sourceRowsForCommit` checks them again at the commit, unchanged. `existing` is loaded fresh, so what the first run
  wrote is in the "already captured" list.
- **D7. The stale check** runs in the same run as today, after the scope's clusters, and excludes the rows of clusters that failed in
  that run (`failedIds`). Its own failure is a failure of the run like a cluster's if the daemon would retry it. Any other stays an
  audit row, as today.
- **D8. Attempts.** A retry that waits for quota is inserted with the attempts the task had before the run, as one for a backend
  that cannot start is. This holds for every task type.
- **D9. The audit** `weekly_synthesis_run` stays one row per run. The counts in it are that run's own, and most readers sum them. One
  reader counts and averages the rows (`admin diagnose synthesis`): a resumed run's row carries `resumed: true`, and there it adds
  its calls to the week it belongs to and is not counted as another week. `left_over: n` is the number of scopes in the list, when
  there is one.
- **D10.** The refiner treats a backend that could not start as transient (`isTransientLlmError`), like the other failures the daemon
  retries. Otherwise an over-long text met by a missing backend is rejected for good, and its cluster counts as settled.
- **D11.** The extra empty call that test mode makes when no scope had a cluster is made only by a run without `resume`.

What it displaces: `failures[0]`, and the full second pass after a timeout.

Mixed versions: an older daemon that finds a `resume` payload ignores the list and does the whole week again, as it does today; a
newer one that finds an old payload starts the week.

## 4. Not chosen

- **Only a better choice of the error (D4) and a stop (D3), no list.** Smallest, but pays again for every answered cluster at each
  reset. With a five-hour window that is smaller than a week's work, the run never gets past the same point.
- **The checkpoint of GAP 3** (dispatch markers, receipts, fencing). It is for a daemon that dies during a call, whose outcome is
  unknown. Here the process is alive and the refusal is definite. This design neither replaces nor blocks it; a daemon that dies
  during a run still loses that run's list (§5).
- **Catching a missed week up on other weekdays.** Tests pin that the week is not claimed off its weekday, and a queued retry does
  not need it.

## 5. Known, and left as it is

- A refused refiner call puts its whole cluster back, so that cluster's first call is paid for twice.
- A daemon that restarts or crashes, or a machine that reboots, **during** a resumed run loses the rest of that week, unless it is
  still the configured weekday: the running row is reclaimed as failed, its lease fails, and leases are claimed on their weekday
  only. The queued wait itself is safe.
- A stale check that times out until the attempts are used up now fails the week, as a cluster does. Before, the week was completed
  without it.
- If the quota stays used up past the next weekly day, two leases wait. Both run after the reset; the second selects from what the
  first left behind.
- A lease that waits for a retry reads as `zombie` in `admin cron list --issues` after ten minutes. True today for every retry of
  a leased task; not part of this change.

## 6. Acceptance

Through the real `runTask` and `dispatchTask`, with a fake backend that counts its calls and fails on an unexpected one. Each with a
mutation seen red in a copy.

1. Two answers, then used up: one refused call, one retry marked `backend_exhausted:claude:`, outcome `backend_retry`, lease still
   `running`. The retry makes the 6 calls that are left and no other, then the lease is `completed`. (W1, W2, W3, W5, D11)
2. An unusable verdict, then used up: a retry is queued, and it asks for the unusable cluster again, last: within its scope, and
   after the other scopes when nothing else of its scope is left. (D2, D4)
3. Used up at the last stale check: the retry makes that one call. (D7)
4. Used up at every retry with one more answer each time: the list shrinks and the week ends completed, with no cluster asked twice.
5. Used up six times without progress, then one timeout: still queued, with attempts 1. (D8)
6. A cluster timed out among answered ones: the others are still asked in that run, and the retry asks for the timed-out one only.
7. A row archived between the runs is not shown; a cluster left with one row is not asked, a stale check left with one is; new rows
   wait for the next week; a stale check switched off meanwhile is not asked. (D6)
8. The retry due on another weekday than the configured one, after a daemon restart (`reclaimOrphanedTasks`): it runs. (W2)
9. An ordinary failure alone: failed task, failed lease, no retry, as before. (W5)
10. A failing settlement leaves neither the settlement nor the retry. (W6; the existing R11 test, with a `resume` payload)
11. claude down, codex runs out in the middle: the retry is due in a minute and omp does the rest. With no third backend it waits for
    codex's reset. (D3a)
12. A bad verdict, then a backend that cannot start: the retry is marked `backend_unavailable`. A failing audit write changes neither
    the retry nor its list. (D4)
13. `admin diagnose synthesis` counts a week with a resumed run once and averages all its calls over it. (D9)

## 7. Review

Independent review of the first version (`015fe37`), 2026-12-25; every item accepted by the coordinator.

| Item | Taken in |
|---|---|
| Q-1 a fallback that runs out strands the week although a third backend is free | W4, D3a, acceptance 11 |
| Q-2 keep `failedIds`; the stale check runs in the same run | D7; removed from "displaces" |
| Q-3 a wait for quota spends no attempt, no measure of progress (first version's question on D8) | W2, D8, acceptance 5 |
| Q-4 the extra test-mode call | D11 |
| Q-5 ask the unusable cluster again, last (question on D2) | D2, acceptance 2 |
| Q-6 order of the errors, a backend that cannot start second | D4, acceptance 12 |
| Q-7 one predicate; short 429 | W2, D3, D7 |
| Q-8 a restart during a resumed run | §5 |
| Q-9 the refiner and a backend that cannot start | D10 |
| Q-10 a failing audit write | D4, acceptance 12 |
| Q-11 the audit's readers | D9, acceptance 13 |
| Q-12 thresholds, `stale_check_enabled` | D6, acceptance 7 |
| Q-13 mixed versions | §3, end |
| Q-14 the resolved lease key | D5 |
| Q-15 "at most 50 ids" was wrong | D5 |

Two places where the code asked for something else than the review's wording:

- Q-1 said "when the backend that would run the next call is not exhausted". With claude down, codex exhausted and no third backend,
  that backend is claude, which is down. A minute later its ordinary exit would end the task for good, while today it waits for codex
  and gets its answer. So the backend must be neither exhausted **nor down**.
- Q-12's "while any row is left" is applied to the stale check only. A cluster of one has nothing to merge or to generalise from.

`llm-failover.test.mjs` pinned `attempts` at 6 after six exhausted runs, a side effect beside its real claim (still queued). It becomes
0. ccmem's AGENTS.md has no rule that reserves such a change to the owner.
