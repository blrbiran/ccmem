# Hook service round eight: an acceptor that always answers, a warm embedding model, resident lexical and stable reads, then CJK ranking

Orca issue #644, round eight · 2026-12-09 · design only, no production code in this commit ·
base: ccmem `main` at `c22be5c docs(handoff): ccmem round seven; condense round six to its conclusions`.
Inputs: `2026-12-09-warm-hook-service-design.md` (§3, §4, §9, §11, §12; "WHS" below) and
`2026-12-09-trigram-fts-design.md` (§2.2, §10; "TFS" below).

The person's direction for this round: total optimum over the simple fix, least technical debt, minimal human
intervention, production grade; priority performance > low tech debt > good algorithms > maintainability > less code.
The 100 ms pre-accept window stays (ruled). TFS §10 Q2 (CJK lexical retrieval) and Q3 (`_`/`%` wildcards) are now
ruled "do it": Q3 after the resident lexical index, Q2 decided by an offline evaluation, not by taste.

## 0. Headline

1. **The round-seven explanation of the window refusals is not supported by the data.** WHS §12 suspected the serial
   queue: a hook arriving while the worker runs another request gets no `ready`. Since the deploy, **1 of 27** window
   refusals overlapped a served request, **2 of 28** overlapped a daemon task on the main thread (base rate 4.9%), and
   there was one daemon generation. Across 7 days only **2.4%** of hooks start while another hook is in flight. What
   the refusals do follow is **time**: 26 of the first 60 hooks after the deploy were refused, 2 of the next 61. The
   data shows clustering in time; it does **not** show that load is the driver (one of the two late refusals came at
   load ≈ 120, and at that load only 2 of 61 were refused). Under load ≈ 120 an idle worker answered a no-work request
   in p99 63 ms / max 322 ms; a control process at the **same** scheduling priority (PRI 20) answered in p99 27 / max
   100 ms, and one at the shell's priority (PRI 31) in max 16 ms (§1.3). So both the worker and its priority clamp
   matter for the tail the 100 ms window sees. The mechanism is **not** pinned down (§1.5); §4.5 adds `load1` and
   the client's wait to the metrics line so the next pattern can be attributed.
2. **Two candidate fixes, both measured before they ship:** (a) a thread that holds no large heap, runs no synchronous
   SQLite and does nothing but accept, check and answer `ready`, with an admission-controlled queue in place of a
   blind 100 ms timeout; and (p) the daemon's launchd `ProcessType`, because a thread inside a clamped process cannot
   escape the clamp. (a)'s load gate (§4.6) runs the acceptor, a null thread, a same-priority control and an
   unclamped control side by side, so the gate also says whether (p) is needed.
3. **One compute worker is enough (K = 1).** Offered load is 0.0067 Erlang. A second worker would help about 2.4% of
   hooks by a few hundred ms and cost a second isolate plus, unless shared, a second 77 MB vector copy. Sharing the
   vectors through a `SharedArrayBuffer` is designed (§5.2) and deferred behind a measured trigger.
4. **The largest lever found this round is not in the brief: ollama unloads the embedding model after 5 minutes.**
   Since the deploy, 22 of 81 prompts came more than 6 minutes after the previous one and paid embedding p50
   **1,409 ms** against 309–383 ms for the rest. ccmem never sends `keep_alive`. Slice (g) sends it (default `30m`)
   and **ships first**: it is independent of the service.
5. **The resident lexical index (c) and the stable-section cache (e) are closed, not built.** Their work already runs
   while the embedding request is in flight (WHS §11 A2): on all 57 prompts since the deploy, `retrieval_ahead_ms`
   (p50 53) was below `retrieval_embed_ms`, so neither would shorten a hook (§7, §8). Reopen conditions are written.
6. Order: (g), (a), (p), (d) on the SQL query alone, then (f) — a ranked CJK lexical channel that ships only if a
   predeclared offline evaluation says it is not worse. **No slice needs a schema migration** (§10).

## 1. Step 1 — measured before designing

All reads of the person's data are read-only. `metrics.jsonl` and `metrics.jsonl.1` were copied with `/bin/cp -f`
to the session scratchpad first. The analysis scripts are written out in Appendix A. The two that the criteria re-run
are committed under `docs/research/` with this spec. Observed at `c22be5c`, between 09:13 and 09:28 +08:00 on
2026-12-09. The daemon generation under study started at 02:56:58 +08:00 (`daemon-start-history.json`
`1796756218732`; `ps` elapsed 06:19:15 at 09:16).

### 1.1 Where the refusals are, and where they are not

Two copies of `metrics.jsonl` were taken: **copy 1** at 09:14 (last line 01:14:18Z; 114 hook lines with `hook_path`,
27 `window`) and **copy 2** at 09:21, after the probes (last line 01:21:12Z; 121 lines, 28 `window` — the extra one
is the 01:17:22Z stop). The table below is copy 1; the main-thread and time-split numbers are copy 2, which is why
they say "of 28" and "60 + 61 = 121".

`node docs/research/2026-12-09-hook-refusal-readout.mjs <copy 1> 1796756218732` (exit 0), window
18:57:06Z–01:14:18Z:

| measure | value |
|---|---:|
| hook lines with `hook_path` | 114 (86 service, 28 inline) |
| inline reasons | 27 `window`, 1 `absent:ENOENT` (the first prompt, before the socket existed) |
| window refusals by hook | prompt_submit 8, stop 16, session_start 3 |
| window refusals whose 100 ms window overlapped a served request (`[ts − service_ms, ts]`) | **1** (a pi and an omp session_start in the same session, 19:15:15Z) |
| … that overlapped no hook at all, any path | 26 |
| sessions | 9 |

Fields used: `hook`, `hook_path`, `service_refused`, `service_ms`, `ms_total`, `ms_business`, `session_id`, `agent`,
`ts` (written after stdout, so a hook's interval is `[ts − ms_total, ts]`; the window of an inline row is
`[ts − ms_business − 100, ts − ms_business]`). For refused rows `ms_total − ms_business` is 126–185 ms, of which a
served row's own overhead is 15–30 ms (`ms_total − service_ms`). So the client's window ran about on time: the
client was not the one asleep, at least not by much.

**Against the daemon's main thread** (`sqlite3 -json "file:…/global.db?mode=ro" "select id,type,started_at,
finished_at,status from tasks where started_at >= 1796756218732"`, then `task-corr.mjs`): 97 tasks (55
`summarize_pending`, 1,123,720 ms in total; 42 `embed_latency_probe`, 128 ms in total) over a 23,121,018 ms span, so a
task runs 4.9% of the time. A task was running at **2 of 28** window refusals and at **3 of 92** served requests:
the base rate, no correlation.

**Against idle time** (`gap.mjs`, idle = time since the previous served request ended): refused/total 4/9 (< 5 s),
6/32 (5–30 s), 3/19 (30–120 s), 7/31 (2–10 min), 7/23 (> 10 min). Flat, apart from the 0–5 s bucket.

**Against time** (`node docs/research/2026-12-09-hook-refusal-readout.mjs <copy 2> 1796756218732
1796766480000`, the third argument splitting at 21:48:00Z): before 21:48Z, 26 of 60 hooks were refused. From 21:48Z to
01:21Z, **2 of 61** were (00:27:53Z and 01:17:22Z, both stop). Round seven ran its benches before and during the
first window at load averages of 80–190 (WHS §11). At 01:17Z the load was ≈ 120 (`uptime` 09:16–09:17 local: 121.70
→ 130.24), yet in the same late period only 2 of 61 were refused. So the data shows clustering in time, not that load
drives it. The metrics line records no load, which is why §4.5 adds it.

**Against restarts:** one daemon generation in the whole window, so none.

**Against the code-stamp walk** (`stamp-cost.mjs`: `codeTreeStamp()` imported from the main checkout and run 60 times,
1 s apart, load 32.6 → 29.5): 166 files, p50 1.35 / p90 3.15 / max 7.92 ms. `readdirSync(cwd)` max 3.72 ms. Not the
cause.

### 1.2 How often hooks overlap at all (7 days)

`node docs/research/2026-12-09-hook-concurrency-readout.mjs <metrics.jsonl.1> <metrics.jsonl> 7` (exit 0),
2026-12-02T01:14Z–12-09T01:14Z:

| measure | value |
|---|---:|
| hooks / sessions | 5,732 / 1,002 |
| started while ≥ 1 other hook was in flight | **139 (2.42%)**, 0 of them in the same session |
| in flight at start: 0 / 1 / 2 / 3 / 4 / 5 | 5,593 / 103 / 28 / 6 / 1 / 1 |
| peak concurrency | 6 |
| offered load (Σ hook time / span) | **0.0067 Erlang** |

### 1.3 How fast the live worker answers, against a control

Request `{"v":0}`. The worker refuses it with `protocol` before the code stamp, before `readdir`, before any handler
or SQLite (`hook-worker.mjs` `refusalOf`, first check). So the measured time is accept + read + the worker's event-loop
latency + write, and nothing is written anywhere. Control: a 10-line node server that refuses anything at once
(`echo-server.mjs`). The live daemon runs at `PRI 20 NI 0` (`ps -o pid,pri,nice`, 09:16; the plist has no
`ProcessType` key, `plutil -extract ProcessType` → no value). `taskpolicy -c utility` gives a process the same `PRI
20`, and a shell runs at `PRI 31`.

| probe (script, load at start → end) | target | n | p50 | p90 | p99 | max | > 100 ms |
|---|---|---:|---:|---:|---:|---:|---:|
| A: `probe.mjs 80 250`, one warm process, targets alternated (121.70 → 130.24) | live worker | 80 | 8.1 | 45.3 | 1,340.7 | 1,340.7 | 2 |
| | control, `PRI 31` | 80 | 0.6 | 2.7 | 15.9 | 15.9 | 0 |
| | control, `PRI 20` (utility clamp) | 80 | 0.8 | 8.8 | 50.5 | 50.5 | 0 |
| B: `probe2.mjs 240000 100`, live and `PRI 20` control in parallel every 100 ms (122.62 → 68.38) | live, no served request in flight | 2,159 | 1.7 | 17.1 | 62.8 | 322.0 | 7 |
| | live, during a served request | 3 | 135 | 865.9 | — | 865.9 | 2 |
| | control `PRI 20`, same instants | 2,159 | 0.3 | 3.5 | 26.5 | 100.5 | 1 |
| C: `fresh-run.sh 60`, one fresh node per call, the real `callHookService` with its 100 ms window (28.01 → 29.45) | live | 60 | 2.6 | 9.9 | — | 50.1 | 0 (60/60 `refused`) |
| | control `PRI 20` | 60 | 2.2 | 3.2 | — | 12.2 | 0 |

A `taskpolicy -b` control (`PRI 4`) never got to `listen` in 5 minutes at load ≈ 120, and it ignored SIGTERM. It was
stopped with `kill -9`. That is an aside: the daemon is not at that level.

### 1.4 Where a served prompt's time goes in production (not the bench)

`metrics.jsonl` since the deploy, `prompt_submit` rows (`slow-prompts.txt`, `embed-idle.mjs`):

| | n | `ms_business` p50 | `retrieval_embed_ms` p50 / p90 | `retrieval_db_ms` p50 | `prompt_chars` p50 |
|---|---:|---:|---:|---:|---:|
| `ms_business` > 1,200 | 20 | 1,612 | **1,412 / 1,766** | 72 | 2,000 |
| `ms_business` ≤ 1,200 | 37 | 527 | 372 / 537 | 42 | 2,000 |

By the idle time before the prompt (any session, `embed-idle.mjs … 1`): previous prompt 0–60 s ago, embedding p50 329
ms (n 12); 60–240 s, 383 (n 34); 240–300 s, 316 (n 6); 300–360 s, 309 (n 6); **360–1,800 s, 1,409 (n 22)**. ollama's
`/api/ps` (09:27, read-only `curl`): `bge-m3:latest`, `size` 301,182,484 bytes, `expires_at` = last use + 5 min. That is
the default `keep_alive`. Over 7 days, 241 of 3,399 embedded prompts followed a 300–1,800 s gap and 22 a longer one.
(In the 7-day data the step is much smaller, 223 vs 128 ms p50. Something else kept the model loaded earlier in the
week. This is not explained here, and §7's readout re-measures it.)

Two facts follow. Live prompts are **2,000 characters at p50**, the retrieval cap, while the bench corpus is ≤ 600, so
the bench's 62 ms embedding understates production by about 5×. And the embedding, not anything this service does, is
the bulk of a served prompt.

### 1.5 What is and is not established

Established: the refusals are not explained by concurrent hooks (1/27), main-thread tasks (base rate), restarts
(none), or the code stamp (≤ 8 ms). They cluster in time (26/60, then 2/61). Under load, the idle live worker answers
with a p99 2.4× and a max 3.2× that of a same-priority control, and it does exceed 100 ms. The priority clamp itself
also costs tail latency: in probe A the PRI 20 control's p99/max was 50.5 ms against 15.9 ms at PRI 31 (≈ 3×), and the
100 ms window is a tail measure.

Not established: why the worker is slower than the same-priority control, or whether load drives the clustering.
Candidates are the worker isolate's GC after a request (its heap holds the handlers' allocations; the control's heap
is tiny), process-wide effects of the daemon's other threads, and paging of a large idle process. Probe B's 7-in-2,159
rate is far below the 26-in-60 of the first window, so the first window had something more (real requests, not
`{v:0}`; something time-dependent). §4.6's gate is built to tell these apart before (a) ships, and §4.5's fields make
the next live pattern attributable.

## 2. Decisions

| slice | what | ships | human step |
|---|---|---|---|
| order | slice | what | ships | human step |
|---|---|---|---|---|
| 1 | (g) | ollama `keep_alive` on every embed request, config `embedding.ollama_keep_alive`, default `"30m"`, validated | first, independent of the service | none |
| 2 | (a) | §4.5 metrics fields, then acceptor thread + admission-controlled queue; K = 1 compute worker | after its gates | none (code change; the daemon restarts onto it, #581) |
| 3 | (p) | the daemon's launchd `ProcessType` (§4.7) | only if §4.6 says the clamp matters, and after its own A/B | none beyond `ccmem admin daemon restart` (regenerates the plist) |
| 4 | (d) | `_` `%` `\` literal (`ESCAPE`) in `likeSearch` | own commit, SQL only | none |
| 5 | (f) | ranked CJK lexical candidates (BM25 over the existing tokens) | **last**, only if §9's predeclared evaluation passes; config switch | none (paid judge run allowed this round, bounded, §9.3) |
| — | (b) | K and vector sharing | **decision only**: K = 1; `SharedArrayBuffer` design kept, with the trigger that reopens it | — |
| — | (e), (c) | stable-section cache; resident lexical index | **closed** with numbers and reopen conditions (§7, §8) | — |

Rejected for this round:
- **Raise the window.** Ruled out by the person. It would also move the cost onto the case where the service is dead.
- **K > 1 now.** See §5.
- **A trigram path.** TFS §3 measured it; unchanged.

Correction to the first draft: it said a plist change takes effect only through `ccmem install`. That is wrong.
`ccmem admin daemon restart` → `restartDaemon` → `rewritePlistIfAllowed` (`scripts/lib/admin/daemon.mjs`) regenerates
the plist from `renderDaemonPlist` when the template changed. Only the #581 self-restart keeps the old plist. So (p)
reaches the live daemon at the next manual restart, with no install.

## 3. What does not change

- The wire's two-phase commit: the handler runs only after the client's `go`. The client runs inline only before it
  has sent `go`. After `go` it never does (WHS §9 item 1). Every existing refusal rule — `protocol`, `root`,
  `code-changed`, `cwd:<code>`, `stopping`, socket path too long, flag off — keeps its meaning and its reason string.
- The late-`ready` rule (`GO_WAIT_MS − GO_MARGIN_MS`), the deferred window verdict (`setImmediate`), and the worker's
  close on a missing `go` (WHS §11 review fixes 1, A4).
- The handler code, its per-request `openDb`, its writes and their order (WHS §3.4). The env swap and stderr capture
  stay inside the one thread that runs handlers, one request at a time. `worker_threads` give each thread its own
  `process.env` copy unless `SHARE_ENV` is passed, and it is not.
- The resident vector index: one owner thread, the same refresh, the same bit-identical guarantee.
- The 100 ms window and `HARNESS_TIMEOUT_MS`.

## 4. Slice (a): the acceptor

### 4.1 Shape

```
daemon main thread ──spawns──► acceptor thread  (listens on hook.sock; no node:sqlite import, no sync fs on the request path)
                    ──spawns──► compute thread   (today's hook-worker minus the server: modules, vector index, handlers)
acceptor ◄──MessageChannel──► compute
```

- The **compute thread** is today's `hook-worker.mjs` without `createServer`. It loads modules, takes the code stamp
  as today (the load/stamp loop), warms the vector index (WHS §11 A1), then posts `{type:'warm', loadedStamp}`. It
  takes `{type:'run', id, request}` and answers `{type:'done', id, outcome, stderr, indexRowsRead, msBusiness}`, one
  at a time, as `handle()` does after `go` today.
- The **acceptor thread** listens only after `warm`, as the worker listens only after warming today. Per connection it
  reads the request line and runs the refusal checks: `protocol`, `root`, `stopping`, `code-changed`, and `cwd`.
  - `code-changed` reads a **cached** stamp. A 1 s background timer in the acceptor refreshes it with today's
    synchronous `codeTreeStamp()` walk (p50 1.35 / max 7.92 ms, §1.1). That is the same ≤ 1 s staleness as
    `hook-worker.mjs` today. It is not an `fs.promises` walk, which would take 166 round trips through the 4-thread
    libuv pool.
  - `cwd` uses `fs.promises.readdir`, so a hung mount cannot stall the acceptor.

  Then admission (§4.2), then `ready`, then it waits for `go` (`GO_WAIT_MS`, the same deferred verdict). On `go` it
  enqueues. When the compute thread is free it dequeues (§4.3's skip rule) and posts `run`; on `done` it writes the
  line and closes.
- `waitForGo` becomes per connection, not per queue head. So a slow client's `go` no longer delays the next client's
  `ready`. That is the serial-queue defect WHS §12 named. The data says it matters for about 2.4% of hooks, but it is
  real.
- The protocol version goes to `2`: the request gains `deadlineMs` (the client's remaining harness budget, which
  `hook.mjs` computes today and keeps to itself). A version mismatch is refused (`protocol`). The rollout is safe both
  ways: a v1 client meets a v2 service → `protocol` → inline, and vice versa. The first draft said "the code stamp
  already makes client and service the same tree". That is false: the stamp covers only the service's own tree, and
  a client in another checkout is not detected by it. The version check is what protects the wire. Nothing else in
  the wire changes.
- **Acceptor death:** the host stops the compute thread (after its in-flight request, bounded by `STOP_DRAIN_MS`) and
  disables the service for the process lifetime. With no socket, every hook runs inline.

### 4.2 Admission

The acceptor keeps, per mode, a ring of the last 32 served handler times (`msBusiness`). Until it holds 8, the
per-mode prior is the p90 measured in §1.1's window: prompt 1,700, stop 410, session_start 1,450 ms. For an arriving
request:

```
pending    = connections that got `ready` and have not yet sent `go` or closed   (they may commit any moment)
           + committed connections waiting in the queue
ahead      = (in-flight: max(0, p90(mode_inflight) − elapsed_inflight)) + Σ p90(mode) over `pending`
admit iff  nothing in flight and pending is empty                     (an idle service always admits)
        or ( ahead ≤ maxQueueWaitMs                                  (hook_service.max_queue_wait_ms, default 250)
             and ahead ≤ deadlineMs                                  (the queue wait fits the client's budget)
             and |pending| < 4 )
otherwise  { refused: "busy" }  at once → the client runs inline immediately (no 100 ms wait)
```

`deadlineMs` is already `HARNESS_TIMEOUT_MS[mode] − 500 − elapsed` (`scripts/hook.mjs`). The first draft subtracted
another 500 ms and added the own-mode p90 to the deadline clause. Then a session_start (2,000 − 500 = 1,500 ms budget,
prior p90 1,450) was refused `busy` even by an idle service, and since the ring learns only from served requests, it
never stopped. Fixed: an idle service admits unconditionally, and the deadline clause bounds only the queue wait. The
handler's own running time against the budget is `withHookSafety`'s job, as today.

Why 250 ms: it is the measured gain of service over inline at p50 (bench WHS §10: 531 − 335 = 196; WHS §11 A4: stop
506 − 323 = 183, session_start 455 − 252 = 203; live since the deploy: prompt 767 − 626 = 141). Waiting longer than
the gain is slower than running inline. Waits are estimated with the p90, so admission errs toward inline. `busy` is
a new refusal reason, issued before `ready`, so it carries the same "nothing ran" guarantee as the others.

### 4.3 Exactly once, restated for two threads

The handler runs only after the acceptor has read `go` on that connection, and the compute thread runs only `run`
messages. The acceptor posts `run` only for a connection that is in state `committed`. A connection whose `go` never
comes is closed (as today).

**Dequeue skip.** At arrival the acceptor converts the client's `deadlineMs` into an absolute deadline on its own
clock. When it dequeues a committed request, it **does not run it** if the socket is gone or that deadline has
passed. It closes the connection instead, and the client reads `lost` or has already read `timeout`. Running it
anyway would write `recent_injections` (`prompt-submit.mjs`) for context the agent never received. Not running is
safe: the client committed, so it never runs inline, and the prompt gets the empty context, which is what `lost` and
`timeout` already mean. A request already running when its client goes away finishes, as today.

If the compute thread dies, the acceptor closes every committed connection (the clients read `lost`), refuses the
rest with `stopping`, and the host disables the service for the process lifetime (WHS §9 item 10). **On stop:**
refuse new and uncommitted connections (`stopping`), close the committed-but-queued ones (their clients read `lost`),
and let only the in-flight request finish within `STOP_DRAIN_MS` (3,000 ms). Draining four queued prompts at a p90 of
1,700 ms each would run into the terminate.

### 4.4 Cost

One more isolate: the acceptor loads `node:net`, `node:fs`, `hook-service.mjs` and the stamp code, about 10–20 MB of
RSS (to be measured; criterion A7 caps it). Each request crosses one `MessagePort` twice: the request with the
client's environment (a few KB) and the result. Today's 277 MB is otherwise unchanged.

### 4.5 Observability (first commit of the slice, before the acceptor)

The client adds `service_wait_ms` (call start → `ready` or refusal) and `load1` (`os.loadavg()[0]`, one syscall) to
the metrics line whenever it tried the service. The service adds `service_queue_ms` (accept → `run`). Without these
the next refusal pattern cannot be attributed. This commit also ships `docs/research/2026-12-09-hook-refusal-readout.mjs`
(committed with this spec), extended to bucket refusals by `load1`.

### 4.6 Load gate (decides whether (a) fixes the refusals; runs before merge)

New `docs/research/2026-12-10-acceptor-probe.mjs`.

**Setup.** It starts the service on a `sqlite3 .backup` copy in a temporary data root, with the real config
read-only and a fake embedding provider. The service process runs under `taskpolicy -c utility`: the same PRI 20
clamp the launchd daemon has, so it is tested in the clamp it lives in. Next to it:
- a **null thread** in the same process (a worker that only answers pings);
- a **clamped control** (an outside process at the same `taskpolicy -c utility`);
- an **unclamped control** (an outside process at the shell's PRI 31).

**Load.** A request generator keeps the compute thread busy about 50% of the time with the 110 corpus prompts.
**Rule 17:** every replayed request has its `hookData.cwd` rewritten to a fresh temporary directory, because the
handlers write `.ccmem/context-*.md` and `.git/info/exclude` under `cwd` (`context-file.mjs`), and the corpus's real
cwds are the person's projects.

**Measurement.** Every 100 ms for 5 minutes it measures time-to-`ready` (acceptor), to-pong (null thread) and
to-refusal (both controls), and prints `uptime` and the daemon-equivalent RSS at start and end.

**Pass (exit 0):** acceptor p99 ≤ max(20 ms, 2 × clamped-control p99), **and** count(acceptor > 100 ms) ≤
count(clamped control > 100 ms) + 1 over the same instants. The first draft's "0 samples over 100 ms while busy" would
fail an ideal acceptor about half the time, since the control itself crosses 100 ms (probe B: 1 in 2,159). The null
thread is reported against the same bounds. The run is valid only at load1 ≥ 40 at start (exit 2 otherwise: wait for
real load, never synthesise it with CPU burners on a shared machine).

**Readout, which also decides (p):**
- If the acceptor meets the bounds against the clamped control but not against the unclamped one, by a margin that
  shows up as > 100 ms samples, the clamp is costing the window. That opens (p).
- If the null thread also fails against the clamped control, the slowness is process-wide inside the daemon. That
  is the same conclusion for (p), plus a note that (a) alone is not enough.

### 4.7 Slice (p): the daemon's `ProcessType`

`renderDaemonPlist` (`scripts/lib/admin/daemon.mjs`) emits no `ProcessType`, `Nice` or `LowPriorityIO`. launchd then
applies its default light limits, which is the observed PRI 20. Candidates: `Standard` (= today), `Adaptive` (boosted
while a client of the daemon's XPC/mach port is active — the hook socket is a Unix socket, so likely no boost; to be
measured), `Interactive` (app-level limits).

Weighed against it: the daemon's `claude -p` children (`summarize_pending` and 7 other callers) inherit the
scheduling class. An `Interactive` daemon makes those background LLM jobs compete with the person's foreground work.
If (p) ships, it ships with the children explicitly demoted (`taskpolicy -c utility` in the spawn wrapper, or
`setpriority` before exec), and the A/B shows that summarize task timing (`daemon-cost.jsonl` `monotonic_ms`) does
not regress.

It is reversible: the template change reaches the daemon at the next `ccmem admin daemon restart`
(`rewritePlistIfAllowed`), and reverting the commit plus a restart undoes it. Gate: the §4.6 probe run with the service
process at the candidate class, against the clamped run, at load1 ≥ 40. Ship only if count(> 100 ms) drops and p99
improves.

## 5. Slice (b): K, and sharing the vectors

### 5.1 K = 1, by the numbers

| K | who waits | expected saving per hook (7-day mix) | memory |
|---|---|---|---|
| 1 + admission queue | 2.42% of hooks start with ≥ 1 in flight; they wait ≤ 250 ms or go inline at once | — | +1 small isolate (acceptor) |
| 2 | 0.63% start with ≥ 2 in flight (36 of 5,732) | ≈ 0.018 × ~200 ms ≈ **4 ms** | +1 compute isolate (modules + handler heap); +77 MB unless vectors are shared |

A second compute thread buys about 4 ms per hook on average, plus a refresh protocol across threads, which is the
hardest part of the vector index to keep exact. Not worth it at 0.0067 Erlang.

**Trigger to reopen:** over any 7 days, `service_refused = "busy"` above 2% of service attempts, or more than 5% of
hooks starting with ≥ 1 in flight (`hook-concurrency-readout.mjs`). Either means the usage changed (more parallel
agents) and K = 2 is worth its cost.

### 5.2 If reopened: the shared-vector design (recorded now so it is not reinvented)

- The vectors already live in one `Float32Array` with a `Float64Array` of norms (WHS §11 A3). Back both with
  `SharedArrayBuffer`s and add an `Int32Array` control block: `generation` (seqlock), `dim`, `capacity`.
- **One writer.** Refresh stays with a single thread, the "index owner": compute thread 0. Other compute threads ask
  it for a refresh over the `MessagePort` and wait. The other threads only read slots.
- **Readers stay exact.** A reader takes `g1 = Atomics.load(generation)`, retries while `g1` is odd, scores, then
  checks `generation == g1`; if not, it rescores. The writer increments `generation` before and after each batch of
  slot writes. Growth allocates new SABs and broadcasts them; readers switch at their next query. The arithmetic is
  untouched (same products, same order, the same precomputed `sqrt`), so it is bit-identical to the scan. The
  equivalence test runs with two reader threads and a writer that re-embeds rows mid-query.
- The id → slot map and the TEMP table stay with the owner. Readers get an `Int32Array` slot → id table in the same
  SAB, generation-checked in the same way.

## 6. Slice (g): keep the embedding model loaded — ships first

- `scripts/lib/embedding/ollama.mjs`: every `/api/embed` body (all of them go through `embedBatch`: the prompt's
  embedding, the `load()` dimension probe, the daemon's backfill) carries `keep_alive`. The value comes from
  `config.embedding.ollama_keep_alive`, default `"30m"`, set in **both** `DEFAULT_CONFIG` (`scripts/lib/config.mjs`)
  and `config.default.json` (the #436 drift rule; the parity tests pin it).
- **Validation.** ollama answers 400 to an invalid `keep_alive`, and a 400 on every embed would open the circuit with
  no visible cause. So a value is accepted only if it is:
  - a finite number (seconds; negative = keep forever, 0 = unload at once), or
  - a Go duration string (`^[-+]?((\d+(\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h))+$`, or `"0"`).

  Anything else falls back to `"30m"` with one stderr warning per process naming the key and the bad value. The
  validator lives in `config.mjs` (`resolveOllamaKeepAlive`), next to the default.
- Why 30 min: of the prompts that today fall past the 5-minute unload, 241 of 263 over 7 days (92%) follow gaps of
  ≤ 30 min. The cost is the model staying resident (ollama reports 301 MB) for up to 30 min after the last prompt. It
  is reversible in config, so the agent decides it (Orca Rule 1, step 2), not a person.
- Limits, stated:
  - ollama applies the `keep_alive` of the **last** request for a model, so another client on the same server can
    shorten it.
  - ollama may still evict the model under memory pressure or `OLLAMA_MAX_LOADED_MODELS`.
  - With a remote `ollama_base_url`, the model stays resident on a shared server for 30 min. That server's owner can
    cap it with `OLLAMA_KEEP_ALIVE`.
  - The server-side alternative (`OLLAMA_KEEP_ALIVE` in the person's environment) needs a person and touches every
    model, so the per-request field is preferred.
- Not a retrieval change: same model, same vectors. The query-embedding cache and signatures are unaffected.

## 7. Slice (e): stable-section cache — closed, with a reopen condition

**Why closed.** `selectStableRows` already runs while the embedding request is in flight (`whileEmbedding`,
`prompt-submit.mjs`; WHS §11 A2), and so does `lexicalCandidates`. Measured on the 57 `prompt_submit` lines since the
deploy (copy 2; `node docs/research/2026-12-09-ahead-vs-embed-readout.mjs <copy 2> 1796756218732`): every line carried `retrieval_ahead_ms` and an
embedding. In **0 of 57** was `retrieval_ahead_ms` (p50 53 ms) larger than `retrieval_embed_ms`. A faster read hidden
under a longer wait does not shorten the hook. What runs after the embedding, `buildStableSection` over the
pre-read rows, is O(n) since WHS §10, and nothing here measured it as a visible share.

**Reopen if** a profile of the served hook shows the post-embedding stable-section render above 20 ms at p50, or
session_start (where no embedding hides it) shows the stable section above 20% of its handler time. The design to use
then is kept here, with the review's corrections:

```
key = projectKey, disableScopeIsolation,
      member_ids text of each cache row (string equality; 105,443 bytes in all on the live store, 37 rows),
      the ordered list of (id, updated_at, scope, pinned) of the member rows that pass INJECTABLE_WHERE now
      -- one SQL over json_each(ids) reading no `content` (the saving over today's read must be measured first:
         it still parses ~5k ids through json_each)
hit  → replay the cached {text, ids} and stderr lines; miss → today's code path
```

`content` is the only input taken through `updated_at`. The static scan found 0 `UPDATE memories … SET content`
statements, but a regex cannot see dynamic SQL or a person's manual edit of the store. The equivalence test must change
`pinned` and `scope` **without** bumping `updated_at` (they are read directly, so they must not depend on it).

## 8. Slices (c) and (d)

### 8.1 (c) Resident lexical index — closed, with a reopen condition

Closed for the reason in §7: `likeSearch` runs inside `lexicalCandidates` while the embedding is in flight, and in
0 of 57 prompts did that work outlast the embedding. With (g) the embedding shrinks to ~330 ms at p50, still well
above the 53 ms p50 of the ahead work.

**Reopen if:** path B (no embedding: provider off, circuit open) becomes common, or `retrieval_ahead_ms >
retrieval_embed_ms` on more than 5% of prompts over 7 days. The structure to build then is recorded with the review's
corrections:
- folded contents plus code-point-bigram postings, with integer keys `cp1 * 0x110000 + cp2` and CSR/delta-encoded
  postings;
- one `(id, updated_at)` TEMP diff shared with the vector index (both refresh on every request, since the handler's
  own commits move `data_version`);
- tokens round-tripped through UTF-8 before matching (a lone surrogate binds as U+FFFD), with lone surrogates in the
  test alphabet;
- BLOB `content` (returned as `Uint8Array`) handled like SQLite does;
- "row for row" holds within one read transaction, modulo commits by other connections between the two paths' reads;
- the filter, the ordering columns and `LIMIT` always come from SQL;
- the exact LIKE semantics of TFS §2.2, plus NUL and `_` = one code point pinned by test.

### 8.2 (d) Literal `_`, `%`, `\` — own commit, on the SQL query alone

`likeSearch` escapes `\`, `%` and `_` in each token (in that order: `\` first) and adds `ESCAPE '\'` to each `content
LIKE ?`. Inline and service run the same function, so they stay equal. The commit and §15 record, on the 110 real
prompts, how many tokens contain `_`, `%` or `\`, and on how many prompts the id list (at the caller's limit and at ∞)
changes. The number is recorded, not gated: the fix is ruled. `legacySubstringSearch` (JS `includes`) already treats
them literally, so (d) also removes a disagreement between the two lexical fallbacks.

## 9. Slice (f): a ranked CJK lexical channel — last, and only on evidence

Depends on (d): its `df` and `tf` use literal token matching, the semantics (d) establishes.

### 9.1 The defect

On all 110 real prompts the AND-mode FTS returns fewer than 3 rows and `likeSearch` supplies the lexical candidates
(TFS §1). `likeSearch` picks, from p50 213 / p90 2,707 matching rows, the ~18 most recently touched rows that contain
**any** token. That is recency, not relevance. 71% of the tokens are 2-character CJK words.

### 9.2 Arms (predeclared; the evaluation picks, not a person)

Both arms keep the same tokens (`extractShortTokens`, so no new tokenizer) and the same population and filter, and they
replace only how the fallback picks its rows:
- **C-order:** the fallback's rows are the top `limit` by BM25 over the tokens. The formula is Lucene's: `Σ_t idf(t) ·
  tf·(k1+1) / (tf + k1·(1 − b + b·dl/avgdl))`, with `idf(t) = ln(1 + (N − df + 0.5)/(df + 0.5))`, k1 = 1.2, b = 0.75.
  The inputs:
  - `tf` = non-overlapping occurrences of the token in the ASCII-folded content;
  - `df` = rows of the eligible in-scope population containing the token, with `N` = that population;
  - `dl` = document length in code points, and `avgdl` its mean over the population.

  Ties go to today's order (`pinned DESC, last_touched_at DESC, id ASC`). Fusion is unchanged: LIKE rows still get
  `ftsScore` 0.
- **C-full:** C-order, plus the min-max-normalised BM25 as the `fts` component for those rows (weight 0.4, as for FTS
  rows today). When max = min, every row gets 1, as `normalizeRank` does today.

Rejected before measuring: character bigrams over raw prompt text. They add a bigram for every boundary between two
words, and the segmenter already yields 2-character words for 71% of tokens.

**Both paths compute it the same way, without a migration.** With (c) closed there is one implementation. One SQL pass
over the eligible in-scope rows gives:
- `N`, and `df` per token (`SUM(content LIKE ? ESCAPE '\')`);
- for matching rows, `tf` via `(length(lower(content)) − length(replace(lower(content), tok, ''))) / length(tok)`.
  `lower()` is ASCII-only, the same fold as LIKE, and `replace` counts non-overlapping occurrences;
- `length(content)`.

The score is then computed in JS. Two costs, stated: this reintroduces a per-row `lower()` that TFS removed from the
filter (only on matching rows, but twice per token), so F1's run reports the query time against today's
`likeSearch`. And SQLite's `length()` of TEXT stops at the first NUL, which F1 pins with a NUL-bearing row.

### 9.3 Evaluation (fixed before any run)

- Bundle: `~/.claude/ccmem-eval/and-vs-or-2026-12-02/` (110 cases: 100 real, all CJK; 10 synthetic no-relevant),
  frozen vectors, `scripts/analysis/eval-corpus.mjs replay`, k = 6, the relevance floor on. Each arm runs against A
  (today with (d)) on the same snapshot copy.
- Labels: the existing ones (`labels.jsonl`, rubric `22b7ba74…`, two seeds, self-agreement 0.887). Rows that enter
  either arm's top 6 without a label are judged with the same rubric, seeds and blind batches
  (`2026-12-02-eval-corpus-pooled-model-labels-design.md` §4).
- **Paid run, bounded.** The person allowed necessary paid real runs this round. `pool --count` prints the call count
  before any call; the run refuses above `--max-calls 120`. Spend is reported only from each result's
  `total_cost_usd`, and a missing value is reported as missing.
- **Ship an arm iff, on the 100 real cases**: (1) mean paired Δ relevant-in-top-6 ≥ 0; (2) mean paired Δ
  irrelevant-in-top-6 ≤ 0; (3) on the 10 synthetic cases, injected judged-irrelevant rows do not rise; (4)
  self-agreement ≥ 0.7; (5) 0 unjudged rows among the differing pairs. If both arms pass, take the larger mean Δ
  relevant; on a tie, C-order (smaller change). If none passes, nothing ships and the numbers are recorded. The 95%
  paired-bootstrap CI (10,000 resamples, seed 20261202) is reported, not gated: "not worse" is the bar the brief
  set.
- The verdict is printed by code (the same `decide.mjs` pattern) with every number it used.

### 9.4 Rollout

Config `retrieval.lexical_ranking: "recency" | "bm25"` (and `retrieval.lexical_ranking_fts_weight: true` for
C-full). It is `"recency"` until the evaluation passes; then the default flips in its own commit, carrying the
verdict's numbers. `"recency"` is the rollback. No schema change.

## 10. Rollout, rollback, migrations

| slice | rollout | rollback | schema |
|---|---|---|---|
| (g) | config default `"30m"` (code: hook next session; daemon after its #581 self-restart) | `embedding.ollama_keep_alive: "5m"` | none |
| (a) | code; the daemon restarts onto it (#581); hooks run inline meanwhile | `hook_service.enabled: false` (client at once; daemon stops the threads on restart) or revert | none |
| (p) | plist template; reaches launchd at the next `ccmem admin daemon restart` | revert + `ccmem admin daemon restart` | none |
| (d) | code, both paths | revert | none |
| (f) | config flip after the verdict | `retrieval.lexical_ranking: "recency"` | none |

**No migration is needed in any slice.** Nothing adds a file under `scripts/migrations/`. Each slice carries TFS §6
criterion 5 (`git diff --quiet main...HEAD -- scripts/migrations` and `latestMigrationVersion()` equal to `main`'s).
Per this round's brief, the retrieval-visible commits ((d) and the (f) flip) merge only while a person is awake to see
them go live. Nothing in any of them freezes the hooks.

## 11. Criteria

Every command runs on temporary stores (`TMPDIR=/tmp sh scripts/run-tests.sh <file>`: isolated data root, `HOME`,
claude stub), or on `.backup` copies with temp cwds. Never on `~/.claude/ccmem/**`. Exit 0 = pass. Each mutation is
applied in a `git clone --local` copy and must be **seen red** before the criterion counts (Orca Rule 9); proof of
restore is the byte counts of `git diff` and `git diff --cached` in the main worktree.

| # | criterion (command) | mutation that must be seen red |
|---|---|---|
| G1 | `run-tests.sh tests/unit/ollama-keep-alive.test.mjs`: a fake ollama records `keep_alive` on every `/api/embed` (prompt embed and the `load()` dimension probe) = the configured value; the default is `"30m"`; an invalid value (`"forever"`, `{}`) sends `"30m"` and warns once on stderr naming the key | (i) drop the field from `embedBatch`; (ii) pass the raw config value through unvalidated |
| G2 | `run-tests.sh tests/unit/v014-config-value-parity.test.mjs` (existing): `DEFAULT_CONFIG` and `config.default.json` agree, including `ollama_keep_alive` | remove the key from `DEFAULT_CONFIG` only |
| A0 | `run-tests.sh tests/integration/hook-service.test.mjs`: the metrics line of a served and of a refused hook carries `service_wait_ms` (number) and `load1` (number) | stop recording `service_wait_ms` |
| A1 | same file, with `hook_service.max_queue_wait_ms` set explicitly in the test config (e.g. 5,000) so the prior p90s do not refuse: with the compute thread held in a synchronous handler for 800 ms (a test-only handler module, honoured only under `CCMEM_TEST_MODE=1`), a second client gets `ready` in < 50 ms and is served after the first | acceptor and compute merged back into one thread (`ready` sent from the drain loop) → the second client reads `window` |
| A2 | same file, default config: an **idle** service admits a session_start whose `deadlineMs` is 1,500 (prior p90 1,450); with an in-flight request whose estimate exceeds `max_queue_wait_ms`, the next client gets `refused:busy` in < 50 ms, runs inline, and the handler-run counter is unchanged | (i) restore the second `− 500` / own-p90 term in the deadline clause → the idle session_start reads `busy`; (ii) remove admission → the busy client is committed and waits |
| A3 | same file: 200 randomized clients, arriving **simultaneously** in bursts, with a random drop before or after `go`, a random late `go`, and a random deadline. Handler runs = clients that sent `go` and were still connected and inside their deadline at dequeue; inline runs = clients that did not send `go`; no handler run for a client gone at dequeue | (i) `run` posted on `ready` instead of on `go`; (ii) the dequeue skip removed → runs for gone clients; (iii) `ready`-without-`go` connections not counted in admission → more than 4 pending admitted |
| A4 | the existing refusal tests (protocol, root, code-changed, cwd, stopping, path too long, flag off, late ready, missing go) stay green against the acceptor | drop the `cwd` check from the acceptor → the cwd test runs the handler |
| A5 | `node --test tests/unit/hook-acceptor-imports.test.mjs`: the acceptor's static import graph contains no `node:sqlite`; its request path calls no `*Sync` fs function (the stamp walk runs only in its timer) | import `db.mjs` into the acceptor; call `codeTreeStamp()` on the request path |
| A6 | `node docs/research/2026-12-10-acceptor-probe.mjs …` (§4.6) exits 0 at load1 ≥ 40 (exit 2 below it: not a pass) | run it against `main`'s single-thread service → exit 1 |
| A7 | the same probe prints the service process's RSS before and after; pass when the delta from `main`'s service is ≤ 30 MB | — (a measured cap, reported) |
| A8 | `run-tests.sh tests/unit/hook-service.test.mjs`: `HARNESS_TIMEOUT_MS` still equals `hooks.json`; `PROTOCOL_VERSION` is 2 and a v1 request gets `protocol` | keep v1 → a v1 client is served without `deadlineMs` |
| A9 | `hook-service.test.mjs`: on stop with one in flight and two committed-but-queued, the in-flight one finishes, the queued two read `lost` within 100 ms, and stop resolves before `STOP_DRAIN_MS` | drain the queue on stop |
| P1 | (only if (p) opens) `renderDaemonPlist` emits the chosen `ProcessType`; `tests/unit/` plist test pins it; the §4.6 probe at that class vs clamped shows fewer > 100 ms samples and a lower p99; the `claude -p` spawn is demoted (a test reads the spawn's argv/QoS wrapper) | remove the key from the template; remove the child demotion |
| D1 | `run-tests.sh tests/unit/like-search-lower.test.mjs`, updated: `foo_bar` does not match `fooXbar` and does match `foo_bar`; the same for `%` and `\`; ASCII case is still ignored | (i) drop `ESCAPE`; (ii) escape `_`/`%` but not `\` first (red on a `\_` token) |
| D2 | `node docs/research/2026-12-09-like-lower-bench.mjs --store <copy> --cases <cases.jsonl> --save-baseline f` before (d), `--baseline f` after: prints the count of changed prompts (recorded in §15, not gated) | — |
| F1 | `run-tests.sh tests/unit/lexical-bm25.test.mjs`: the SQL-derived `N`/`df`/`tf`/`dl` equal a JS reference count on random stores (incl. a NUL-bearing row, ASCII case, CJK, literal `_`); the order is BM25 desc with today's tie order; the run prints query p50 vs `likeSearch` | (i) `df` counted under the `LIMIT`; (ii) Unicode `toLowerCase` in the reference vs ASCII in SQL (red on `ÉTÉ`) |
| F2 | `CCMEM_EVAL_DIR=… node scripts/analysis/eval-corpus.mjs decide --arm lexical-bm25 …` prints the verdict and exits 0 (ship) or 3 (keep); unit-tested on a synthetic bundle where one arm must pass and one must fail | flip the sign of clause (2) |
| M | every slice: `git diff --quiet main...HEAD -- scripts/migrations` and `latestMigrationVersion()` equal to `main`'s | add an empty `025_x.sql` |
| T | every slice: `npm test` (scripts/run-tests.sh) green on the branch, logged to a file, with its counts copied into the report | — |

Criteria for the closed slices (E1–E3, C1–C5 of the first draft) move with their designs: if (e) or (c) reopens,
the equivalence criteria are reinstated, and their performance criteria must measure **hook end-to-end wall time**
(the warm-hook bench), not the query alone.

**Live readouts after each deploy** (not gates; run by whoever deploys; read-only):
- (g): `embed-idle.mjs` over 24 h: embedding p50 after > 6 min idle within 1.5× the ≤ 5 min p50 (was 1,409 vs
  ~330 ms).
- (a): `hook-refusal-readout.mjs` over 24 h: `window` share (was 23.7%, 27 of 114), `busy` share, both bucketed by
  `load1`.

## 12. Questions for a person

None open. The judge spend for (f), the only one in the first draft, is covered by the person's permission for
necessary paid runs this round (controller, 2026-12-09), bounded by `--max-calls 120` and reported from the tool's own
numbers.

## 13. Out of scope

- The project-key `git` spawn (~21 ms), connection reuse in the worker, incremental `scanTranscript` (WHS §10/§11,
  reasons unchanged).
- **The inline `load()` round trips.** An inline prompt calls `/api/tags` (`probe`) and, in a fresh process, a
  `"dimension probe"` embed (`ollama.mjs` `load`), because `probedDim` lives in module state. That is an extra request
  before the real one, on every inline prompt. A candidate slice if cheap: cache the dimension per `(base_url, model)`
  in the store. It needs its own exactness argument, since a model swapped under the same name changes the dimension.
- The embedding itself. **Performance ceiling, stated honestly:** after (g) and (a), a served prompt is roughly node
  start (~30) + client (~15) + embedding + vector (~30) + `git` (~21) + writes and the rest (~30–50 ms). The
  embedding is ollama's: 309–383 ms p50 on live 2,000-character prompts with the model loaded, 62 ms on the bench's
  ≤ 600-character ones. So expect a live p50 of about 450–550 ms, down from 626 today, with the long tail (1.4–2.6 s
  after idle) mostly gone through (g). Below that, the levers are a shorter embedding input or another model. Both
  change what is retrieved and need their own evaluation.
- OR mode's `discriminativeTerms` scan (TFS §8).

## 14. Independent review disposition (2026-12-09, review of `89ae8d1`; dispositions by session `20e64d09`)

Verdict: approve with fixes. The controller's decisions: order (g) → (a) → (p) → (d) on SQL alone → (f); build (c)/(e)
only if a measurement shows an end-to-end gain, otherwise close them with numbers and a reopen condition; the (f)
judge run is covered by the person's permission for necessary paid runs. This spec was unpublished, so every fix
was edited in place. Each finding was taken:

1. *(Critical) admission subtracted 500 ms twice; an idle service refused session_start forever.* §4.2 rewritten:
   an idle service admits unconditionally, and the deadline clause bounds the queue wait only. A2(i) is the mutation.
   A1 sets `max_queue_wait_ms` explicitly.
2. *(Important) priority matters for the tail; a plist change does not need install.* §0, §1.5 and §2 corrected
   (`rewritePlistIfAllowed` on `ccmem admin daemon restart`). The unclamped control was added to §4.6, and (p) became
   a candidate slice (§4.7), weighing that `claude -p` children inherit the class. "Load drives it" was weakened to
   "clusters in time" (2 of 61 at load ≈ 120).
3. *(Important) (c)/(e) are already overlapped with the embedding.* Measured: 0 of 57 prompts had
   `retrieval_ahead_ms > retrieval_embed_ms` (`2026-12-09-ahead-vs-embed-readout.mjs`). (c) and (e) are closed with
   reopen conditions (§7, §8.1). A reopened slice's performance criterion must be hook end-to-end.
4. *(Important) queued requests ran after the client left.* The dequeue skip was added (§4.3), with A3(ii).
5. *(Important) admission ignored `ready`-without-`go`.* They count as pending (§4.2), with A3(iii) and simultaneous
   arrivals.
6. *(Important) the async stamp walk hops the libuv pool.* The stamp is now refreshed on a 1 s timer and read from
   cache (§4.1), with A5.
7. *(Important) A6's zero-over-100 bar; Rule 17.* The bar is now relative to the clamped control (§4.6), and the
   replayed `cwd` is rewritten to a temp dir.
8. *(Important) (g) details.* Validation, the dual default, and the limits (last request wins, eviction, remote
   server, `OLLAMA_KEEP_ALIVE`) are in §6; G1 covers an invalid value and G2 the parity.
9. *(Minor) (e) key.* The regex's blind spots are stated; `pinned`/`scope` change without `updated_at` in the test;
   the `json_each` saving is to be measured first (§7, closed).
10. *(Minor) (c) details.* Recorded in §8.1's reopen design.
11. *(Minor) (f) details.* IDF formula, max = min, per-row `lower()` cost, the `length()`/NUL pin, and the dependency on
    (d) are in §9.
12. *(Minor) the "same tree" sentence.* Corrected in §4.1: the version check protects the wire, the stamp does not.
13. *(Minor) acceptor death and stop drain.* §4.1 and §4.3: only the in-flight request drains; queued ones read
    `lost`. A9 added.
14. *(Minor) data hygiene.* Both copies are named in §1.1, and the split command is committed (third argument of the
    refusal readout).
15. *(Minor) the as-built placeholder.* Removed. As-built numbers go into a new section appended when implementing
    (§15 onward).
16. *(Minor) inline `load()` round trips.* Added to §13 as a candidate.

## Appendix A — measurement scripts

In the session scratchpad `/private/tmp/claude-501/s/957305457100/scratchpad/`. The three readouts are also committed
under `docs/research/`. Every run's output was redirected to a file and read back whole. All ran with
`/usr/local/bin/node` v24.13.0.

- `overlap.mjs` → `docs/research/2026-12-09-hook-refusal-readout.mjs`. For rows with `hook_path` since a timestamp,
  per window refusal: the served intervals `[ts − service_ms, ts]` overlapping its window `[ts − ms_business − 100,
  ts − ms_business]`, any hook in flight, and the nearest served gap. An optional split time adds the before/after
  counts.
- `concur.mjs` → `docs/research/2026-12-09-hook-concurrency-readout.mjs`: the intervals `[ts − ms_total, ts]` of all
  hooks over N days; the in-flight-at-start histogram, peak and offered load.
- `ahead.mjs` → `docs/research/2026-12-09-ahead-vs-embed-readout.mjs`: `prompt_submit` lines since a timestamp;
  the count with `retrieval_ahead_ms > retrieval_embed_ms` or no embedding.
- `gap.mjs`: refusal rate by idle time since the previous served request.
- `task-corr.mjs`: daemon `tasks` rows (read with `sqlite3 -json "file:…?mode=ro"`) running at each window start vs
  at each served start.
- `probe/echo-server.mjs` (control), `probe/probe.mjs` (A), `probe/probe2.mjs` (B), `probe/fresh-client.mjs` +
  `fresh-run.sh` (C): §1.3. Live socket request `{"v":0}` only.
- `stamp-cost.mjs`: `codeTreeStamp()` imported from the main checkout, 60 × 1 s.
- `embed-idle.mjs`, and the one-liner behind `slow-prompts.txt`: §1.4.
- `content-writes.mjs`: per memories column, the `UPDATE memories … SET` clauses (the regex of
  `vector-writes-bump-updated-at.test.mjs`) that write it without `updated_at`. Result (total / without
  `updated_at`): content 0/0, pinned 1/0, scope 2/0, project_key 3/0, tags 0/0, last_touched_at 3/1, status 7/0,
  decay_status 19/1, expires_at 3/3.

## 15. As built (session `20e64d09`, 2026-12-09)

**(g)** branch `perf/644-r8-keepalive`, commit `0672d54` "perf(embedding): ask ollama to keep the model loaded for 30
minutes", off `main` `c22be5c`. `resolveOllamaKeepAlive` lives in `config.mjs`, and `embedBatch` sends
`keep_alive`. G1 is `tests/unit/ollama-keep-alive.test.mjs` (5 tests). Seen red before the code (missing export).
Mutations, each red in a `git clone --local` copy: (i) field dropped → 3 of 5 fail; (ii) unvalidated pass-through →
1 fail; G2, the key removed from `DEFAULT_CONFIG` → the parity/sync tests fail (1). Restore proof: worktree `git diff`
5,403 bytes and `--cached` 0 before and after. `npm test`: 1583/1583, exit 0, under nvm node v22.23.4.

**(d)** branch `fix/644-r8-like-escape`, off `main` `c22be5c`. `likeSearch` escapes `\` `%` `_` in one pass and
adds `ESCAPE '\'`. The bench oracle follows. D1 (`like-search-lower.test.mjs`) was seen red before the code
(`foo_bar` matched `fooXbar`). Mutations: (i) `ESCAPE` dropped → 2 fail; (ii) `\` not escaped → 2 fail. Restore
proof: 7,301 / 0 bytes before and after. D2 on a `.backup` copy (261,861,376 bytes, 09:48), with the 110 cases:
- `--save-baseline` from `main`, then `--baseline` on the branch: **110 of 110 lists unchanged**, at the caller's
  limit and at ∞.
- 16 of 110 prompts carry a token with `_` (18 occurrences in 860 tokens; none with `%` or `\`), and on this store
  the wildcard matched nothing extra.
- Oracle mode: 110/110, likeSearch p50 46.3 / p90 108.2 ms at load 132 → 150.

**(a) part 1 (§4.5)** branch `perf/644-r8-acceptor`. `callHookService` takes an optional `timing` object and fills
`waitMs` at the verdict. `hook.mjs` writes `service_wait_ms` and `load1` on every hook that tried the service. A0 is
in `tests/integration/hook-service.test.mjs`. Seen red before the code (2 fail); mutation "no `service_wait_ms`" →
2 fail. Restore proof: 7,214 / 0 bytes before and after.

**Not built in this session:** (a) part 2 (acceptor + admission, A1–A9), its load gate A6, (p) and (f). They stop
here at the session's token budget (Orca Rule 6), not on a finding.

Gate results added after the section above was committed:
- **(d)** commit `310853d`. `npm test` 1579/1579, exit 0 (load 125 → 122).
- **(a) part 1** commit `62c1e81`. The first `npm test` gave 1577/1578, exit 1: in `hook-service.test.mjs` a hook that
  should have been served went inline. That is a window refusal under load, the production defect itself. Reruns of
  that file (a rerun, not a gate):

  | tree | runs | failed | 1-min load of the failed runs |
  |---|---:|---:|---|
  | this branch | 14 | 3 (npm test, rerun 1, rerun 7) | 115–144 |
  | the (d) tree, `hook.mjs` unchanged | 10 | 0 | — (4 of the runs were at load ≥ 160) |

  The second `npm test` gave 1578/1578, exit 0 (load 59.6 → 64.2). Nothing the change adds runs before the verdict.
  The two-tree difference is not attributed: the baseline's later runs fell at loads of 43–87, so tree and load are
  confounded. The new `service_wait_ms` field is the measurement that will settle it.

## 16. As built, continued (session `20e64d09`, 2026-12-09, after §15)

Appended; §15 is unchanged. Every run below was redirected to a file under the session scratchpad
`/private/tmp/claude-501/s/957305457100/scratchpad/r8/` and read back whole. `npm test` ran with PATH starting
`$HOME/.nvm/versions/node/v22.23.4/bin` (the runner itself picks `/usr/local/bin/node` v24.13.0).

### 16.1 The `hook-service.test.mjs` flake: not the change; a test race, fixed

Interleaved A/B (`ab.sh`): A = `62c1e81` (a part 1), B = `c22be5c` (its parent), 30 pairs, order alternating per
pair, `uptime` before and after every run, 1-min load 29.6–143.0 across the runs:

| tree | runs | failed |
|---|---:|---:|
| A, `62c1e81` | 30 | 0 |
| B, `c22be5c` | 30 | 2 (pair 15 at load 125.8, pair 30 at 62.5) |

Fisher exact, two-sided: p = 0.49 on these runs; pooled with §15's 3/14 vs 0/10, A 3/44 vs B 2/40, p = 1.0. No
difference. Both B failures were `connect ECONNREFUSED …/hook.sock` in the test client right after `startService`
returned. Mechanism: `startService` waited for the socket **file**, which appears at `bind`, before `listen`; a connect
in between is refused, and a hook then runs inline (`absent:ECONNREFUSED`) — the "should have been served, went
inline" failure of §15. Fixed in the test only (`660eae8`): the test host marks itself ready after a connect succeeds.
Production: a hook in that gap at a daemon start runs inline, which is correct and once per start.

### 16.2 (a) part 2: acceptor + admission (`7d5b949`, `660eae8`)

Shape as §4.1: `hook-acceptor.mjs` (thread entry: listen, unlink, 1 s stamp timer), `hook-acceptor-core.mjs` (the
request path: refusals, admission, per-connection `go`, queue, dequeue skip, stop), `hook-worker.mjs` (compute
only), `code-stamp.mjs`, host starts both joined by a `MessageChannel`. Protocol 2 (`deadlineMs`); the done line adds
`queueMs` → `service_queue_ms`. `hook_service.max_queue_wait_ms` default 250 in both defaults. The code was written
before the tests in this slice (not test-first); every criterion below was seen red by its mutation instead.

| criterion | test | mutation (in a `git clone --local` copy) | seen red |
|---|---|---|---|
| A1 | integration `A1:` | `ready` only once the compute thread is idle | window: `no ready within the pre-accept window` |
| A2 | integration `A2:` | (i) first-draft admission (no idle shortcut, `ahead + p90(own) ≤ deadline − 500`) | idle session_start `busy` |
| | | (ii) admission removed | busy client not refused |
| A3 | integration `A3:` | (i) `run` posted on `ready` | `no go, no run` |
| | | (ii) dequeue skip removed | `w4-0 (dropAfterGo) ran 508 ms after its client left` |
| | | (iii) `ready`-without-`go` not counted | `four pending at most` |
| A4 | unit `refuses root, code-changed, an unlistable cwd and stopping` | cwd check dropped | `cwd:ENOENT` missing |
| A5 | unit `hook-acceptor-imports` | (i) `import '../lib/db.mjs'` in the acceptor | node:sqlite reached |
| | | (ii) `codeTreeStamp()` on the request path | request-path offender |
| A8 | unit `the wire is version 2…` | `PROTOCOL_VERSION = 1`, no `deadlineMs` check | red (2 tests) |
| A9 | integration `A9:` | queue drained on stop | `a queued request did not run` |
| M | `mcheck.sh` | empty `025_x.sql` | red |

Restore proof: worktree `git diff` / `git diff --cached` 0 / 0 bytes before and after. `npm test` on `660eae8`:
1586/1586, exit 0 (load 33.9 → 41.0). The existing tests that cover the A4 list are code-changed, late ready, missing
`go`; protocol/root/cwd/stopping had no test before and got the unit test above. Path-too-long and flag-off are
client-side and unchanged.

### 16.3 A6/A7: the load gate (`docs/research/2026-12-10-acceptor-probe.mjs`)

Store: `sqlite3 -readonly ~/.claude/ccmem/global.db ".backup …"` at 10:23 (261,996,544 bytes); config copied read-only
with the embedding provider replaced by the test-mode stub; HOME and every replayed cwd temporary. 300 s per arm,
one 100 ms sampling tick to all four targets. Load includes this session's own concurrent work (eval replay, tests);
no load was synthesised. Each arm waited (exit 2) until load1 ≥ 40.

| arm (`--code`, service class) | load start → end | service p50 / p99 / max, > 100 ms | null thread p99, > 100 | clamped control p99, > 100 | unclamped control p99, > 100 | exit |
|---|---|---|---|---|---|---|
| acceptor (`7d5b949`+), `taskpolicy -c utility` | 47.6 → 73.2 | 1.0 / 131.8 / 371.5, **40** | 107.9, 36 | 124.5, **41** | 10.2, **0** | **0** |
| main's single worker (`c22be5c`), utility | 73.2 → 81.2 | 69.6 / 2,570.9 / 4,194.3, **1,367** | 288.9, 130 | 291.6, 127 | 10.4, 0 | **1** (A6 mutation red) |
| acceptor, unclamped (shell priority) | 81.2 → 38.2 | 0.6 / 8.2 / 19.5, **0** | 8.1, 0 | 67.0, 12 | 7.8, 0 | **0** |

n = 2,940 / 2,936 / 2,955 samples. A7, the service process's RSS: after warm-up 114,496 KB (acceptor) vs
102,560 KB (main), **+11.9 MB** (cap 30 MB: pass); at the end 138,352 vs 143,520 KB.

Readout (§4.6): the acceptor meets the bounds against the clamped control and is indistinguishable from it (40 vs 41
samples over 100 ms; the null thread 36) — so inside the clamp the acceptor adds nothing, and the single worker's
1,367 are gone. Against the unclamped control it fails by exactly the clamp's margin (41 vs 0). That opens (p).

Commit `09c7cd0`; then `main` (`d3e7770`, with (g) and (d)) was merged into the branch (`38e98b7`, no conflicts).

### 16.4 (p): ProcessType Interactive, children demoted (branch `perf/644-r8-processtype`, `0c0a373`, off `d3e7770`)

Opened by §16.3. Gate (§4.7) against the clamped run: > 100 ms samples 40 → 0, p99 131.8 → 8.2 ms; in the unclamped
run's own controls the clamp still cost 12 vs 0. The candidate class was measured as "the shell's priority" (PRI 31,
`ps` of the service process); launchd's Interactive is the class with no resource limits, but its exact PRI under
launchd was not measured here (it needs the real launchd job). `renderDaemonPlist` emits
`<key>ProcessType</key><string>Interactive</string>`; `claude-p.mjs` spawns every LLM child under
`/usr/sbin/taskpolicy -c utility` on macOS (PRI 20, the class the whole daemon had before), except a command that
cannot be resolved to an executable, which is spawned as is so its ENOENT/EACCES still marks the backend unavailable
(#445). The daemon's own main-thread work (task loop, backfill requests) runs at the new class; its CPU share is small
(tasks 4.9% of wall time, §1.1) and the embeddings themselves run in ollama, whose class does not change.

P1: `daemon-hardening.test.mjs` "runs the daemon as an Interactive process" — mutation (i) key removed → red;
`claude-p-demoted.test.mjs` measures the child's `ps -o pri=` (20 demoted vs 31 plain) — mutation (ii) demotion
removed → red (2 tests). `npm test`: first run 1585/1587, exit 1 (load 65.7 → 93.3): `llm-failover` A10 and
`v015-timeout-cost-visibility` "a killed call records the output" — both drive a stub child against a 700–1,000 ms
budget, and the stub now starts at PRI 20 instead of the test runner's 31. Rerun of those two files: 43/43 (load 48.7).
This is the demotion working as designed on a loaded machine; the tests' budgets assume an unclamped stub. Second full run:
1587/1587 (§16.6).

**To deploy (p), a person runs `ccmem admin daemon restart`** after the merge: `restartDaemon` →
`rewritePlistIfAllowed` regenerates the plist. The #581 self-restart does not (it keeps the old plist), so until that
restart the daemon stays at PRI 20. Check: `ps -o pid,pri,nice -p <daemon pid>`. Rollback: revert, then the same
restart.

### 16.5 (f): BM25 CJK ranking — verdict **keep "recency"** (branch `feat/644-r8-lexical-bm25`, `994fa75`, off `310853d`)

`bm25Search` (C-order) and the C-full weighting are behind `retrieval.lexical_ranking` (default `"recency"`) and
`retrieval.lexical_ranking_fts_weight` (default `false`): nothing changes unless switched. F1 (20 random stores with a
NUL row, ASCII case, accented upper case, CJK, literal `_`/`%`; limits 3/18/1000): SQL counts equal the JS reference;
mutations (i) `df` over the LIMIT'd rows → red (`seed 1 id 100: 8.81 vs 3.23`), (ii) Unicode fold in the reference →
red (2 tests). Query time on the bundle's snapshot, 110 prompts, limit 18 (load 69.8 → 71.4): `likeSearch` p50 29.6 /
p90 115.8 / max 325.8 ms, `bm25Search` p50 79.5 / p90 277.7 / max 740.5 ms (it runs under the embedding, §7). F2
(`eval-corpus-decide-lexical.test.mjs`, 6 tests): mutation "flip clause (2)" → red.

Evaluation on a copy of the bundle (`CCMEM_EVAL_DIR=<scratchpad>/evaldir`; the original bundle untouched), frozen
vectors, k = 6, floor on:

| arm | differing cases | rows to judge | judge calls (printed before) | tool-reported cost |
|---|---:|---:|---:|---:|
| C-order | 12 | 30 | 22 | $0.139446 |
| C-full | 58 | 287 | 110 | $1.100315 |

Total 132 calls, **$1.239761** (`total_cost_usd` summed by `judgeAll`; 0 missing), model `claude-sonnet-5-5`, 0 failed
batches, 0 writes into the judge's data root. `decide --arm lexical-bm25` (exit 3):

| arm | Δ relevant (real) | 95% CI | Δ irrelevant (real) | Δ irrelevant (synthetic) | self-agreement | unjudged | verdict |
|---|---:|---|---:|---:|---:|---:|---|
| C-order | −0.04 | [−0.10, 0.01] | −0.01 | 0 | 0.8764 | 0 | keep (clause 1) |
| C-full | −0.27 | [−0.48, −0.08] | +0.11 | 0 | 0.8764 | 0 | keep (clauses 1, 2) |

Neither arm is "not worse": nothing flips. Recency ordering of the LIKE fallback holds against BM25 over the same
tokens on these 100 real prompts. The new labels live only in the scratchpad copy's `labels.jsonl`.

### 16.6 Gates

| branch | head | `npm test` | log |
|---|---|---|---|
| `perf/644-r8-acceptor` | `660eae8` | 1586/1586, exit 0 | `npmtest-a2.log` |
| | `38e98b7` (main merged) | 1592/1592, exit 0 (load 35.8 → 37.3) | `npmtest-a-merged.log` |
| `perf/644-r8-processtype` | `0c0a373` | 1585/1587 (above), rerun 1587/1587, exit 0 (load 37.9 → 41.1) | `npmtest-p.log`, `npmtest-p2.log` |
| `feat/644-r8-lexical-bm25` | `994fa75` | 1588/1588, exit 0 | `npmtest-f.log` |

M on each: no file under `scripts/migrations/` differs from main, `latestMigrationVersion()` 24 = main's.

## 17. Round nine, R9-11: the prompt hook's serial tail (Orca #644 master spec §9.14; Orca session of 2026-12-09, branch `perf/644-r9-prompt-tail`)

Base: ccmem `main` at `753fab5`. Code commits `fc16816` (stable section) and `c098bf0` (vector reads ahead). **The hook
protocol, the failure semantics (frozen mode, error surfacing points, `lost`/`timeout`) and what is injected do not
change.** One concurrency statement changes, of the kind §11 A2 of the warm-hook spec already accepted (§17.3).

### 17.1 Where the time went (measured first)

Input from the controller: 188 live service-path prompts since the acceptor deploy, `ms_business − max(retrieval_embed_ms,
retrieval_ahead_ms)` p50 182 / p90 339 ms, of which `retrieval_db_ms` p50 32 and `retrieval_cosine_ms` p50 33, and
~109 ms p50 under no timer.

Profile: every stage of a prompt-submit request marked (`docs/research/2026-12-09-prompt-tail-profile.mjs instrument
<clone> --before`, a `git clone --local` of `753fab5`), the 110-prompt bench on a `sqlite3 .backup` copy of the live
store (taken read-only, `file:…?mode=ro`, 2026-12-09 21:00 +08:00), real ollama, `R9_PROF_OUT` collecting one line per
request; `aggregate … service`. Service path, 86 prompts that made an embedding request, load 37 → 61 (10 cores).
A row grouping several marks gives the sum of their p50s and of their p90s (not the p90 of the sum):

| stage | p50 ms | p90 ms | where |
|---|---:|---:|---|
| blacklist check, `openDb`, mode, config | 2.0 | 5.3 | before the embedding starts |
| project key (`git` spawn) | 38.9 | 82.3 | before the embedding starts |
| session upsert, signature, circuit, provider `load` | 10.4 | 26.8 | before the embedding starts |
| lexical candidates (ahead) | 43.1 | 77.3 | overlaps the embedding |
| stable rows (ahead) | 30.7 | 56.2 | overlaps the embedding |
| embedding bookkeeping (circuit, query cache) | 2.5 | 7.7 | after |
| **vector query** (resident index) | **62.5** | 139.4 | after |
| stale-vector count | 4.1 | 15.6 | after |
| candidate rows, scoring, sort | 1.9 | 4.9 | after |
| feedback inference (`inferPrevTurnOutcome` + `inferPositiveFeedback`) | 0.3 | 0.4 | after |
| **stable section build** (`writeContextFile` before its file read) | **39.5** | 137.2 | after |
| file write, context history, `recent_injections`, `memory_feedback` | 0.3 | 14.5 | after |

The same breakdown in process: the index query on the store copy (60 queries, a writer committing between them, scope
of the largest project, pool 11,348): refresh 8.5, listing 12.5, loading listed vectors 1.2, scoring 23.7 ms (p50,
load ≈ 57). The stable section build: 31.3 / 16.7 / 14.4 ms p50 (projects with 11,347 / 6,250 / 5,061 cached rows,
3.7 / 2.2 / 1.7 MB of content, of which 10–12 rows fit).

**Attribution of the live numbers.** The ~109 ms under no timer is the project-key `git` spawn (~39), the stable
section build (~40, p90 137) and ~10–15 ms of small steps (provider `load`, signature, circuit, blacklist, opens).
`retrieval_db_ms` (32) is the index's refresh (with its `BEGIN`, `now` and `COMMIT`) + the stale count; `retrieval_cosine_ms`
(33) is listing + loading listed vectors + scoring, as that timer was defined (it started before the listing) — the
listing is in the cosine figure only (corrected after review, §17.6 item 2; the first text counted it in both).

### 17.2 Deferring the bookkeeping writes until after the reply: not done

The work that only records state for later — `inferPrevTurnOutcome`, `inferPositiveFeedback`, `getNextPromptIdx` +
`writeRecentInjection`, the `memory_feedback` INSERT, the context-history rows — sums to **≈ 0.6 ms** (the
stages' p50s; their p90s sum to 10.8 ms; profile of §17.1). What deferring would cost:

- Ordering among served requests would hold: the compute thread is single (K = 1) and these writes are synchronous,
  so work run right after posting `done` finishes before the thread reads its next `run`.
- Ordering against an **inline** hook of the same session would not: a refused (`code-changed`, `cwd:*`, `busy`,
  `window`) or service-absent hook runs in its own process at once and could read `memory_feedback` /
  `recent_injections` before the previous prompt's rows land. Today the reply is sent only after they are committed.
- A daemon crash or stop between the reply and the writes would lose rows that today are committed before the reply.

So: a change to failure semantics and to cross-path ordering, for under 1 ms at the median. Not done. **Reopen** if the
live p50 of these writes exceeds 20 ms (measure with the profile script's `inferPos` + `writeRecentInjection` +
`feedbackInsert` + `cf.history` stages).

### 17.3 What changed

1. **Stable section, each line measured once** (`fc16816`, `scripts/lib/context-file.mjs`). `buildStableSection`
   rebuilt each candidate's line and measured it several times (share check, fit check — with two more passes for
   the trailing whitespace —, and the solo-size check), a full pass over every cached row's content per check.
   Now each row's line bytes and trailing-whitespace bytes are computed once per build, split at the ASCII prefix and
   at the trimmed end; no surrogate pair can straddle either split (the prefix is ASCII, whitespace is BMP), so the sums
   are the render's bytes exactly. In process: 31.3 → 15.5, 16.7 → 6.6, 14.4 → 5.3 ms (same three projects, p50 of 30).
   The rows, text and stderr messages are pinned to the old re-rendering implementation (§17.4).
2. **Vector reads that do not need the query vector run while the embedding is in flight** (`c098bf0`,
   `scripts/lib/vector-index.mjs`, `scripts/lib/retrieval.mjs`). The index's query is split: `prepare` (refresh, the
   cheap-superset listing with each row's expiry verdict under one `now`, loading any listed vector not held — one
   snapshot of the index's own connection) and the scoring. `retrieveMemories` calls `prepare`, and the stale-vector
   `COUNT`, inside the §11 A2 window after the lexical and stable reads, holds each as `{value}`/`{error}` and replays
   it where the read used to be: a failure surfaces after the embedding's bookkeeping, as before; on the `B-fail` path
   (embedding failed) a listing error is never surfaced, as the vector read never ran there. `query` scores a prepared
   listing only if its signature, scope clause and scope values equal the query's **and the held vectors have not
   changed since it was made** (the index's epoch, moved by every reset/hold/forget); otherwise it lists again. The
   compute thread runs one request at a time, but a handler whose budget expired (`runWithBudget` answers at the
   deadline) keeps running after the acceptor has handed the thread the next request, so another request's prepare or
   refresh can come between an orphan's prepare and its query (§17.6 item 1). The listing is made ahead only when the
   index already holds vectors for the signature (`holds`); otherwise the query builds it as before, and an embedding
   that fails fast pays nothing (§17.6 item 4). The candidates' rows are loaded with the candidate reads' scope clause,
   so a row re-keyed to another project during the wait is not injected (§17.6 item 3). The
   inline scan (`SCAN_VECTORS`) has no `prepare`: inline, its vector read stays where it was and only the stale count
   moves.
   **Concurrency, stated exactly** (same terms as WHS §11 A2): nothing between the new place and the old one writes
   `memories` (only `config_kv` and `query_embedding_cache`), so with no concurrent writer the answer is identical.
   A commit by another connection (the daemon's main thread, e.g. a re-embed) inside the embedding's latency is now
   invisible to the vector listing, as it already was to the lexical and stable reads; before, the vector query saw it.
   No reader ever saw one instant before either; this widens a gap of the same kind.
   **Metrics** (added after review, §17.6 item 2): the line carries `retrieval_list_ms` (the index listing's time) and
   `service_vector_ahead` (`true` when the query scored a listing made during the embedding; `false` when it listed
   itself; `null` on the inline scan).
   **Metric meaning:** with the listing made ahead, `retrieval_cosine_ms` is the scoring alone and `retrieval_db_ms`
   ≈ 0 (the replays); the moved reads are inside `retrieval_ahead_ms`. Without an embedding request (query-cache hit)
   or inline, the fields mean what they meant.

Not done, with the reason:
- **Project-key `git` spawn** (~39 ms, before the embedding starts): WHS §10's reason stands (an exact cache must track
  every config file git reads); overlapping it with the embedding reorders the session upsert and the query-cache
  write (WHS §11 A2).
- **The dot product** (scoring 11,348 × 1,024 ≈ 24 ms under load): bit-identity fixes the summation order, so the loop is
  one dependent chain of adds. Measured in isolation (`node`, 11,348 × 1,024, each result checked `===` against the
  current loop): current 11.4, query copied to `Float64Array` 11.4, unrolled ×4 with one accumulator 11.5, both 11.5 ms.
  Nothing to gain without changing the order (= the cosines).
- **The listing's `expires_at` read** (after the blob, overflow pages): only a cached `expires_at` avoids it, which WHS
  §11 A3 rejected (it changes without `updated_at`). It now overlaps the embedding instead.
- **Selecting the stable rows** (~31–42 ms): already overlapped since WHS §11 A2.

### 17.4 Criteria (each seen red by a named mutation in a `git clone --local` copy; restore proven by `git diff` and `git diff --cached` = 0 bytes)

| criterion (file) | mutation | red |
|---|---|---|
| old-oracle fill, 400 random rounds (`stable-section-bytes.test.mjs`, existing) | all-whitespace trailing without the prefix's space (`+ 1` dropped) | yes |
| edge-content oracle: empty, lone surrogates, U+3000/U+00A0/U+FEFF/U+2028 (same file, new) | pinned prefix 10 bytes instead of 11; trailing always 0 | yes, both tests |
| every equivalence scenario also through `prepare` → `query(prepared)`, bit-identical to the scan (`vector-index-equivalence.test.mjs`, extended) | — (route added to an existing criterion) | — |
| a listing for another scope or signature is not scored (same file, new) | guard reduced to `prepared !== null` | yes |
| the listing is made after the request reached the fake provider and before it answered — two file markers, no clocks — and the query scores that very listing (`retrieval-embed-overlap.test.mjs`, new) | `prepare` not called ahead; `prepare` called at the old place | yes, yes |
| a listing error surfaces after the vector is cached (same file, new) | error thrown in the ahead window; error swallowed | yes, yes |
| a stale-count error surfaces after the vector is cached (same file, new) | error swallowed | yes |
| embedding failed ⇒ a listing error is never surfaced (same file, new) | listing replayed on the `B-fail` path | yes |

Bench equality (the real-data criterion): **110 of 110 prompts, stdout and context file byte-identical across all four
paths** (branch inline/service, `main` inline/service) in both runs of §17.5; 110/110 served by each service.

### 17.5 Bench, before and after (same rotation, same load)

`node docs/research/2026-12-09-warm-hook-bench.mjs --store <.backup copy> --config ~/.claude/ccmem/config.json --cases
~/.claude/ccmem-eval/and-vs-or-2026-12-02/cases.jsonl --out <dir> --baseline <clone of main 753fab5>`, branch at
`c098bf0`; serial part via `node docs/research/2026-12-09-prompt-tail-readout.mjs <dir>` (85 prompts with an
embedding request). Load 46 → 46 (1 min), the machine shared with other sessions' test runs.

| path | wall p50 | p90 | `ms_business` p50 | p90 | serial (`ms_business − max(embed, ahead)`) p50 | p90 |
|---|---:|---:|---:|---:|---:|---:|
| service, branch | 430 | 723 | 342 | 605 | **125** | **226** |
| service, `main` | 453 | 807 | 352 | 704 | 201 | 319 |
| inline, branch | 866 | 1,574 | 762 | 1,449 | 556 | 899 |
| inline, `main` | 891 | 1,496 | 793 | 1,366 | 578 | 1,007 |

Instrumented, both versions in one rotation (`instrument --after` on a clone of `c098bf0`, `--before` on `753fab5`,
load 31 → 35), service path, 86 prompts each, p50 / p90 ms: after-the-embedding work 163.6 / 298.3 → 86.9 / 173.5;
vector query 68.9 / 114.7 → 16.6 / 52.9 (scoring only; the listing is 34.6 / 73.1 inside the ahead window); stale count
4.6 → 0 (4.9 ahead); stable section build 38.5 / 88.2 → 16.5 / 58.6; `ms_business − max(embed, ahead)` 275.8 / 410.0 →
193.1 / 299.9.

Reading: the serial part drops ≈ 75 ms at p50 and ≈ 95 ms at p90. On the bench the wall-clock gain is smaller (p50
−23 ms) because its prompts are ≤ 600 characters: the embedding returns in ~150–220 ms and the ahead window, now
longer by the listing, is close to it. Live prompts are 2,000 characters at p50 with the embedding at p50 372 ms against
`retrieval_ahead_ms` p50 53 (§1.4), so the moved reads fit inside the embedding there; the live readout after a deploy
(`retrieval_ahead_ms`, `ms_business`, the serial part) is what confirms it.

Gate: `npm test` on `c098bf0` (load 48.7 → 32.8): `ℹ tests 1601`, `ℹ pass 1599`, `ℹ fail 2`, exit 1 — the two
load-sensitive daemon tests §1.最新 of the handoff names (`llm-failover` A10, `v015-timeout-cost-visibility` "a killed
call records the output"). Their two files re-run on the same head (re-run, not a gate): 43/43, exit 0.

### 17.6 Independent review disposition (same day; fixes `519e6b7`, `202cf5d`, `5de6b8d`)

§17.1 and §17.3 above were corrected in place where this section says so (the branch was unmerged; the first text is
in `4ec67e2`).

1. **MEDIUM, taken — a budget-expired handler shares the index between prepare and query.** `runWithBudget` answers
   at the deadline while the handler keeps running; the compute thread posts `done` and the acceptor hands it the next
   request, whose prepare can rebuild (another signature) or refresh (after a write) the index before the orphan's
   query. Reviewer's repro (`prepare(A)`, `prepare(B)`, `query(A, prepared)`): all-zero scores, top ids in id order.
   Fix: an epoch in `createVectorIndex`, moved by `reset`/`hold`/`forget`; `prepare` returns it; `query` scores a
   listing only at the same epoch, else lists again. The repro now gives the scan's ids and scores. Criterion
   (`vector-index-equivalence.test.mjs`): a rebuild for another signature, and a re-embed seen by another request's
   refresh, each between prepare and query — both must equal `SCAN_VECTORS`; red with the epoch check removed.
2. **LOW, taken — metrics.** The line carries `retrieval_list_ms` and the ahead flag. The flag is named
   **`service_vector_ahead`**, not `retrieval_vector_ahead` as asked: it differs by path by construction, and the
   existing criterion "metrics lines equal apart from timings and the path" (`hook-service.test.mjs`) strips path
   fields by the `service_` prefix — under the asked name it went red (gate on `202cf5d`: 1605/1606). Renaming kept
   that criterion untouched. `ccmem admin diagnose --injections`: db/cosine percentiles now cover only prompts without
   the flag; the flagged ones are a separate line (count, listing p50/p95, db, scoring). Criterion
   (`diagnose-retrieval-timing-ahead.test.mjs`, 3 old + 7 flagged lines): red when db mixes both populations.
   `2026-12-09-ahead-vs-embed-readout.mjs` notes that `retrieval_ahead_ms` now holds the listing and the stale count.
   §17.1's double counting of the listing corrected.
3. **Taken — scoped row load.** `loadRowsByIds` takes the candidate reads' scope clause (same text, `(scope =
   'global' OR project_key = ?)`, omitted with `disable_scope_isolation`), in the main path and in the #583 shadow.
   Closes the re-key window for the lexical candidates (open since WHS §11 A2) and the vector listing. Criterion
   (`retrieval-embed-overlap.test.mjs`): a project row matched lexically, re-keyed to another project inside
   `whileEmbedding`, is not returned (and is returned when not moved); red with the scope dropped at the call.
4. **LOW, taken — no full rebuild ahead.** `prepare` runs ahead only when `holds(sig)` (vectors held for that
   signature); otherwise the query builds as before and a fast-failing embedding pays nothing. Criterion: an index
   never warmed gets no listing ahead and the query lists itself; red without the check.
5. **NIT, taken.** Same scope values under another clause is a variant of the guard test (red when the `scopeSql`
   comparison is dropped). The stale count is pinned to the window by the two file markers (red when it is not made
   ahead). Both marker tests now hold the thread until the request is seen at the provider (2 s cap), as the first
   overlap test does: once, under an unrelated mutation, the stale count ran before the request had left.

Mutations (clone at `519e6b7`/`202cf5d`; restore 0/0 bytes each): epoch check removed → red; `scopeSql` comparison
removed → red; `holds` check removed → red; stale count not ahead → red; row load unscoped → red; diagnose mixed
populations → red (after the 3/7 data change; 5/5 had stayed green); listing never ahead → red (3 tests); listing at
the old place → red.

Bench equality on `202cf5d` (code equal to the final head but for the flag's name): **110 of 110 prompts, stdout and
context file byte-identical across all four paths**; 110/110 served by each service. Load 28 → 34. Service p50 / p90:
wall 361 / 657 vs `main` 375 / 654; `ms_business` 277 / 567 vs 315 / 569; serial part 97 / 189 vs 153 / 261.

Gate on `5de6b8d` (load 34.8 → 31.2): `npm test` `ℹ tests 1606`, `ℹ pass 1606`, `ℹ fail 0`, exit 0.
