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
   measurements point to the worker thread itself answering slowly under machine load: at load ≈ 120 an idle worker
   answered a no-work request in p99 63 ms / max 322 ms, and a control process at the **same** scheduling priority
   answered in p99 27 ms / max 100 ms (§1.3). The exact mechanism inside the daemon is **not** pinned down (§1.5).
2. **The fix is still the one round seven named, for a different reason:** a thread that holds no large heap, runs no
   synchronous SQLite and does nothing but accept, check and answer `ready`. It also closes the 2.4% concurrency gap
   with an admission-controlled queue in place of a blind 100 ms timeout. Slice (a) carries its own load gate against
   a control (§4.6), so the claim "the acceptor answers in time" is measured, not argued.
3. **One compute worker is enough (K = 1).** Offered load is 0.0067 Erlang. A second worker would help about 2.4% of
   hooks by a few hundred ms and cost a second isolate plus, unless shared, a second 77 MB vector copy. Sharing the
   vectors through a `SharedArrayBuffer` is designed (§5.2) and deferred behind a measured trigger.
4. **The largest lever found this round is not in the brief: ollama unloads the embedding model after 5 minutes.**
   Since the deploy, 22 of 81 prompts came more than 6 minutes after the previous one and paid embedding p50
   **1,409 ms** against 309–383 ms for the rest. ccmem never sends `keep_alive`. Slice (g) sends it (default `30m`).
5. Then, in this order: a stable-section cache (e), a resident lexical index that reproduces `likeSearch` row for row
   (c), the `_`/`%` fix as its own commit (d), and last, a ranked CJK lexical channel that ships only if a
   predeclared offline evaluation says it is not worse (f). **No slice needs a schema migration** (§10).

## 1. Step 1 — measured before designing

All reads of the person's data are read-only. `metrics.jsonl` and `metrics.jsonl.1` were copied with `/bin/cp -f`
to the session scratchpad first. The analysis scripts are written out in Appendix A. The two that the criteria re-run
are committed under `docs/research/` with this spec. Observed at `c22be5c`, between 09:13 and 09:28 +08:00 on
2026-12-09. The daemon generation under study started at 02:56:58 +08:00 (`daemon-start-history.json`
`1796756218732`; `ps` elapsed 06:19:15 at 09:16).

### 1.1 Where the refusals are, and where they are not

`node docs/research/2026-12-09-hook-refusal-readout.mjs <copy of metrics.jsonl> 1796756218732` (exit 0), window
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

**Against time:** before 21:48Z, 26 of 60 hooks were refused. From 21:48Z to 01:21Z, **2 of 61** were (00:27:53Z and
01:17:22Z, both stop). Round seven ran its benches before and during the first window at load averages of 80–190
(WHS §11). At 01:17Z the load was ≈ 120 (`uptime` 09:16–09:17 local: 121.70 → 130.24). The metrics line records no
load, which is why §4.5 adds it.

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
(none), or the code stamp (≤ 8 ms). They cluster in high-load periods. Under load, the idle live worker answers with
a p99 2.4× and a max 3.2× that of a same-priority control, and it does exceed 100 ms.

Not established: why the worker is slower than the control. Candidates are the worker isolate's GC after a request
(its heap holds the handlers' allocations; the control's heap is tiny), process-wide effects of the daemon's other
threads, and paging of a large idle process. Probe B's 7-in-2,159 rate is far below the 26-in-60 of the first window,
so the first window had something more (higher load; real requests, not `{v:0}`). §4.6's gate is built to tell these
apart before (a) ships: it puts the acceptor and a null thread in the same process as the compute worker and compares
both against an outside control under the same load.

## 2. Decisions

| slice | what | ships | human step |
|---|---|---|---|
| (a) | acceptor thread + admission-controlled queue; K = 1 compute worker | after its gates | none (code change; the daemon restarts onto it, #581) |
| (b) | K and vector sharing | **decision only**: K = 1; `SharedArrayBuffer` design kept, with the trigger that reopens it | none |
| (g) | ollama `keep_alive` on every embed request, config `embedding.ollama_keep_alive`, default `"30m"` | after (a) or on its own | none |
| (e) | stable-section cache in the service, exact key | any time | none |
| (c) | resident lexical index in the service, `likeSearch` row for row | after its equivalence gates | none |
| (d) | `_` `%` `\` literal (`ESCAPE`), inline and index together | after (c), own commit | none |
| (f) | ranked CJK lexical candidates (BM25 over the existing tokens) | **last**, only if §9's predeclared evaluation passes; config switch | the judge spend (§12 Q1) |

Rejected for this round:
- **Raise the window.** Ruled out by the person. It would also move the cost onto the case where the service is dead.
- **K > 1 now.** See §5.
- **Give the daemon `ProcessType: Interactive` in the plist.** Probe B's control sat at the daemon's priority and still
  answered 2.4× faster at p99, so priority does not explain the gap. A plist change also only takes effect through
  `ccmem install`, which a person runs. Recorded as the next knob if §4.6 shows the gap is process-wide.
- **A trigram path.** TFS §3 measured it; unchanged.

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
  reads the request line and runs the refusal checks: `protocol`, `root`, `stopping`, `code-changed` (the stamp
  walk, made asynchronous with `fs.promises`, re-read at most once a second), and `cwd` (`fs.promises.readdir`, so a
  hung mount cannot stall the acceptor). Then admission (§4.2), then `ready`, then it waits for `go` (`GO_WAIT_MS`, the
  same deferred verdict). On `go` it enqueues; when the compute thread is free it posts `run`, and on `done` it writes
  the line and closes.
- `waitForGo` becomes per connection, not per queue head. So a slow client's `go` no longer delays the next client's
  `ready`. That is the serial-queue defect WHS §12 named. The data says it matters for about 2.4% of hooks, but it is
  real.
- The protocol version goes to `2`: the request gains `deadlineMs` (the client's remaining harness budget, which
  `hook.mjs` computes today and keeps to itself). A version mismatch is refused (`protocol`), and the code stamp
  already makes client and service the same tree. Nothing else in the wire changes.

### 4.2 Admission

The acceptor keeps, per mode, a ring of the last 32 served handler times (`msBusiness`). Until it holds 8, the
per-mode prior is the p90 measured in §1.1's window: prompt 1,700, stop 410, session_start 1,450 ms. For an arriving
request:

```
ahead      = (in-flight: max(0, p90(mode_inflight) − elapsed_inflight)) + Σ p90(mode) over the queued requests
admit iff  ahead ≤ maxQueueWaitMs                                (hook_service.max_queue_wait_ms, default 250)
       and ahead + p90(own mode) ≤ deadlineMs − 500
       and queued < 4
otherwise  { refused: "busy" }  at once → the client runs inline immediately (no 100 ms wait)
```

Why 250 ms: it is the measured gain of service over inline at p50 (bench WHS §10: 531 − 335 = 196; WHS §11 A4: stop
506 − 323 = 183, session_start 455 − 252 = 203; live since the deploy: prompt 767 − 626 = 141). Waiting longer than
the gain is slower than running inline. The deadline clause is the safety: a client is never committed to a queue
that cannot finish inside its harness timeout, because after `go` the only outcomes left are `ok`, `lost` or
`timeout`. Waits are estimated with the p90, so admission errs toward inline. `busy` is a new refusal reason, issued
before `ready`, so it carries the same "nothing ran" guarantee as the others.

### 4.3 Exactly once, restated for two threads

The handler runs only after the acceptor has read `go` on that connection, and the compute thread runs only `run`
messages. The acceptor posts `run` only for a connection that is in state `committed`. A connection whose `go` never
comes is closed (as today). A connection that closes after `go` stays queued and runs; its client already reads
`lost`, so a run nobody reads is still a run nobody else does. If the compute thread dies, the acceptor closes every
committed connection (the clients read `lost`), refuses the rest with `stopping`, and the host disables the service
for the process lifetime (WHS §9 item 10). On stop: refuse new connections and queued-but-uncommitted ones
(`stopping`), let committed ones finish within `STOP_DRAIN_MS`, then terminate both threads.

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

New `docs/research/2026-12-10-acceptor-probe.mjs`. It starts the service on a `sqlite3 .backup` copy in a temporary
data root, with the real config read-only and a fake embedding provider, plus a **null thread** in the same process
(a worker that only answers pings) and an **outside control** at the same `taskpolicy -c utility` clamp. A request
generator keeps the compute thread busy about 50% of the time with real prompts (the 110-case corpus). Every 100 ms
for 5 minutes it measures time-to-`ready` (acceptor), to-pong (null thread) and to-refusal (control), and prints
`uptime` at start and end.

Pass (exit 0): acceptor p99 ≤ max(20 ms, 2 × control p99), and 0 samples > 100 ms while the compute thread is busy.
The run is valid only at load1 ≥ 40 at start (exit 2 otherwise: wait for real load, never synthesise it with
CPU burners on a shared machine). Readout: if the null thread fails the same bound, the slowness is process-wide and
§2's `ProcessType` knob is the next step, for a person (plist). If only the old compute thread fails it, the acceptor
is the fix.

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

## 6. Slice (g): keep the embedding model loaded

- `scripts/lib/embedding/ollama.mjs`: `/api/embed` bodies carry `keep_alive: config.embedding.ollama_keep_alive`
  (default `"30m"` in `config.default.json`; `"5m"` restores ollama's own default; ollama also accepts a number of
  seconds or `-1`). Applied in the hook, the service and the daemon's backfill alike: one request shape.
- Why 30 min: of the prompts that today fall past the 5-minute unload, 241 of 263 over 7 days (92%) follow gaps of
  ≤ 30 min. The cost is the model staying resident (ollama reports 301 MB) for up to 30 min after the last prompt. It
  is reversible in config, so the agent decides it (Orca Rule 1, step 2), not a person.
- Not a retrieval change: same model, same vectors. The query-embedding cache and signatures are unaffected.

## 7. Slice (e): stable-section cache

What the section depends on (`selectStableRows` + `buildStableSection`): the projectKey and
`eval.disable_scope_isolation`; the `member_ids` text of the `injection_cache` rows for `global` and
`project:<key>`; for each named id, whether it passes `INJECTABLE_WHERE` (status, decay, expiry against `now`, the
retrieval-only tag); and the row's `scope`, `pinned` and `content`. The output is `{text, ids}` plus up to two kinds
of stderr line ("stable row m… skipped", "stable section trimmed to …").

`PRAGMA data_version` alone cannot key it: every prompt's own handler commits (recent_injections, feedback, query
cache), and a long-lived connection sees each of those as another connection's commit. So the key is the exact
inputs, read cheaply:

```
key = projectKey, disableScopeIsolation,
      member_ids text of each cache row (string equality; 105,443 bytes in all on the live store, 37 rows),
      the ordered list of (id, updated_at, scope, pinned) of the member rows that pass INJECTABLE_WHERE now
      -- one SQL over json_each(ids) reading no `content`
hit  → replay the cached {text, ids} and stderr lines
miss → today's code path; store its output under the key
```

`content` is the only input taken through `updated_at`. A static scan of `scripts/` (`content-writes.mjs`, the
regex of `tests/unit/vector-writes-bump-updated-at.test.mjs` widened to other columns) finds **0** `UPDATE memories
… SET content` statements. Content is written only at insert, and the FTS trigger `AFTER UPDATE OF content` exists
for completeness. The criterion makes that a rule: any future `SET content` without `updated_at` fails the build.
Expiry needs no clock in the key, because eligibility is re-read by SQL every time. Service only: the inline process
is new each time, so it keeps today's code.

## 8. Slices (c) and (d): resident lexical index, then literal wildcards

### 8.1 (c) What it must reproduce

TFS §2.2, exactly: tokens = `extractShortTokens(prompt, maxTerms)`; each row matches if `content LIKE '%tok%'` for any
token, with SQLite's built-in LIKE (ASCII-only case folding; non-ASCII compared exactly; `_` = one character, `%` =
any run; no `ESCAPE`); filter scope / status / decay / expiry; order `pinned DESC, last_touched_at DESC, id ASC`;
`LIMIT`. Two more behaviours are to be pinned by test, not assumed: how SQLite's LIKE treats a NUL inside `content`,
and what "one character" means for `_` (a code point, not a UTF-16 unit). The index reproduces whatever the test
observes.

### 8.2 Structure (compute thread, next to the vector index)

- Per row with non-null content: the content folded with SQLite's own rule (A–Z → a–z only), kept as a JS string.
  Plus a postings map from **code-point bigram** → sorted `Int32Array` of ids.
- **Match a token:** with no `_`/`%`, it is a fixed string. With ≥ 2 code points, candidates = the intersection of its
  bigrams' postings, then verified with `includes` on the folded content (for exactly 2 code points the posting *is*
  the answer, and the verification is kept anyway). A 1-code-point token (an astral character, which `tokenize`
  admits because it is 2 UTF-16 units) scans the folded strings. If any token holds `_` or `%`, the whole call goes
  to today's SQL (until (d)).
- **Filter, order, limit:** status, decay, expiry, scope, `pinned` and `last_touched_at` change without `updated_at`
  (the static scan: `expires_at` 3 writers and `decay_status` 1 without it; `last_touched_at` 1 without it in
  `repair-trust-expiry.mjs`). So they are never cached: the matched id set goes to one SQL statement,
  `… WHERE id IN (SELECT value FROM json_each(?)) AND <today's filter> ORDER BY pinned DESC, last_touched_at DESC,
  id ASC LIMIT ?`, on the index's own read connection, in the query's snapshot.
- **Freshness:** like the vector index. On `data_version` movement, a TEMP-table diff on `(id, updated_at)` re-reads
  new or changed rows, and gone rows are swept. Correct because content changes only with `updated_at` (§7's rule).
- **Memory:** 6,762,894 bytes of content (TFS §2.4) as JS strings plus postings; estimated 30–60 MB, capped by
  criterion C5.
- On any internal error the call answers from today's SQL. An index fault costs time, never a different answer.

### 8.3 (d) Literal `_`, `%`, `\` — its own commit, after (c)

`likeSearch` escapes `\`, `%` and `_` in each token and adds `ESCAPE '\'`. The index matches them as plain
characters and stops routing such tokens to SQL. This changes behaviour on both paths at once, so inline and service
stay equal. The commit message and §13 of this spec record, on the 110 real prompts, how many tokens contain `_`, `%`
or `\`, and on how many prompts the `likeSearch` id list (at the caller's limit and at ∞) changes. The number is
recorded, not gated: the fix is ruled.

## 9. Slice (f): a ranked CJK lexical channel — last, and only on evidence

### 9.1 The defect

On all 110 real prompts the AND-mode FTS returns fewer than 3 rows and `likeSearch` supplies the lexical candidates
(TFS §1). `likeSearch` picks, from p50 213 / p90 2,707 matching rows, the ~18 most recently touched rows that contain
**any** token. That is recency, not relevance. 71% of the tokens are 2-character CJK words.

### 9.2 Arms (predeclared; the evaluation picks, not a person)

Both arms keep the same tokens (`extractShortTokens`, so no new tokenizer) and the same population and filter, and they
replace only how the fallback picks its rows:
- **C-order:** the fallback's rows are the top `limit` by BM25 (k1 = 1.2, b = 0.75) over the tokens, with
  `tf` = non-overlapping occurrences of the token in the ASCII-folded content, `df` = rows of the eligible in-scope
  population containing it, `N` = that population, and document length in code points. Ties go to today's order
  (`pinned DESC, last_touched_at DESC, id ASC`). Fusion is unchanged: LIKE rows still get `ftsScore` 0.
- **C-full:** C-order, plus the min-max-normalised BM25 as the `fts` component for those rows (weight 0.4, as for
  FTS rows today).

Rejected before measuring: character bigrams over raw prompt text. They add a bigram for every boundary between two
words, and the segmenter already yields 2-character words for 71% of tokens.

**The inline path computes the same numbers without a migration:** one SQL pass over the eligible in-scope rows gives
`N`, `df` per token (`SUM(content LIKE ?)`) and, for matching rows, `tf` via
`(length(lower(content)) − length(replace(lower(content), tok, ''))) / length(tok)` (ASCII-only `lower()`, the same
fold as LIKE) and `length(content)`. Then the score is computed in JS by the **same function** the resident index
uses, from the same integers, so the scores are bit-identical on both paths. The service computes them from its
resident postings and folded strings. `replace` counts non-overlapping occurrences, and the index counts the same way.

### 9.3 Evaluation (fixed before any run)

- Bundle: `~/.claude/ccmem-eval/and-vs-or-2026-12-02/` (110 cases: 100 real, all CJK; 10 synthetic no-relevant),
  frozen vectors, `scripts/analysis/eval-corpus.mjs replay`, k = 6, the relevance floor on. Each arm against A
  (today) on the same snapshot copy.
- Labels: the existing ones (`labels.jsonl`, rubric `22b7ba74…`, two seeds, self-agreement 0.887). Rows that enter
  either arm's top 6 without a label are judged with the same rubric, seeds and blind batches
  (`2026-12-02-eval-corpus-pooled-model-labels-design.md` §4). `pool --count` prints the call count before any call,
  and cost is reported from each result's `total_cost_usd` (§12 Q1).
- **Ship an arm iff, on the 100 real cases**: (1) mean paired Δ relevant-in-top-6 ≥ 0; (2) mean paired Δ
  irrelevant-in-top-6 ≤ 0; (3) on the 10 synthetic cases, injected judged-irrelevant rows do not rise; (4)
  self-agreement ≥ 0.7; (5) 0 unjudged rows among the differing pairs. If both arms pass, take the larger mean Δ
  relevant; on a tie, C-order (smaller change). If none passes, nothing ships and the numbers are recorded. The
  95% paired-bootstrap CI (10,000 resamples, seed 20261202) is reported, not gated: "not worse" is the bar the
  brief set.
- The verdict is printed by code (the same `decide.mjs` pattern) with every number it used.

### 9.4 Rollout

Config `retrieval.lexical_ranking: "recency" | "bm25"` (and `retrieval.lexical_ranking_fts_weight: true` for
C-full). It is `"recency"` until the evaluation passes; then the default flips in its own commit, carrying the
verdict's numbers. `"recency"` is the rollback. No schema change.

## 10. Rollout, rollback, migrations

| slice | rollout | rollback | schema |
|---|---|---|---|
| (a) | code; the daemon restarts onto it (#581); hooks run inline meanwhile | `hook_service.enabled: false` (client at once; daemon stops the threads on restart) or revert | none |
| (g) | config default `"30m"` | `embedding.ollama_keep_alive: "5m"` | none |
| (e) | code, service only | revert (the inline path is untouched) | none |
| (c) | code, service only; internal errors answer from SQL | revert | none (TEMP table only, as the vector index) |
| (d) | code, both paths | revert | none |
| (f) | config flip after the verdict | `retrieval.lexical_ranking: "recency"` | none |

**No migration is needed in any slice.** Nothing adds a file under `scripts/migrations/`. Each slice carries TFS §6
criterion 5 (`git diff --quiet main...HEAD -- scripts/migrations` and `latestMigrationVersion()` equal to `main`'s).
Per this round's brief, the retrieval-visible commits ((d) and the (f) flip) merge only while a person is awake to see
them go live. Nothing in any of them freezes the hooks.

## 11. Criteria

Every command runs on temporary stores (`TMPDIR=/tmp sh scripts/run-tests.sh <file>`: isolated data root, `HOME`,
claude stub), or on `.backup` copies. Never on `~/.claude/ccmem/**`. Exit 0 = pass. Each mutation is applied in a
`git clone --local` copy and must be **seen red** before the criterion counts (Orca Rule 9). The "proof of restore"
is the byte counts of `git diff` and `git diff --cached`.

| # | criterion (command) | mutation that must be seen red |
|---|---|---|
| A1 | `run-tests.sh tests/integration/hook-service.test.mjs`: with the compute thread held in a synchronous handler for 800 ms (a test-only handler module, honoured only under `CCMEM_TEST_MODE=1`), a second client gets `ready` in < 50 ms and is served after the first | acceptor and compute merged back into one thread (`ready` sent from the drain loop) → the second client reads `window` |
| A2 | same file: with the queue's estimate above `max_queue_wait_ms`, the client gets `refused:busy` in < 50 ms, runs inline, and the handler-run counter is unchanged | admission removed → the client is committed and waits |
| A3 | same file: 200 randomized clients (random drop before or after `go`, random late `go`, random deadline): handler runs = clients that sent `go`; inline runs = clients that did not; the two sum to 200 | `run` posted on `ready` instead of on `go` → handler runs > committed |
| A4 | the existing refusal tests (protocol, root, code-changed, cwd, stopping, path too long, flag off, late ready, missing go) stay green against the acceptor | drop the `cwd` check from the acceptor → the cwd test runs the handler |
| A5 | `node --test tests/unit/hook-acceptor-imports.test.mjs`: the acceptor's static import graph contains no `node:sqlite` and no `*Sync` fs call on the request path | import `db.mjs` into the acceptor |
| A6 | `node docs/research/2026-12-10-acceptor-probe.mjs …` (§4.6) exits 0 at load1 ≥ 40 | run it against `main`'s single-thread service → exit 1 |
| A7 | the same probe prints daemon RSS before and after; pass when the delta is ≤ 30 MB | — (a measured cap, not logic; reported) |
| A8 | `run-tests.sh tests/unit/hook-service.test.mjs`: `HARNESS_TIMEOUT_MS` still equals `hooks.json`; `PROTOCOL_VERSION` is 2, and a v1 request gets `protocol` | keep v1 → a v1 client is served without `deadlineMs` |
| G1 | `run-tests.sh tests/unit/ollama-keep-alive.test.mjs`: a fake ollama records `keep_alive` on `/api/embed` = config value, and the default is `"30m"` | drop the field |
| E1 | `run-tests.sh tests/unit/stable-section-cache.test.mjs`: 500 random rounds of inserts, status/decay flips (without `updated_at`), rows expiring between rounds, cache rebuilds, `pinned`/`scope` changes and inserted content. Each round compares the cached `{text, ids, stderr}` with the uncached one, equal | (i) key without the eligibility re-read; (ii) stderr not replayed on a hit; (iii) `member_ids` compared by length only |
| E2 | `run-tests.sh tests/unit/vector-writes-bump-updated-at.test.mjs`, extended: any `SET content` without `updated_at` fails | add `UPDATE memories SET content = ? WHERE id = ?` to a script |
| E3 | `node docs/research/2026-12-09-warm-hook-bench.mjs … --baseline <main clone>` on a copy: 110/110 stdout and context files byte-identical across inline, service and `main` | — (equality gate; red if (e) changes any byte) |
| C1 | `run-tests.sh tests/unit/lexical-index-equivalence.test.mjs`: the TFS §6.1 token table plus NUL-in-content, astral characters and a 1-code-point token; and 2,000 random rounds (adversarial alphabet, tokens drawn from substrings of contents, eligibility, `pinned` and `last_touched_at` flips without `updated_at`, inserts, deletes). Index vs `likeSearch` at limits 1, 3, 18, ∞: identical id lists | (i) Unicode `toLowerCase` instead of the ASCII fold (red on `ÉTÉ`, Kelvin); (ii) `last_touched_at` cached in the index; (iii) `_` tokens served by the index; (iv) new rows not refreshed; (v) the NUL behaviour ignored |
| C2 | `node docs/research/2026-12-09-like-lower-bench.mjs --index --store <copy> --cases <cases.jsonl>`: 110/110 identical at the caller's limit and ∞ (exit 1 on any difference); also prints SQL vs index p50 | — (equality on real data) |
| C3 | the same run: index p50 ≤ 0.5 × SQL p50 in the same rotation | — (performance gate; red if slower) |
| C4 | `run-tests.sh tests/integration/hook-service.test.mjs`: a CJK prompt through the service with the index equals inline, byte for byte | serve from the index without the SQL filter |
| C5 | the index exposes `bytes()`; C2's run prints it; ≤ 64 MB on the live copy | — (measured cap) |
| D1 | `run-tests.sh tests/unit/like-search-lower.test.mjs`, updated: `foo_bar` does not match `fooXbar` and does match `foo_bar`; the same for `%` and `\`; index = SQL | (i) drop `ESCAPE`; (ii) the index still treats `_` as a wildcard |
| D2 | C2's script with `--save-baseline` before (d) and `--report-diff` after: prints the count of changed prompts (recorded, not gated) | — |
| F1 | `run-tests.sh tests/unit/lexical-bm25-paths.test.mjs`: inline SQL BM25 and resident BM25 give bit-identical scores and the same order on random stores | inline `df` counted under `LIMIT` |
| F2 | `CCMEM_EVAL_DIR=… node scripts/analysis/eval-corpus.mjs decide --arm lexical-bm25 …` prints the verdict and exits 0 (ship) or 3 (keep); unit-tested on a synthetic bundle where one arm must pass and one must fail | flip the sign of clause (2) |
| M | every slice: `git diff --quiet main...HEAD -- scripts/migrations` and `latestMigrationVersion()` equal to `main`'s | add an empty `025_x.sql` |
| T | every slice: `npm test` (changed parts, Orca Rule 18) green, with its selected-file count copied into the report | — |

**Live readouts after each deploy** (not gates; run by whoever deploys; read-only):
- (a): `hook-refusal-readout.mjs` over 24 h: `window` share (was 23.7%, 27 of 114), `busy` share, both bucketed by `load1`.
- (g): `embed-idle.mjs` over 24 h: embedding p50 after > 6 min idle within 1.5× the ≤ 5 min p50 (was 1,409 vs ~330 ms).

## 12. Questions for a person

1. **(f) judge spend.** The evaluation judges the rows that enter either arm's top 6 without a label, with `claude -p`
   as in the 12-02 design. The call count is printed by `pool --count` before any call; cost is not estimated. The
   12-02 approval covered building that bundle. Does it cover judging a new arm on the same bundle? If not, the person
   runs the judge command, or says "go".

Everything else is decided above, with its evidence: K = 1, 250 ms, 30 min, the arms and the gate.

## 13. As built (to be filled by the implementing session)

(d)'s counts on the real corpus; (a)'s probe result and RSS delta; (c)'s memory and p50; (f)'s verdict.

## 14. Out of scope

- The project-key `git` spawn (~21 ms), connection reuse in the worker, incremental `scanTranscript` (WHS §10/§11,
  reasons unchanged).
- The embedding itself. **Performance ceiling, stated honestly:** after every slice here, a served prompt is roughly
  node start (~30) + client (~15) + embedding + vector (~30) + `git` (~21) + writes and the rest (~30–50 ms). The
  embedding is ollama's: 309–383 ms p50 on live 2,000-character prompts with the model loaded, 62 ms on the bench's
  ≤ 600-character ones. So expect a live p50 of about 450–550 ms, down from 626 today, with the long tail (1.4–2.6 s
  after idle) mostly gone through (g). Below that, the levers are a shorter embedding input or another model. Both
  change what is retrieved and need their own evaluation.
- OR mode's `discriminativeTerms` scan (TFS §8).
- `ProcessType` in the plist (only if §4.6 says process-wide; a person's `ccmem install`).

## Appendix A — measurement scripts

In the session scratchpad `/private/tmp/claude-501/s/957305457100/scratchpad/` (the two readouts also committed under
`docs/research/`). Every run's output was redirected to a file and read back whole. All ran with
`/usr/local/bin/node` v24.13.0.

- `overlap.mjs` → committed as `docs/research/2026-12-09-hook-refusal-readout.mjs`: rows with `hook_path` since a
  timestamp; per window refusal, served intervals `[ts − service_ms, ts]` overlapping its window
  `[ts − ms_business − 100, ts − ms_business]`, any hook in flight, and the nearest served gap.
- `gap.mjs`: refusal rate by idle time since the previous served request.
- `task-corr.mjs`: daemon `tasks` rows (read with `sqlite3 -json "file:…?mode=ro"`) running at each window start vs
  each served start.
- `concur.mjs` → committed as `docs/research/2026-12-09-hook-concurrency-readout.mjs`: intervals
  `[ts − ms_total, ts]` of all hooks over N days; in-flight-at-start histogram, peak, offered load.
- `probe/echo-server.mjs` (control), `probe/probe.mjs` (A), `probe/probe2.mjs` (B), `probe/fresh-client.mjs` +
  `fresh-run.sh` (C): §1.3. Live socket request `{"v":0}` only.
- `stamp-cost.mjs`: `codeTreeStamp()` imported from the main checkout, 60 × 1 s.
- `embed-idle.mjs`, the `slow-prompts.txt` one-liner: §1.4.
- `content-writes.mjs`: per memories column, the `UPDATE memories … SET` clauses (the regex of
  `vector-writes-bump-updated-at.test.mjs`) that write it without `updated_at`. Result: content 0/0, pinned 1/0,
  scope 2/0, project_key 3/0, tags 0/0, last_touched_at 3/1, status 7/0, decay_status 19/1, expires_at 3/3 (total /
  without `updated_at`).
