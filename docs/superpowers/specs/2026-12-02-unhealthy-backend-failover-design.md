# An unhealthy backend hands background work to the next one, and a backend that cannot start loses no task

> Status: proposed. Author: Orca session `b1bc857e` (Claude Opus 5.5), 2026-12-02.
> Human ruling (this session, on the controller's recommendation): "连续 N 次不是额度原因的失败，就切到下一个健康的后端，并且能看到切换提示 => 按你的建议改".
> Amends: #445's "只报不切" (`scripts/daemon/backend-state.mjs`, the comment above `UNHEALTHY_AFTER`). Does **not** amend spec §5.5's
> "failover asks first" for **quota exhaustion** (`2026-10-17-codex-omp-adaptation-design.md`): that path is unchanged.

## 1. What happened (measured on the human's machine)

- 2026-12-02 00:57 → 08:07 CST the claude CLI was being reinstalled; every daemon call failed with
  `spawn /Users/biran/.nvm/versions/node/v22.23.4/bin/claude EACCES` (later `ENOENT`).
  `ccmem admin daemon status` read `llm unhealthy claude — 54 calls in a row failed without a quota limit` and
  `failed_24h=56` (measured 08:07 with `./bin/ccmem admin daemon status`, ccmem `db72683`).
- **The tasks were lost, not delayed.** `loop.mjs` `isRetryableTaskError` retries only a `retryAfter` or a timeout; a spawn
  error has neither, so `runTask` marked the task `failed` and queued nothing. The read-only audit this session counted
  EACCES 42 + ENOENT 12 rows, five sessions, four of them with no later successful extraction: their memories were
  never extracted.
- Nothing moved to codex although `backend_order` is `claude,codex,omp` and codex was working: #445 reports unhealthy and
  deliberately does not switch ("another backend would not fix this machine" — true for a broken *machine*, not for a
  broken *claude install*).

## 2. Design

### 2.1 A backend that cannot start: the task waits, it is not failed

`claude-p.mjs` `child.on('error')` (spawn failed: `ENOENT`, `EACCES`, `ENOTDIR`, anything the OS raises before the child
runs) tags the error `backendUnavailable = { backend }`. `loop.mjs`:

- `isRetryableTaskError` treats `backendUnavailable` as retryable;
- `scheduleRetry` does not count it against `RETRY_ATTEMPTS_MAX` (like `exhaustion`: not the task's fault), with an
  exponential delay `min(60 s · 2^(attempt−1), 1 h)` so a permanently missing command costs at most one row per task per
  hour, never a busy loop (#507's 41k-row lesson).

A non-zero **exit** (the backend started and failed) keeps today's handling: it counts toward the streak and toward the
task's three attempts.

### 2.2 Unhealthy ⇒ the next healthy backend runs, automatically, and says so

`pickActiveBackend` gains one rule after "preferred is not exhausted":

- if the preferred backend is **unhealthy** (its non-quota streak ≥ `UNHEALTHY_AFTER` = 3, unchanged) **and** its last
  failure is younger than `PROBE_AFTER_MS` = 30 min, work goes to the first backend after it in `backend_order` that is a
  known id, not exhausted, and not itself unhealthy;
- once the last failure is older than 30 min, the next call goes to the preferred backend again (a probe). If it answers,
  its streak clears (existing code) and work stays there; if it fails, the streak's timestamp is refreshed and the next
  30 min go to the fallback again;
- if no candidate qualifies, work stays on the preferred backend (today's behaviour).

Approved quota proposals keep their precedence when the preferred backend is *exhausted*; this rule only applies while it
is not exhausted. The streak's "last failure" is `config_kv.set_at` of its row (already written on every failure).

**Opt-out**: `llm.failover_on_unhealthy` (default `true`); `false` restores "report only".

### 2.3 Visible

- `resolveActiveBackend` (the one writer) records the transition: entering failover writes audit `llm_backend_failover`
  `{from, to, reason, failures, last_error}` once and a `config_kv` row `llm_backend.failover`; leaving it (preferred
  answered) writes audit `llm_backend_switch` `{from, to, reason: "<preferred> answered again"}` and deletes the row.
- `describeBackendState` returns `failover: {from, to, since} | null`; `formatLlmStatus` prints
  `ccmem: llm failover claude -> codex since <iso>: claude failed 3+ calls in a row without a quota limit; it is retried every 30 min`.
  The existing `backend=` field already shows the active one.
- `proposalNotice` (renamed in spirit, same export) returns, when there is no open proposal but a failover is active,
  `ccmem: background memory work moved from claude to codex at <iso> because claude kept failing (last: <error>). Tell the user; it moves back once claude answers.`
  It is read by both the session-start and the prompt-submit context-file writers, so the user sees it in every session
  until claude recovers.

### 2.4 Cost (why this is acceptable despite §5.5)

§5.5 asks first because a fallback may bill per token and shares quota. The human ruled that a silent outage of memory
extraction is worse than unasked spend on the next backend in *their own* `backend_order`; the notice in every session
plus the opt-out keep it visible and reversible. Quota exhaustion still asks (it has a known reset; waiting is cheap).

## 3. Not in scope

Re-running the four lost sessions (operational, done by hand: `ccmem admin cron run summarize_pending --session <id>`);
resolving the command path before calling (a missing fallback becomes unhealthy after three spawn failures and is skipped);
per-task-type backend choice.

## 4. Acceptance criteria (each with the mutation that must turn it red)

| # | Criterion | Mutation |
|---|---|---|
| A1 | A spawn failure leaves the task queued with a delay ≥ 60 s, also after more than three attempts. | Drop `backendUnavailable` from `isRetryableTaskError`, or count it against the cap. |
| A2 | The delay doubles per attempt and stops at 1 h. | Remove the cap. |
| A3 | With claude unhealthy (3 non-quota failures, latest < 30 min) the next call runs codex; audit `llm_backend_failover` once. | Drop the new rule in `pickActiveBackend`. |
| A4 | Latest claude failure older than 30 min ⇒ the next call is claude; claude answering clears the failover row and audits the switch back. | Never probe (compare against `Infinity`). |
| A5 | A fallback that is itself unhealthy or exhausted is skipped; none left ⇒ preferred. | Drop the candidate filter. |
| A6 | `llm.failover_on_unhealthy: false` ⇒ preferred runs, no failover row. | Ignore the setting. |
| A7 | `admin daemon status` / `admin llm status` print the failover line; the context file written at session start leads with the failover notice. | Drop the line or the notice. |
| A8 | Quota exhaustion still opens a proposal and switches nothing (existing tests stay green). | — |

## Revision 1 — independent review round 1 (same session)

The review found three defects in §2.2/§2.3 and a simpler shape; this revision replaces §2.2's probe rule, §2.3's
`llm_backend.failover` row and §2.1's attempt counting. Text above is kept as written.

1. **"Down" has one definition, with a clock, for every backend.** A backend is *down* while its non-quota streak is
   ≥ 3 **and** the streak row's `config_kv.set_at` is younger than 30 min. A fallback candidate must be known, not
   exhausted and not down — so an old streak (codex broken for days under #445, later fixed) no longer bars it forever.
2. **The probe refreshes the clock when it is chosen, whatever its outcome.** `resolveActiveBackend` (the only writer)
   picks the preferred backend once its streak is stale and, in the same call, sets the streak's `set_at` to now. So at
   most one probe per 30 min, a probe that times out (timeouts never touch the streak) does not pin every later call to
   the hung backend, and two processes probing at once is bounded the same way.
3. **No new state row.** Failover is derived: `pickActiveBackend` (read-only, shared by status) returns a fallback when
   the preferred backend is down, failover is on and a candidate exists. Audits ride the streak's own transitions:
   `recordBackendFailure` writes `llm_backend_failover {from, to, failures, last_error}` when the streak reaches exactly 3
   (one process increments it there) and a candidate exists; `clearBackendFailures` writes `llm_backend_switch
   {from: <fallback>, to: <preferred>, reason: "<preferred> answered again"}` when it clears a streak ≥ 3 that had a
   candidate. Status and the session notice are computed, so they stop the moment the streak clears.
4. **Quota stays on §5.5, for the preferred backend only.** `recordExhaustion` opens a proposal only when the exhausted
   backend is the preferred one; an exhausted fallback is simply not a candidate (the next one in order is, or none ⇒
   the preferred backend runs, as today). Candidate order reuses `nextAvailableBackend`'s wrap-around over
   `backend_order` with the health filter added.
5. **A spawn failure really does not count.** The retry row keeps the task's `attempts` unchanged and carries its own
   count in `error_excerpt` (`backend_unavailable:<n>: <message>`); the 1 min → 1 h delay doubles on `<n>`. A probe that
   exits non-zero is tagged the same way (the backend is at fault, not the task), so the task goes to the fallback next.
6. **Entering failover pulls waiting spawn-failure retries forward** (`scheduled_for = now`), as `approveProposal` does for
   exhaustion waits, so they run on the fallback at once instead of after up to an hour.
7. **The notice names the fix**: `… If claude was reinstalled, restart the daemon or set llm.commands.claude.`

Criteria added: **A5b** an old (≥ 30 min) streak on the fallback does not bar it (mutation: candidate filter ignores
time); **A9** after a failed probe the next 30 min go to the fallback again (mutation: no `set_at` refresh on probe);
**A10** a probe that times out still moves work back to the fallback for 30 min (same mutation); **A11**
`admin llm status` writes nothing (mutation: describe via `resolveActiveBackend`); **A12** an exhausted fallback opens no
proposal (mutation: drop the preferred-only guard); **A13** after nine spawn failures the task's first non-zero exit is
still retried (mutation: keep incrementing `attempts`); A3's "audited once" is tested with two calls after the third
failure; A4's switch-back audit has the mutation "drop the audit in `clearBackendFailures`"; A7 also covers the
prompt-submit rewrite.

## Revision 2 — gate finding (same session)

The ccmem gate showed claude's short 429s (a rate limit with its own `retry-after`, not exhaustion) counted toward the
non-quota streak (#445 behaviour) and so, three in a row, would now move work to another backend for 30 min. A failure
that carries a `retryAfter` is quota-like and transient — its task already waits it out — so it no longer advances the
streak. `tests/integration/daemon-loop.test.mjs` clears streaks before each test (its tests exercise one call path each).
