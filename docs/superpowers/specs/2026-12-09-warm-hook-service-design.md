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
