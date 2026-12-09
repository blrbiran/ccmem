# Warm hook service: the hooks' work runs in a process that is already warm

Orca issue #644 (four-repository refactor, performance first) · 2026-12-09 · Orca session `39dac7db` ·
base: ccmem `main` at `docs(handoff): Orca entry -- ccmem untouched; an admin-daemon test leaked its wrapper for five days`.

## 1. Why — measured

Every prompt in every agent session waits for `hook.mjs prompt-submit`. From the person's own metrics
(`~/.claude/ccmem/metrics.jsonl`, last 7 days at 2026-12-09 00:27, read with a script that groups `ms_total` by hook):

| hook | n / 7 days | p50 | p90 | p99 | max |
|---|---:|---:|---:|---:|---:|
| prompt_submit (path A) | 3,471 | 807 ms | 1,709 | 3,172 | 4,796 |
| session_start | 1,008 | 231 | 554 | 2,453 | 4,081 |
| stop | 1,237 | 224 | 615 | 1,130 | 2,122 |

`ms_total` starts at `hook.mjs`'s first line, so node's own start (~30 ms, `node -e 0`) is on top. That is roughly
**49 minutes a week** of a person waiting on prompt_submit alone — the largest user-felt cost in the four repositories
(Orca's read paths are already 1 ms-class, §9.10 of the Orca master spec).

Where one prompt's time goes (isolated: `sqlite3 .backup` copy of the real store, the real config read-only, real
ollama embedding; `node --cpu-prof`, one 541 ms run, 4 runs 518–608 ms wall):

| cost | ms | nature |
|---|---:|---|
| retrieval (`retrieveMemories`) | 189 | of which: vector read (11,240 rows × 4 KiB ≈ 46 MB `SELECT` + `blobToVec` copy) and 11,240 cosines; LIKE scan 37; `Intl.Segmenter` init 21; tokenize 24 |
| context file (`writeContextFile`) | 104 | stable section re-selected and re-rendered every prompt (`buildStableSection` 78) |
| waiting on the embedding call | ~100 | ollama, local (idle in the profile) |
| module loading / compile | ~30 | every process |
| `git` spawn for the project key | 24 | every process |
| ollama `probe` | 28 | every process |

Almost all of it is work a long-lived process does once: decode the vectors, build the segmenter, load modules, probe
the provider. The hook's process lives ~0.5 s and throws it all away.

## 2. Decision

The daemon (already resident, launchd `KeepAlive`, owns the store's lock and restarts itself on code change) gains a
**warm hook service**: one `worker_thread` that listens on a Unix socket in the data root and runs the **same
handlers** the hook runs today. `hook.mjs` becomes: try the service; if the service refuses or is absent, run the
handler in-process exactly as today. Inside the service, retrieval reads vectors from a **resident index** that gives
the same scores, in the same order, as the scan.

Rejected alternatives:
- *Optimise the in-process path only.* It cannot keep vectors, modules or the segmenter between prompts; the
  measured floor stays ~400 ms.
- *A change-log table maintained by triggers* (exact, cheap index refresh). It is a schema migration, and a pending
  migration freezes every hook read-only until a person runs `admin migrate` — a human step and a window in which
  nothing is saved. The design below is exact without it (§4).
- *Service on the daemon's main thread.* The main loop runs synchronous `node:sqlite` tasks that can hold the thread
  for seconds; requests would queue behind them.
- *Writes moved to a queue* (the durable-intake design, 2026-12-04). Not this slice. The service does the same writes,
  synchronously, on its own connection, before it answers — the hook's write semantics are unchanged (§3.4). The intake
  design's spool remains the future path for writes and does not conflict: it changes *how* a write is admitted, this
  changes *which process* runs the handler.

## 3. The service

### 3.1 Transport and lifecycle

- Socket: `<dataRoot>/hook.sock`, created by the daemon after it holds the lock (so at most one live owner); a stale
  file is unlinked first; mode `0600`; the data root is already `0700`. Removed on SIGTERM.
- Protocol: one request per connection; newline-delimited JSON, one line each way.
  Request `{v:1, mode, argv, hookData, envHash, root}`; response `{v:1, ok:true, result}` or `{v:1, ok:false, refused}`.
- The worker is spawned by `daemon/main.mjs` after `acquireDaemonLock`, with its own DB connection. It dies with the
  daemon (code-change restart, stop, crash). Between daemon generations the socket is absent and the hook runs
  in-process.
- Off switch: config `hook_service.enabled` (§6).

### 3.2 Refuse before any work — the only rule that makes the fallback safe

The client falls back to in-process **only** on a refusal or a connection failure. Both happen before any handler
runs, so a prompt is never handled twice. The service refuses when:

1. `v` or `root` differs (another data root's client, another protocol);
2. **code skew**: the code on disk differs from the code the worker loaded (`daemonCodeStamp`, re-read at most once a
   second). The daemon restarts itself on such a change after `CODE_SETTLE_MS`; until then the client runs the new code
   in-process. So the service never answers with older behaviour than the hook would have;
3. **environment skew**: `envHash` — the client's SHA-256 over the values of every environment variable the hook path
   reads (`CCMEM_DATA_ROOT`, `CCMEM_CONFIG_PATH`, `CCMEM_DISABLE_FTS`, `CCMEM_TEST_MODE`, `CCMEM_INTERNAL`,
   `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `JINA_API_KEY`) — differs from the worker's. Values never leave the client;
   only the hash does. A criterion pins this list to the `process.env` reads reachable from `hook.mjs` (§7);
4. **cwd not readable by the daemon** (`readdirSync(hookData.cwd)` fails): macOS privacy controls can deny a launchd
   agent a folder the terminal can read; the context file must land where it lands today;
5. **busy**: two requests already queued (the worker is single-threaded; a refused client runs in-process in parallel,
   which is what happens today).

Once a request is accepted, the client waits for the answer up to the hook's own budget (`HOOK_BUDGET_MS` /
`PROMPT_SUBMIT_BUDGET_MS`) minus its elapsed time. On that deadline it returns the empty context — the same outcome as
today's budget timeout — and records `service_timeout` in the metrics line. It does **not** fall back (the handler may
already have written).

### 3.3 What the client keeps

`hook.mjs` keeps reading stdin, parsing `--agent`, and writing stdout and the metrics line (`withHookSafety`).
The handler's result object crosses the socket instead of a function return; `_metricFields` gains
`hook_path: "service" | "inline"` and, when inline, `service_refused: <reason>` (or `absent`). The inline path is
today's code, unchanged.

### 3.4 What the worker runs

For each mode, exactly what `hook.mjs` runs today after reading stdin: the blacklist check, then `handleSessionStart`
/ `handlePromptSubmit` / `handleStop` with the same arguments (`hookData` plus the agent fields). Each request opens
the store with the same `openDb` call the handler makes today (so frozen/pending-migration behaviour is identical) and
closes it. Writes (session_context, recent_injections, memory_feedback, the context file, the query-embedding cache,
the circuit) happen in the same order, synchronously, before the response. The only difference a reader of the store
can see is the connection that wrote them.

Warm state the worker keeps (each a pure function of inputs it re-checks, so never stale):
- modules, the segmenter, the embedding provider after its first `load`;
- the resident vector index (§4), the only one that needs an argument.

## 4. Resident vector index — same answer as the scan

Today (`retrieveMemories`, path A): every eligible row's vector is read and cosined; the top `2 × limit` ids by cosine
(stable sort over the `SELECT`'s order, i.e. `id` ascending among ties) join the FTS/LIKE candidates; scoring and the
relevance floor follow. The service replaces only "read every eligible vector and cosine it, take the top 2×limit".

**Index contents.** For every row with `embedding IS NOT NULL AND embedding_sig = <current sig>` — eligibility *not*
applied — keep `id`, the `Float32Array` vector, its `squaredNorm`, and `updated_at`. That is a superset of the scan's
population. (Today: 18,815 such rows, ~77 MB.)

**Keeping it current, exactly.** Per request, when `PRAGMA data_version` moved since the last request:
1. new rows: `SELECT … WHERE id > maxIndexedId` (primary-key range);
2. changed vectors: `SELECT id, updated_at FROM memories WHERE updated_at > watermark` (7 ms full scan, no blob read;
   measured on the copy), re-reading only those rows' vectors;
3. a full rebuild when the embedding signature changes or the row count drops by more than the deletions seen.
A vector can only change through a statement that also bumps `updated_at` — today exactly one production writer,
`vec-backfill` (`SET embedding = ?, embedding_sig = ?, updated_at = ?`). A criterion enforces it (§7): any `SET
embedding` without `updated_at` in `scripts/` (outside `analysis/`, which writes copies) fails.

**Eligibility is checked exactly, at query time.** Status, decay, expiry and scope change through many statements that
do *not* bump `updated_at` (`expiry.mjs`, `daily-maintenance.mjs`, `alias.mjs` …). So the index never trusts its copy
of them. Query:
1. cosine (`cosineWithNorms`, bit-identical to `cosineSimilarity`) against every indexed vector;
2. walk ids in (score desc, id asc) order; for each, check the scan's own `WHERE` clause on that id (primary-key
   lookup, the same SQL text); keep eligible ones until `2 × limit` are kept;
3. hand back an object with the `cosineScores` map's only used method, `get(id)`: the scan computes a score for
   *every* eligible row, but every reader (`retrieveMemories` scoring, `shadowOrSelection`; `grep -n cosineScores
   scripts/lib/retrieval.mjs` → only `.get`, `.set` at construction, `.entries()` for the top list) asks for candidate
   ids only. `get(id)` returns the cosine when `id` passes the same predicate (memoised per request) and `undefined`
   otherwise — exactly the scan map's answer, since an ineligible id was never `set`.

Equivalence argument: the scan's top-2×limit = the first 2×limit eligible rows in (score desc, rowid order). The walk
visits rows in that order over a superset and filters with the same predicate, so it keeps the same ids; scores are
bit-identical because vectors and arithmetic are. `candidatePool` (a metric) needs the eligible count: one `COUNT(*)`
with the scan's predicate over `idx_memories_embedding_sig` (no blob read). The `staleVecs` count query is unchanged.

## 5. Expected effect (to be measured, not claimed)

Removed per prompt: module load, segmenter init, provider probe, the 46 MB read and copy. Left: the embedding call,
11k–19k dot products (20 ms measured), FTS/LIKE, the stable section, the writes. Expect p50 on the copy from ~450 ms to
~150–200 ms; the measurement in §7 decides. The stable section and the project-key spawn are the next candidates and
are **not** in this slice.

## 6. Rollout

1. **Slice 1 (default off):** the service, the index, the client; `hook_service.enabled` default `false`. Criteria §7.
2. **Equivalence gate on real data:** on a `.backup` copy of the real store with the real config read-only, replay a
   set of prompts through both paths (same DB state per pair: a fresh copy each), compare the handler result (minus
   timing fields), the context file bytes, and the rows written. Must be equal for every prompt.
3. **Slice 2 (separate commit): default on.** A person can turn it off with `hook_service.enabled: false` in config;
   the daemon then does not start the worker, and every hook runs inline.

Rollback: set the flag off, or check out the previous build (the daemon restarts onto it; the hook falls back when the
socket is absent). No schema change, nothing to migrate back.

## 7. Criteria (each must be seen red by deleting the thing it protects)

- service and inline give equal results, files and rows for the same prompt on the same store (fake embedding provider);
- every refusal reason → inline runs, and the service ran **no** handler (rows count unchanged);
- deadline after acceptance → empty context, `service_timeout`, no inline run;
- resident index: equal top-2×limit ids and scores to the scan across inserts, re-embeds, status/expiry/scope flips
  without `updated_at`, deletions and a signature change;
- every `SET embedding` statement in `scripts/` (outside `analysis/`) also sets `updated_at`;
- the env list in `envHash` equals the `process.env` reads reachable from `hook.mjs`;
- the daemon unlinks the socket on stop and does not start the worker when the flag is off;
- a bench (`docs/research/2026-12-09-warm-hook-bench.mjs`) on a copy of the real store: inline vs service p50/p90.

## 8. Out of scope

Durable intake (spool), the stable-section cache, the project-key cache, Orca's CLI start-up, any schema change.

## 9. Independent review disposition (same day, before any code was committed)

An independent reviewer read this spec against the code (11 findings, 3 Critical). All are taken; where a finding
replaces a section above, **this section governs** and the text above is kept as the first draft.

1. *(Critical) refused vs started is ambiguous on a dropped connection.* Replaced §3.2's one-line protocol with a
   **handshake**: client sends the request; the worker answers `ready` (or a refusal) when it picks the request up;
   the client answers `go` only inside its pre-accept window (100 ms from connect); the handler runs only after `go`.
   The client runs inline only before it has sent `go` (absent socket, refusal, window expired, connection lost). After
   `go` it never runs inline: a lost connection or deadline gives the empty context and `service_lost`/`service_timeout`
   in the metrics line. A worker blocked in synchronous work cannot answer `ready`, so its clients run inline after
   100 ms — the "busy" refusal of §3.2 item 5 is this window. On stop, the daemon stops accepting and waits (≤ 3 s) for
   the in-flight request before it exits.
2. *(Critical) code stamp misses handlers.* The worker stamps the whole `scripts/` tree plus `hooks/` (not only the
   daemon's `STAMPED_DIRS`) and refuses when the tree on disk differs from the one it loaded.
3. *(Critical) `data_version` is per connection.* The index owns one long-lived read-only connection (autocommit; each
   query runs in a short read transaction it commits before answering), used for refresh, eligibility and the pool
   count. Handlers keep opening their own connection per request, as today.
4. *(Important) watermark unsound.* Replaced by an exact diff: when `data_version` moved, read `id, updated_at` of every
   current-signature row through `idx_memories_embedding_sig` (no blob read), re-read vectors whose `updated_at`
   differs, drop ids no longer listed. No watermark, no overlap window, no row-count detector.
5. *(Important) tie order depends on the plan.* The scan's SELECT gets `ORDER BY id`; the index sorts by (score desc,
   id asc). Same order under any plan.
6. *(Important) the budget fires on a socket wait.* The worker runs the handler under the same `withHookSafety` budget
   race the inline path uses (shared code), so the visible outcome on a budget expiry is the same. The client's own
   deadline is the harness timeout (`hooks.json`) minus 500 ms, not the budget. Known, accepted difference: after a
   budget expiry the inline process exits and its remaining writes die with it; in the worker they complete. With
   file-based injection the context file then still reaches the agent. Recorded as `service_late: true`.
7. *(Important) stderr.* Captured per request in the worker and written by the client to its own stderr, in order.
8. *(Important) env list wrong and incomplete.* Dropped the hash. The client sends its whole environment; the worker
   swaps its `process.env` for it for the request (requests are serial), so `PATH`/`HOME`/`GIT_*` for the project-key
   `git` spawn, the provider keys and every `CCMEM_*` are the client's. The environment crosses a `0600` Unix socket in
   a `0700` directory to a process of the same user, is never written to disk or logs. A criterion pins that no module
   reachable from `hook.mjs` reads `process.cwd()` (a worker cannot `chdir`; everything uses `hookData.cwd`).
9. *(Important) warm module state; probe not saved.* §1/§5's "probe removed" is wrong: `retrieveMemories` calls
   `provider.load` (an `/api/tags` request) every prompt, warm or not. Module state that persists (ollama `probedDim`)
   is covered by an equivalence case with a configured `ollama_dim` that differs from the model's; if the two paths
   differ there, that is a pre-existing inconsistency between the daemon (warm) and the hook (cold) and is fixed at its
   root, not papered over in the service.
10. *(Important) lifecycle.* The socket is unlinked on stop only if its inode is the one this process created; a worker
    `error` is logged and the service disabled for the process lifetime (the daemon keeps running its tasks); the worker
    is terminated in `main.mjs`'s `finally`; a data root whose socket path exceeds 100 bytes gets no service (inline);
    the client also reads `hook_service.enabled`.
11. *(Minor)* one-connection wording fixed by item 3; a lazy `get()` after the snapshot is committed is equivalent to the
    scan run at that later instant (accepted); the expiry cutoff is read once per query, which is the scan's semantics
    (one statement, one `now`).

## 10. As built and measured (same day, session `39dac7db`)

Bench: `node docs/research/2026-12-09-warm-hook-bench.mjs --store <.backup copy of the real store> --config
~/.claude/ccmem/config.json --cases ~/.claude/ccmem-eval/and-vs-or-2026-12-02/cases.jsonl --out <dir>` — 110 real
prompts, two byte copies of the store, real ollama embeddings, each prompt on both paths (alternating order), hook
process wall clock, at this branch's tip (load ≈ 33 during the run).

| path | p50 | p90 | max |
|---|---:|---:|---:|
| inline (with the O(n) stable fill below) | 531 ms | 753 ms | 1,032 ms |
| service | 335 ms | 490 ms | 803 ms |

**110 of 110 prompts: stdout and context file byte-identical; 110 of 110 served by the service.** Inside the service a
prompt's handler took p50 262 ms (embed 62, vector query 48, LIKE fallback ~33, stable section ~37, `git` ~21); the
client's own work around the call p50 15 ms. The same loop in one warm process at load ≈ 14: p50 148 ms (before this
round's index and stable-section work: 201 ms).

Additions beyond §4/§9 found while measuring:
- **Stable section fill was quadratic** (`buildStableSection` re-rendered the whole section for every candidate of a
  multi-MB cache, ~45 ms a prompt). Now running byte sums, O(1) per candidate; `trim()` can only remove the last line's
  trailing whitespace because every row line starts with `- `. The previous implementation is the oracle in
  `tests/unit/stable-section-bytes.test.mjs` (400 random rounds: CJK, emoji, trailing whitespace, whitespace-only and
  oversized rows). This also speeds the inline hook.
- **Index refresh runs in SQLite**: held `(id, updated_at)` pairs live in a connection-private TEMP table (no schema
  change), so "which vectors changed" is one join (8 ms) instead of a JS walk over every row (33 ms); prepared
  statements are compiled once per connection. Deleted rows are swept every 10 minutes (they are never returned in the
  meantime: the per-id eligibility check fails).
- **Only the cheap superset is scored**: the scan's predicate minus expiry reads no overflow page (every column it uses
  sits before the blob or in `idx_memories_embedding_sig`), so cosines run over it, not over every resident vector;
  expiry is checked per candidate. Top-k uses a bounded heap over an 8k head and falls back to a full sort when the head
  runs out of eligible rows (criterion: 300 archived rows scoring above everything).

Not in this slice, with the reason:
- **LIKE fallback** (~33 ms on CJK prompts): `LOWER(content) LIKE` over every row; moving the predicate order did not help
  (measured 33.3 vs 32.3 ms). A trigram FTS index would — a schema migration, so a person's `admin migrate`.
- **Project-key `git` spawn** (~21 ms): an exact cache must track every config file git reads (system, global, XDG,
  repo, includes, worktree, `GIT_CONFIG_*`); a wrong key files memories under another project.
- **Embedding** (~62 ms): ollama's own time.

## 11. Round seven: first prompt, overlap, vector constants, stop and session_start (Orca session "2026-12-09 round seven")

Branch `perf/644-warm-hook-2`, base ccmem `main` at `8883821`. Sections 1–10 are unchanged; this section adds to them.
All benches on a `sqlite3 .backup` copy of the real store with the real config read-only and real ollama, on this
machine (10 cores) at load averages of 80–190 (each figure carries its own); `--baseline` runs `main` (`8883821`) in
the same rotation, so before and after share the load.

### A1. The index is built before the socket exists

The worker refreshes the resident index for the signature the first request computes (`loadConfig` → `getProvider`
→ `currentEmbeddingSig`, before any provider `load`, as `retrieveMemories` does) and only then listens; until the
socket exists every hook runs inline. A request whose signature differs rebuilds as before. The `done` message
carries the vectors the request read from the store (`indexRowsRead`), recorded on the metrics line as
`service_index_rows_read`, so a first-prompt rebuild is visible in production.

Criterion (`tests/integration/hook-service.test.mjs`, "builds the resident vectors before it listens"): the first
served prompt reads 0 vectors; one inserted afterwards is read by the next request (1). Seen red: without the warm
call, 24 vs 0; with the counter dead, 0 vs 1. First request after listen (bench, `firstRequestMs`): service 500 ms
vs `main`'s service 961 ms (prompt mode, load ≈ 140); 685 vs 2,336 (stop mode, load ≈ 98); 879 vs 2,112
(session-start mode, load ≈ 104).

### A2. Reads that do not need the vector run while the embedding request is in flight

What is independent of the embedding (read against the writes between their new place and their old one):
- the FTS and LIKE candidates — read `memories`/`memories_fts`; in between only `query_embedding_cache`
  (`hit_count`, the new vector) and `config_kv` (circuit) are written;
- the prompt hook's stable rows (`selectStableRows`) — read `injection_cache` and `memories`; in between only
  the above plus `memory_feedback` (`inferPrevTurnOutcome`/`inferPositiveFeedback`; `applyOutcomeToSubset` writes the
  feedback row only, #570).
Not moved: the project-key `git` spawn and the query-cache read. The embedding can only start after the cache read,
which writes (`hit_count`) and comes after `upsertSessionContext`, which needs the project key; starting the embedding
before them reorders writes (and, on a `SQLITE_BUSY` at the cache, changes what is written). The stable-section render
was not moved either: it writes to stderr, so moving it reorders stderr.

Mechanics: `retrieveMemories` awaits `provider.load` as before, starts `provider.embed` (wrapped so a synchronous throw
is caught where the awaited call's was), yields twice to the event loop, computes the lexical candidates and calls the
caller's `whileEmbedding`, then awaits the vector. Each read made ahead is held as `{value}` or `{error}` and replayed at
its old place, so an error is thrown there, with the writes before it already done. Two yields, measured: with none
or one the request left the process after the busy work (one yield: red 2 of 3 runs); with two, 8 of 8 green at load
130.

Concurrency, stated exactly: what moves earlier is the reads' snapshot, by the whole embedding latency (~60 ms of
ollama), not "a few ms". A commit by another connection inside that interval is invisible to the lexical and
stable-row reads and visible to the vector query that runs after the embedding. Before this change the reads were not
in one transaction either (each statement its own snapshot, the vector query on the index's own connection), so no
reader ever saw one instant; this is a wider gap of the same kind, not a correctness change. With no concurrent
writer the outputs are identical (bench 110/110).

Criteria (`tests/unit/retrieval-embed-overlap.test.mjs`): a fake ollama in another process drops a marker file when
the prompt's request arrives; the in-flight work holds the thread and must see the marker appear (2 s cap) — no clocks
compared (the first version compared `Date.now()` across processes and was red 2 of 5 under load; see "Review fixes").
Red without the yields (marker never seen) and without the `whileEmbedding` call. A stable-rows read that fails
(dropped `injection_cache`) still surfaces as "context file write failed", `context_file_bytes: -1` (red when the
replay swallows the error: 0 vs -1). A LIKE read that fails surfaces after the query-embedding cache write, as when it
came after it (red when swallowed: no rejection; red when thrown early: cache count 0 vs 1).

Timing fields: `retrieval_embed_ms` is the provider's time (taken when the request settles, plus the cache write after
it, as before); the early reads are `retrieval_ahead_ms` (null when no request was made).

### A3. Vector query constants

The resident vectors moved from a `Map` of small `Float32Array`s to one contiguous `Float32Array` of fixed-width slots
with `sqrt(squaredNorm)` per slot; the dot product sums the same products in the same order and divides by
`sqrt(a) * sqrt(b)` with each sqrt precomputed (correctly rounded, so the same number) — bit-identical. A vector of
another width, or empty, is kept apart and scored by `cosineWithNorms`. One statement lists the cheap superset with
each row's expiry verdict (`(expires_at IS NULL OR expires_at > ?) AS live`, one `now`), replacing the pool `COUNT(*)`
and the per-candidate eligibility lookups; top-k is the bounded heap over the eligible rows; `get(id)` answers from the
same listing (the scan's single snapshot, rather than §9 item 11's later instant).

Not done: multiple accumulators or SIMD-style unrolling (changes the summation order, so not bit-identical); caching
`expires_at` (it changes without `updated_at`).

Equivalence test strengthened (`tests/unit/vector-index-equivalence.test.mjs`): a zero vector, vectors of half/double
width and an empty one, queries of other widths, 1,500 rows (past the first allocation), slots freed by a sweep and
reused, a re-embed into a reused slot. Mutants, each red: other-width vectors written into slots; zero-norm check
dropped; `Math.sqrt(qn * n)` in place of `sqrt(qn) * sqrt(n)`; freed slots ignored on allocation (overwrites a live
slot); expiry verdict ignored.

Measured (`vq-ab`: both checkouts' index in one process on the store copy, 300 queries interleaved, k = 12, project
scope, no refresh between queries; 600 query pairs identical, 50 checked bit-for-bit against `SCAN_VECTORS`):
p50 37.5 → 30.6 ms, p90 55.5 → 49.2 (load 98→94); second run 38.3 → 31.1, 53.5 → 48.9 (load 93→80). Of the ~31 ms,
the listing statement alone is ~16 ms (it reads `expires_at`, which sits after the blob).

### A4. stop and session_start

**session_start is not excluded from the service.** In the live metrics (`metrics.jsonl.1` + `metrics.jsonl`,
2026-12-08 17:05–17:55Z) 12 session_start lines carry `hook_path`: 2 inline before the flag was on, 2 served, **8
inline with `service_refused: window`**. The same refusal hit stop (11 of 23) and prompt_submit (6 of 31): 25 of 76
hooks. None of the 25 overlapped a served request (interval `[ts - ms_total, ts]`), so the worker was not busy with
one. An isolated service probed after idle gaps of 0.2–20 s at load 52–66 answered `ready` in 0–16 ms; the code-stamp
walk takes 1.3 ms. The mechanism found: a client process not scheduled for longer than the 100 ms window (load 100–190
on 10 cores) wakes with the window timer due and the worker's `ready` already readable; libuv runs timers before I/O,
so the window won. Fixed: the window verdict waits one `setImmediate`, after that turn's I/O (`go` is still the only
commit, so nothing can run twice). Criterion: the client's thread is held 300 ms while a `ready` sent 50 ms after the
request lands → `ok` (red before the fix: `window`). Whether this is all of the 25 is not proven; the next hour of
live `service_refused` counts after deployment answers it. If `window` stays common, the window length (100 ms) is the
next knob — a person's call, since every refused hook pays it before running inline.

**stop through the service is faster at the same load.** "Service ~400 ms vs inline p50 219" compared an hour at load
100–190 with a 7-day inline history. Same rotation, same load (`--mode stop`, 40 real transcripts, read only):

| path | wall p50 | p90 | business p50 | p90 |
|---|---:|---:|---:|---:|
| inline (branch) | 506 | 1,045 | 285 | 820 |
| service (branch) | 323 | 580 | 166 | 398 |
| inline (`main`) | 524 | 848 | 341 | 706 |
| service (`main`) | 332 | 575 | 166 | 378 |

40 of 40 stdout and context files equal across all four; served 40/40 (branch), 39/40 (`main`). Load 98 → 113.

`--mode session-start`, 40 cases, load 104 → 141: wall p50 inline 455 / service 252 (branch), 470 / 260 (`main`);
business p50 291 / 127 (branch), 328 / 136 (`main`); 40 of 40 equal; served 40/40 both.

Where a warm stop's time goes (`--cpu-prof`, 31 stops on a 10 MB transcript, load ≈ 80, 232 ms each): `git` spawn
for the project key 68 ms, `scanTranscript` (whole-file pass for the stored counts) 62, two `openDb` 45 — of which
`getSchemaVersion` 39: the first statement on a fresh connection parses the whole schema —, the blacklist check's
own open 35. Warm in-process vs a cold process: 106 vs 203 ms (empty transcript), 138 vs 234 (10 MB), 191 vs 376
(33 MB).

Not done, with the reason:
- **Connection reuse in the worker** (the schema parse, ~10–40 ms per `openDb`, twice per hook): §3.4 opens the store
  per request so frozen/pending-migration behaviour is the inline one; a reused connection must re-detect a migration
  and a frozen store exactly. Needs its own design.
- **Incremental `scanTranscript`** (whole file every stop): a cache keyed by path, size and mtime must prove the file
  was only appended to; a rewritten transcript would keep stale counts.
- **Project-key cache**: as §10.

### Review fixes (same day, independent review of this branch)

1. **A4 late `ready`.** With the window verdict deferred, a client descheduled for more than `GO_WAIT_MS` (1 s) took a
   `ready` the worker had already given up on, sent `go` into nothing and waited out its deadline (~4.4 s) for an empty
   context (reviewer's repro: `status timeout after ms 5312`; `main`: `status window after ms 1305`). Now the client
   refuses a `ready` read later than `GO_WAIT_MS - GO_MARGIN_MS` (1000 - 200 ms) after the call began — the worker's
   `ready` cannot predate the call, so before that point the worker is still waiting; nothing has run, so inline is
   right. `GO_WAIT_MS` is exported by `hook-service.mjs` and used by both ends. The worker closes the connection when
   `go` does not come (a late `go` gets `lost` at once), and its own go-timeout waits for the loop turn's I/O, as the
   client's window does. Repro on the fix: `status window after ms 1308`. Criteria (`tests/integration/
   hook-service.test.mjs`): the descheduled client gets `window` and sends no `go` (red without the check: `lost`,
   `EPIPE`); the real worker closes an abandoned connection and serves the next request (red without the close:
   still open 4,003 ms after the request).
2. **Overlap criterion flaky** — rewritten without clocks (above); 10 consecutive runs recorded in the handoff.
3. **A3 failed refresh.** A refresh that threw half way left `sig`/`data_version` recorded with nothing loaded, and the
   scorer captured `dim = 0`: every later query scored 0 (repro: index top `[1,2,3,4,5]`, scan `[18,1,9,10,19]`). Now
   `data_version` is recorded only after success, a failure forgets the signature (next query rebuilds), and the
   scorer is built after the query's own loads. Criterion: a failed warm, then a failed incremental refresh of a
   re-embedded row, each followed by the full scan comparison (red with both guards removed: the stale vector's cosine
   0.378 vs -0.358). The scorer placement alone is not pinned: once the guards exist no deterministic path
   reaches it with `dim = 0` (mutant stays green); it is kept as the reviewer asked, defensive.
4. **A3 slot width.** A rebuild takes the most common vector width under the signature (`length(embedding)` grouped)
   and preallocates every row; growth is 1.5×. One malformed first vector no longer sends the rest to the slow path
   (criterion: `shape()` is `{dim: 8, odd: 1}`; red when the width comes from the first vector).

### Prompt bench, before and after (110 real prompts)

Two runs, each with `main` in the same rotation (`node docs/research/2026-12-09-warm-hook-bench.mjs --store <copy>
--config ~/.claude/ccmem/config.json --cases ~/.claude/ccmem-eval/and-vs-or-2026-12-02/cases.jsonl --out <dir>
--baseline <clone of main>`). **Both: 110 of 110 prompts with stdout and context file byte-identical across all four
paths** (branch inline/service, `main` inline/service); 110/110 served by each service.

| run | path | wall p50 | p90 | business p50 | p90 |
|---|---|---:|---:|---:|---:|
| A1+A2 (load 142 → 80) | service, branch | 261 | 362 | 202 | 292 |
| | service, `main` | 303 | 412 | 242 | 348 |
| | inline, branch | 401 | 631 | 328 | 542 |
| | inline, `main` | 442 | 703 | 371 | 636 |
| A1–A4 (load 141 → 105) | service, branch | 421 | 767 | 326 | 676 |
| | service, `main` | 448 | 849 | 357 | 737 |
| | inline, branch | 805 | 1,484 | 668 | 1,308 |
| | inline, `main` | 865 | 1,434 | 731 | 1,223 |

At these loads the absolute numbers move by 1.5× between runs; the same-rotation differences are the result: the
service's p50 handler time drops 30–40 ms (≈ 10–15 %), the inline hook's 40–60 ms (A2 applies to it too).

## 12. Corrections and live data after the round-seven deploy (Orca session `43877970`, 2026-12-09)

**Correction to §10, "Not in this slice — LIKE fallback".** The sentence "A trigram FTS index would — a schema
migration, so a person's `admin migrate`" is wrong on both counts. `memories_fts` has been `fts5(content,
tokenize='trigram')` since migration 024, so using it needs no migration. Measured on 110 real prompts, it also does
not make this fallback faster: 71% of the LIKE tokens are 2 characters, too short for a trigram. See
`2026-12-09-trigram-fts-design.md` §0 and §3.2. What shipped instead is dropping `LOWER()`, with an `id` tie-break
(plan `docs/superpowers/plans/2026-12-09-like-fallback.md`, commit "perf(retrieval): the LIKE fallback compares content without a lower() copy per token").

**Live data since the deploy (02:57 +08:00) up to 05:51 +08:00.** Source: `~/.claude/ccmem/metrics.jsonl`, read only.
The command is the `node -e` aggregation over `hook`/`hook_path`/`ms_total`/`service_refused` in the Orca session
transcript. Load at the end of the window was 16.9 (1 min) / 26.1 (15 min).

| hook / path | n | p50 ms | p90 ms |
|---|---:|---:|---:|
| prompt_submit / service | 19 | 774 | 2089 |
| prompt_submit / inline | 8 | 819 | 2090 |
| stop / service | 11 | 220 | 409 |
| stop / inline | 15 | 285 | 338 |
| session_start / service | 4 | 243 | 1445 |
| session_start / inline | 3 | 1067 | 1447 |

- **All 26 inline runs were the window refusal** (`window: no ready within the pre-accept window`). Of 60 hook runs,
  that is 43%.
- `service_index_rows_read` was 1–9 rows per service request, so the vector index refreshed incrementally each time
  and was never rebuilt.
- A probe at load ≈ 30 put the worker's refusal latency at p50 2.9 / p90 59.6 / max 86 ms. The code-tree stamp costs
  about 1.1 ms.
- The likely cause is the serial request queue: a hook that arrives while another request runs synchronously on the
  worker gets no `ready` within 100 ms.
- A longer window only moves the cost onto the case where the service is dead. The real fix is a `ready` that does not
  wait on the running request: an acceptor separate from the worker's synchronous SQLite work. That is a design change
  for a later round. The 100 ms value stays until a person decides.

## 13. Correction (round eight, Orca #644, 2026-12-09, on `c22be5c`)

§12's "likely cause is the serial request queue" is not supported by the data. 1 of the 27 window refusals since the
deploy overlapped a served request; 2 of 28 overlapped a daemon task (base rate 4.9%); 26 of the first 60 hooks were
refused and 2 of the next 61, which follows machine load, not concurrency (2.4% of hooks over 7 days start while
another is in flight). Measurements, the remaining unknown and the redesign:
`2026-12-09-hook-service-concurrency-design.md` §1 and §4. The text of §12 above is kept as written.
