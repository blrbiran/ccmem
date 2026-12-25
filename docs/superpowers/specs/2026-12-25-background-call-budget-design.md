# A background call's budget is time it could run

Orca session `c0a392e9`, 2026-12-25, ccmem base `16bdf45`. Status: reviewed 2026-12-25 (§7), approved
for implementation. No schema migration.

## 1. What is wrong

The registered gap says that a machine that sleeps "starves" the daemon's timers. What the code and the runtime do is nearly the
opposite. On macOS libuv's clock is `mach_continuous_time`, which goes on during sleep (read from the disassembly of
`uv__hrtime` in the daemon's node, v24.13.0, libuv 1.51.0). So after a wake every timer is overdue at once, and Node runs timers
before it reads what has arrived.

For the timer that ends a background model call (`runClaudeP` in `scripts/daemon/claude-p.mjs`) this is wrong: the child slept as
well. A call that has had ten seconds of its 180 is killed as timed out as soon as the daemon runs again, if the sleep outlasted
the other 170; after a shorter one it gets that much less. It is billed for what it did, it is retried, and the retry spends one
of the task's attempts.

**Observed** on `16bdf45`: a child that needs 1 s of work, a budget of 2 s, both processes stopped (`SIGSTOP`) after about 0.5 s and
continued 3 s later. Three runs of three: `claude -p timeout after 2000ms`, `monotonic_ms` 3256 to 3293, `timed_out: true`.

The same happens when only the daemon stalls. Then the child works on and may even have answered, and the answer is thrown away,
because the overdue timer runs first. In the production cost file (17,071 rows, read 2026-12-25) 8 calls that carry a monotonic
time were killed more than 2 % late. Five of them, 15 to 93 minutes late, are from 2026-11-29 and 30, when a synchronous pairing
loop held the daemon (reference R4). No row can be tied to a sleep: the machine has not slept since its last boot.

The other timers of the daemon were read for the same fault:

| Timer | After a sleep | Verdict |
|---|---|---|
| idle sleep (`wake.mjs`) | 3 s slices against a wall-clock deadline | right: the tick runs within 3 s of waking |
| heartbeat (`main.mjs`) | overdue; runs when the loop next turns, at most 3 s when idle | right; until then the lock row reads stale, and a takeover is fenced by the epoch |
| cron (`scheduleCronTasks`) | compares wall-clock times on each tick | right |
| stop-hook sweep, backoff, exhaustion waits | wall-clock times in the store | right: a reset time passes while the machine sleeps |
| hook budgets, hook socket | hosts bound them by wall clock | right |
| embedding request (`ollama`, `jina`, `openai`) | aborted at the wake, one counted failure | tolerable: cheap, asked again by the next pass; a hook needs these to be wall-clock limits |

So one timer is wrong, and it is the one that costs money.

## 2. Invariants

- B1. Time in which the daemon could not run (the machine asleep, the process stopped, the event loop held) does not use up a call's
  budget, except for one slice per interruption.
- B2. A call that never answers is ended after its budget of running time. No interruption, and no number of them, makes it
  unbounded.
- B3. An answer that arrived while the daemon could not run is used, not discarded.
- B4. Without an interruption nothing changes: the same budget, error text, `timedOut` flag, retry, and cost row.
- B5. A call that was interrupted and then ends without an answer is retried and says nothing about the backend: a connection that
  died in the sleep is not a fault of the tool.

## 3. Design

- **D1.** The one `setTimeout(timeoutMs)` becomes a chain of slices of at most 1 s. Each slice takes its own length off the budget,
  however late it runs. When nothing is left the call is ended exactly as today.
- **D2.** If the last slice runs more than 100 ms late, one more slice follows, once. In it the loop reads the pipes and the
  child's exit, so an answer that arrived meanwhile settles the call first (B3). `setImmediate`, which the hook service uses for
  the same problem, is not enough: a child's `close` event comes from the loop's closing phase, after it. The limit is not a
  slice: a hold of half a second at the end of the budget loses an answer in the pipe just as a long one does. 100 ms is well
  above the ordinary lateness of a timer.
- **D2a.** The chain remembers whether any slice ran more than a slice late. If it did, and the child then exits non-zero with neither
  an exhaustion nor a retry-after of its own, the error gets a `retryAfter` of a minute. That makes the daemon retry it (within the
  attempt limit) and keeps it out of the backend's failure streak, as for a rate limit. (B5)
- **D3.** Local to `claude-p.mjs`, about twenty lines, no option. `finish()` clears whichever slice is pending. No other caller
  needs it (table above).
- **D4.** `timed_out: true` now means that the call had its budget. `monotonic_ms` keeps its meaning, the time that passed on the
  timer's clock; more than about a second above `timeout_ms` still says that the daemon was held, but no longer that the call was
  killed: it can now have answered. So `wall_clock_ms` and its p95 in `admin diagnose` contain the time slept through by calls
  that answered; before, those were counted as failed calls. The comments in `claude-p.mjs` and
  `v015-timeout-cost-visibility.test.mjs` that say the timer's clock stops during a suspend are wrong for macOS and are corrected.

On Linux the clock stops during a suspend, so only the stall half applies there. The code is the same.

Cost: one timer a second while a call runs. The daemon already looks at two files every 3 s when idle.

## 4. Not chosen

- **Detecting a sleep** (wall against monotonic clock): on macOS both go on, so there is nothing to compare; and it would miss stalls.
- **`caffeinate` or a power assertion during calls**: keeps a laptop awake for background work. The owner has ruled out changing
  power settings.
- **A larger budget**: any fixed number is shorter than a night.
- **Not counting the late kill as an attempt**: the money is still spent, and the answer still lost.

## 5. Limits

- The wall bound: a call that never answers ends after its budget, plus one slice, plus the time by which its slices ran late. That
  last part is the interruptions themselves and has no bound of its own.
- A child whose connection died during the sleep may hang. It then has the rest of its running time and is ended (B2).
- A daemon held for almost all of every second would stretch a budget by the same factor. It would be ended all the same.
- A real sleep is not produced by any test: changing or triggering power state on the machine is forbidden. `SIGSTOP` of the
  daemon and its child together stands in for it, since both processes stop and the clock goes on.

## 6. Acceptance

Each with a mutation seen red in a copy.

1. The observation of §1: the call answers, `timed_out: false`. Mutation: one `setTimeout` again. (B1)
2. The same interruption with a child that never answers: ended, after its budget of running time plus at most two slices, with the
   same error text and flag. Mutation: take the elapsed time off; take nothing off. (B2, B4)
3. The event loop held past the whole budget while the child answers: the answer is used. Mutation: drop D2. The same with a hold
   shorter than a slice. Mutation: the limit back to 1 s. (B3)
4. Several interruptions, one per slice: still ended. (B2)
5. A hanging child without interruption is ended at its budget, within the tolerance the existing test uses. (B4)
6. Both processes stopped and continued, then the child exits 1 without an answer: one retry is queued and the backend has no failure
   streak. The same exit without an interruption: a failed task and a streak of one, as before. (B5)

## 7. Review

Independent review of the first version (`015fe37`), 2026-12-25; every item accepted by the coordinator.

| Item | Taken in |
|---|---|
| B-1 an answer in the pipe was still lost for a hold shorter than a slice | D2, acceptance 3 |
| B-2 an interrupted call that then fails is retried and does not count against the backend | B5, D2a, acceptance 6 |
| B-3 `finish()` clears the pending slice | D3 |
| B-4 the wall bound | §5 |
| B-5 "killed the moment the machine wakes" | §1 |
| B-6 `monotonic_ms` and the p95 of `wall_clock_ms` | D4 |
