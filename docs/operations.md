# CLI and operations

User data lives outside the plugin directory under `~/.claude/ccmem/` (or `CCMEM_DATA_ROOT`). Its configuration is
`<data root>/config.json`, merged over the defaults in [`config.default.json`](../config.default.json). Set
`CCMEM_CONFIG_PATH` to use a different existing config file.

`ccmem admin db-stats`, the default `tasks-prune` dry run, the `repair-legacy-schema` preview for `tasks`,
`ccmem admin recall-report` and `ccmem admin semantic status` were verified against a fresh temporary store.
Other commands below are untested in this update.

## Arguments, help and exit codes

`ccmem --help` lists every command. `ccmem <command> --help` prints the options of one command, and
`ccmem admin cron --help` lists a group. Help never writes anything.

- An unknown, repeated, surplus or missing argument exits 64. stderr names it and prints the usage line; no store is opened.
- Everything after `--` is text: `ccmem save -- --help` saves "--help".
- With `--json`, a refusal or failure is one JSON object on stdout, `{"status", "error"}` with `id` or more fields where they
  help; the message is on stderr too. A command without a JSON form refuses `--json`.
- Other exits: 2 for a memory or audit row that is not available here, 77 for an approval that needs a terminal, 78 for a
  memory that must not become global, 1 for any other failure.
- `ccmem export --current-for-run` and `ccmem eval` answer a bad call with exit 2.

## Basic usage

### Save a memory

```bash
ccmem save "Prefer concise answers"
ccmem save "Always verify prod SQL against a real database" --global
ccmem save "Deploys go out on Thursdays" --replaces 42   # m42 becomes superseded by the new memory
```

A save is never refused as a duplicate, but when the new memory nearly repeats an existing one of the same scope, it is
stored and stderr says `ccmem: near-duplicate of m<id> (<jaccard|cosine> <score>)` (exit 0); `--replaces <id>` is
how to say the new memory supersedes it.

### List memories

```bash
ccmem list                              # global plus current project (default scope)
ccmem list --scope all                  # every project
ccmem list "deploy" --score --limit 10  # queries support project scope only
ccmem list --offset 20 --limit 10       # ordinary list pagination in text and JSON
ccmem list --json --scope global
ccmem list --quarantined
ccmem show 12
```

`list` and `list --json` share the same default visibility and explicit `--scope project|global|all`. `--quarantined`
and `--never-injected` are cross-project diagnostics; they take `--limit`
(and `--days` for `--never-injected`) and refuse everything else, a query included. `--score` needs a query. Invalid
numbers, missing option values, unknown options and refused combinations exit 64 before the store is opened.

### Change mode

```bash
ccmem mode
ccmem mode shadow
ccmem mode off
ccmem mode active
```

### Check runtime status

```bash
ccmem stats
ccmem admin daemon status
ccmem admin daemon status --json
ccmem admin diagnose
```

`admin diagnose` reports daemon liveness and database health. If the daemon is unavailable, inspect `ccmem admin daemon status` and `ccmem admin diagnose`; diagnose reports detected launchd or startup problems. The daemon stderr log is `daemon.err.log` under the data root (`$CCMEM_DATA_ROOT`, default `~/.claude/ccmem/`). If a restart is appropriate, run `ccmem admin daemon restart`. `diagnose --migrations` shows schema history and exits nonzero for unhealthy FTS triggers. Run `ccmem admin diagnose --migrations` and `ccmem admin diagnose --retrieval` separately: the read-only migration check cannot be combined with retrieval diagnostics. For known legacy triggers or missing canonical triggers, stop the daemon and run `ccmem admin migrate`; it backs up the database and repairs those cases transactionally. An unrecognized trigger using a canonical name needs separate investigation.

`ccmem admin diagnose --feedback --json` and `ccmem admin diagnose --cost --json` return one JSON object computed from
the same result as their text reports. Populated results have `status: "available"` (`available: true`); missing files or
windows report `status: "no_data"` (`available: false`, `no_data: true`) with a `reason` instead of a table of zeros.
Errors under `--json` are a JSON object too; see [Arguments, help and exit codes](#arguments-help-and-exit-codes).

### Promote or review memories

```bash
ccmem promote 12
ccmem promote 12 --global
ccmem resurrect --quarantined   # a mode is required
ccmem revert 42                 # undo a current weekly synthesis merge
ccmem revert --batch 3107       # undo one automatic stale or archive batch
ccmem unarchive 42              # bring one archived memory back, whatever archived it (forget included)
```

`resurrect --revalidation` reviews memories flagged as possibly outdated. It looks at the flags of the last 30 days; `--days N` changes that window.

`revert` restores a current merged version's source memories and audits the action. It refuses a version that has a successor; merges made before schema 22 cannot be reconstructed.

`unarchive` returns a memory to the live pool, and removes an expiry date that has passed. One that was archived out of
quarantine returns to quarantine. A correction that Orca withdrew or replaced is refused: reopen it in Orca.

#### Undo an automatic archive

A memory leaves the live pool automatically in two steps: a judgement marks it `candidate_expire` (hidden at once), and
the daily job archives it 30 days later (`adaptive_decay.candidate_expire_archive_days`). Each batch writes one audit row
that names every memory, the status each had and the cause:

| Action | Causes |
|---|---|
| `lifecycle_flagged` | `stale_check` (weekly model verdict, with its reason per memory), `consolidated_age` (daily) |
| `lifecycle_archived` | `candidate_expire_wait` (daily) |

`weekly_synthesis_run` points at its batches in `stale_batches`. Find a batch, read it, undo it:

```bash
ccmem audit list --action lifecycle_flagged   # id, time, how many memories, cause; --limit N (default 20), --json
ccmem audit show 3107
ccmem revert --batch 3107
```

The undo returns each memory to the status the batch took it from, also when the daily job has archived it since. A memory
that something else has decided about in the meantime (`forget`, an expiry date, a quarantine, an earlier undo of the
batch) is skipped and named with that audit, so running the command twice changes nothing. A restored memory is not
flagged by these automatic judgements again. Undoing a `lifecycle_archived` batch only restarts its wait; undo the
`lifecycle_flagged` batch to bring the memories back. Changes made before this record existed cannot be undone this way.

### Export, import and audit

```bash
ccmem export --json --scope global > memories.json   # --scope all|global|project; omitted means all
ccmem import memories.json          # skips rows already present (same scope, same text up to case/whitespace); counts near-duplicates
ccmem audit show 42                 # one positive safe-integer audit row
ccmem audit show 42 --json          # same JSON row
ccmem audit list --limit 50         # the newest audit rows; --action <action>, --json
ccmem admin alias old-key new-key   # move every memory between project keys; type ALIAS to confirm
ccmem list "retrieval" --json       # the rows export writes, with a fused score, for a program
ccmem show 42 --json
```

See [JSON output and Orca integration](integration.md) for the machine-readable row format.

`export --scope` requires `all`, `global` or `project`; an invalid or missing value exits 64 before opening the store.
`import` validates a `0.6` or `0.7` export and its row shapes before opening the target store; structural errors exit 64
with no writes, an empty `memories` array is a successful no-op, and row-level save rejections are counted while valid
rows are retained. Empty content (after Unicode trimming) is refused for saves and shared writes. `audit show` accepts one
positive safe-integer ID (optional `--json`); an unknown ID exits nonzero with a named message.

`ccmem export --json --current-for-run --query-stdin` reads a task's goal from stdin and answers the memories an Orca run is
given (`orca-run-memory-v2`; `total` is how many the project has): the ones a prompt with that text would get, best first, then
the project's standing rows, the ones a window opened there begins with. Only this project's rows. `inject.max_per_prompt` limits
the first group and the window's section size the second. The goal is never printed. An embedding request may take 5 s; after that the rows are ranked by words. Use
ordinary `export --json --scope …` for the export/import format.

### Offline synthetic recall evaluation

Run `ccmem eval replay --bundle fixture.json --json` to replay a checked-in synthetic `ccmem-lexical-fixture-v1` file, e.g. from `ccmem-evals`. The command uses an in-memory SQLite projection at the fixture's `asOf`, requires SQLite FTS5 and ignores local provider configuration or inherited FTS overrides. Each case reports returned, missing and unexpected IDs. Exit `0` means the declared assertions held, `1` that at least one failed, and `2` that the command or fixture was invalid. This is a lexical regression check, not a context-delivery, provider-cache or end-task benchmark.

## Semantic search

Retrieval is lexical by default. Turning embeddings on adds a semantic score to the ranking. For OpenAI embeddings
or local Transformers, run `npm ci` in the checkout to install the optional provider packages.

```bash
ccmem admin semantic status
ccmem admin semantic on             # the provider config.json declares
ccmem admin semantic on --provider transformers-local
ccmem admin semantic off
```

Supported providers are `transformers-local`, `openai`, `jina` and `ollama`.

`status` reports the provider, model, dimensions, how many memories are embedded and how many still need backfill.
Changing the provider or model leaves old vectors stale until the daemon's `vec_backfill` task re-embeds them. If an
embedding call fails, retrieval falls back to lexical and says so on stderr.

`ollama` talks to a local Ollama server (`ollama pull bge-m3`, then `embedding.provider: "ollama"` with
`embedding.ollama_model`). Its keys are `ollama_base_url` (default `http://localhost:11434`), `ollama_model`
(required: there is no pinned default, so the model you pull is the model used) and `ollama_dim` (a guess only; the
dimension the server reports on the first embed wins). `ollama_timeout_ms` bounds each call, and `ollama_keep_alive`
(default `"30m"`) controls how long Ollama keeps the model loaded after a call. `remote_host` is for the
`transformers-local` provider when its model lives behind a remote inference server.

## Scheduled maintenance

```bash
ccmem admin cron list --issues
ccmem admin cron list --history 10 --task summarize_pending
ccmem admin cron run daily_maintenance   # queue one task now
ccmem admin retrieval-check
ccmem admin recall-report
```

`admin cron run` accepts `daily_maintenance`, `summarize_pending`, `weekly_synthesis`, `security_audit`,
`monthly_meta_synthesis`, `revalidation_audit` and `vec_backfill`.
`summarize_pending` is the one job that turns transcripts into memories; a manual run names the session it is for
(`ccmem admin cron run summarize_pending --session <id>`), and the payload comes from what the Stop hook recorded.
`list` takes `--issues`, `--history N --task <type>` and `--verbose`; a type that never takes a lease
(`summarize_pending`) reports its last run from the task rows themselves, not from an empty lease table. An unknown
subcommand is refused with exit 64 and a usage line rather than exiting 0 in silence.

Each settled task row stores what happened to it in `tasks.outcome`: `success`, `skip`, `deferred`, `chunk_retry`,
`observation_gap`, `reclaimed`, `backend_retry` or `failure`. `failed_24h` counts `failure`, `chunk_retry` and
`observation_gap`. A run that got no answer from the backend (not started, timed out, exhausted) and is queued again is a
`backend_retry`: nothing is lost, so it is not a failure, but `cron list --issues` lists it as `backend_retry_24h` and
`daemon status` prints `backend_retry_24h=N last_backend_error=…`, so a backend that is down all day shows.

The weekly `contradiction_audit` and its fact-supersession resolver were retired on 2026-12-19 (#698): 2,735 alerts in
five weeks, none confirmed by a person, about 100 USD a week of model calls. Write-time convergence (`converge.mjs`)
replaces them: with `converge.mode: apply` (the default since 2026-12-24) an extracted item that corrects a memory of the
same session retires it. `ccmem audit list --action memory_replaced` lists the replacements (`by: converge`), `ccmem
revert <old id>` undoes one, and `converge.mode: shadow` in `config.json` stops them. 
On 2026-12-27 the other two outputs that only waited for a person went too: `cross_project_patterns` and the cross-scope
verdict of `security_audit`, with `resurrect --alerts`, `--contradictions`, `--promote-candidates` and `--all`, and their
counts in `stats` and `diagnose`. No row of the three was ever settled on the machine they were counted on. Stored rows
leave 60 days after detection. A `cross_project_patterns` or `contradiction_audit` row an older daemon queued settles as
skipped, and a `cross_project`, `contradiction` or `security.cross_scope` section left in `config.json` is not read. To
make a project memory global, use `ccmem promote <id> --global`.

Prune old task rows with explicit age limits. The command previews by default; `--apply` makes a database backup before deleting eligible rows:

```bash
ccmem admin tasks-prune --failed-days 30 --success-days 90
ccmem admin tasks-prune --failed-days 30 --success-days 90 --apply
```

The daemon prunes the same rows on its own: `daily_maintenance` deletes failed tasks older than 30 days and successful
ones older than 90 (`retention.tasks`), plus audit rows of the operational actions listed in `retention.audit.actions`
(backfill and embedding errors, skipped summaries, rollup heartbeats, ...) older than 30 days, keeping the newest row of
each. Memory history (applied summaries, merges, contradictions, quarantines, forgets) is never deleted. Each run deletes
at most `retention.max_rows_per_run` rows per table, in short batches, so a large backlog drains over several nights;
`tasks-prune` is for draining one now, with a backup. Neither shrinks the file: SQLite reuses the freed pages, and
reclaiming them needs an exclusive lock, so `VACUUM` stays a manual step (`ccmem admin daemon stop`, then
`sqlite3 ~/.claude/ccmem/global.db VACUUM` after a backup). Exit codes of `tasks-prune`: 0 preview or applied, 1 a
database error, 64 any other refusal (bad or missing arguments).

`retrieval-check` runs lexical retrieval against a corpus and reports recall and precision at cutoffs set with `--k 1,3,5`; it
writes an audit row. The built-in corpus names memories of the store it was written for: on another store it stops with
`E_CORPUS_STALE` (exit 1) and asks for `--corpus <path>` with a corpus written for yours.

`recall-report` joins what was injected (`recent_injections`) with what was referenced (`memory_feedback`) and Orca run
outcomes over the last `--days` days (default: `recent_injections.retention_days`, 14): per memory the injection count,
distinct sessions, share of injection slots, mean fused score, referenced count and runs succeeded/failed; the `--top`
most injected (default 10); how many active injectable memories were never injected; and, as the headline, how many
injected memories the extraction model was asked about and never judged used (`used`; below 30 judged memories in 5
sessions it says the data is too thin instead of printing a ratio), next to how many were never referenced verbatim.
`referenced` is a lower bound: a reply counts only when it quotes the whole memory or names `m<id>`, so most feedback
rows stay `unknown`. `--by-agent` splits the window by agent, including judged and used. It only reads (no LLM, no
writes); `--json` prints the whole result.

## When something looks wrong

| Symptom | Command | What to look for |
|---|---|---|
| No memories are injected | `ccmem admin diagnose` | the mode (`off`/`shadow` inject nothing), hook reach per agent, `migration pending` |
| Memory is read-only or off after an update | `ccmem admin diagnose`, `ccmem admin daemon status` | `migration pending` or `schema STALE`. See [Database upgrades](#database-upgrades) for when hooks can still inject and how to finish the upgrade. |
| New memories stop appearing | `ccmem admin daemon status` | `memory extraction last_success`, `failed_24h`, `last_error`, `backend_retry_24h` with `last_backend_error`, `newest extracted memory` |
| Saving a memory reports an error involving `memories_fts`, the full-text search index | `ccmem admin diagnose` | `FTS triggers: repair-needed` means the triggers that keep the index in sync need attention. See [Database upgrades](#database-upgrades) for how to stop the daemon and run `ccmem admin migrate` to repair recognized FTS artifacts. Ask a maintainer if the diagnosis lists unrecognized triggers. |
| SQLite reports a `CHECK constraint failed` error | `ccmem admin diagnose --migrations` | When it says the daemon can rebuild the table, run `ccmem admin daemon restart`; see [schema repair](#repair-a-table-with-old-constraints). Otherwise ask a maintainer. If a migration is pending, run the shape check again after upgrading. |
| New sessions start without the stable rules, or a prompt keeps getting the same memories | `ccmem admin diagnose` | `session_start hook, last 24 h: N failed: <message>`, or `N sent but not recorded`: the memories arrived and the store refused the record. Then run `ccmem admin diagnose --migrations` |
| The daemon runs old code | `ccmem admin daemon status` | `code/schema STALE: code-changed` → `ccmem admin daemon restart` |
| Background LLM calls fail or wait | `ccmem admin llm status` | `exhausted=…`, a pending `proposal` (`ccmem admin llm approve` / `reject`) |
| A scheduled job never runs again | `ccmem admin cron list --issues` | a lease left `failed`/`running`; `ccmem admin cron run <task>` queues one now |
| The database keeps growing | `ccmem admin db-stats` (read-only); `ccmem admin tasks-prune --failed-days 30 --success-days 90` | which table holds the bytes, the WAL size, and the `audit_log top actions` line: an action with millions of rows that `retention.audit.actions` does not list; the prune preview's counts (add `--apply`). The daemon prunes both nightly, a bounded amount per run |
| Old backups are piling up | `ccmem admin db-stats` (read-only) | the `backups:` line shows adjacent backup counts and logical bytes, separately from the live database and WAL. See [Backup inventory](#backup-inventory). |
| Injected memories look useless | `ccmem admin recall-report` | the top injected ids and their share of slots, never-injected count, and the headline: injected memories the extraction judged never used (or "too little extraction data"), next to never-referenced-verbatim (a lower bound) |
| Retrieval quality is in doubt | `ccmem admin diagnose --retrieval`; `ccmem list '<the prompt>' --score` | whether the embedding and its circuit are up, the minimum in use (`none`: this embedding model has no `retrieval.calibration` entry) and the candidate count; then the score each memory gets for that prompt and its parts: `semantic` (cosine) and `lexical` (the share of the prompt's words it holds) |

### Backup inventory

`ccmem admin db-stats [--json]` counts regular files in the database directory, without opening them.
It separates numeric migration-pattern names (`<db>.bak.<digits>`) from other `<db>.bak`, `<db>.bak.*`
and `<db>.bak-*` names. A `-wal` or `-shm` suffix on one of those names is counted separately, even if
its base backup is no longer present. These are filename observations, not proof of origin, validity,
or whether a sidecar belongs to a usable backup. Bytes are logical file lengths, not disk blocks.

In JSON, `backups` has three `{files, bytes}` buckets (`migration`, `other`, `sidecars`) and `excluded`
counts for symlinks, directories and entries whose size was not measured. `state: "listed"` means the
directory was read; `"missing"` and `"skipped"` instead carry a reason and null buckets. A missing
live database is still an error. This inventory never checks integrity, repairs or deletes backups,
or changes retention. Migration backup rotation checks integrity and ranks snapshots separately.

## Daemon management

The daemon is optional.

- Tier 1 and Tier 1.5 behavior still work without it.
- Tier 2 behavior depends on it.

On macOS, install and manage the daemon with:

```bash
ccmem admin daemon install
ccmem admin daemon status
ccmem admin daemon restart
ccmem admin daemon stop
ccmem admin daemon uninstall
ccmem admin daemon rotate-log
```

`install` can be re-run at any time, for example after switching node with
`nvm use`. If the plist it would write is byte-identical and launchd already runs
that node, it changes nothing and says so. Otherwise it writes the plist, boots
out the loaded job, waits for the old daemon to release its lock, and bootstraps
the new one, so no separate `restart` is needed. Under nvm it also:

- drops other node versions' directories from the daemon `PATH`, except one that a
  configured backend (claude, codex, omp) can only be found in; that one is kept
  and named in a `ccmem: warning` line;
- keeps the installed `CCMEM_CLAUDE_P_COMMAND` (a session-scoped `claude` on your
  shell's PATH never replaces it), unless that path belongs to another node version
  or no longer exists and a replacement passes the `claude -p --help` check. A
  stale path that cannot be replaced is kept and named in a warning.

`rotate-log` copies the last 5 MiB (adjustable with `--keep-bytes N`) of `daemon.err.log` to
`<path>.<epoch-ms>.tail` and then truncates the live file in place, so launchd's
open descriptor keeps writing to the same file. Install prints a one-line
notice when the log is over 10 MiB; it never rotates automatically.

`ccmem admin daemon status` may show `running=none`. That is normal when the daemon is alive but currently idle.

## Code route and releases

Every install (`ccmem install claude|codex|omp|pi`, `ccmem admin daemon install`) writes paths under one link,
`<data root>/current`. The first install creates it pointing at the checkout it runs from (dev mode: a `git pull`
changes the running code, as before). `ccmem install` with no target runs, in order, exactly the installs needed to
move every place that already loads ccmem code but does not go through `current` (`install claude` for the plugin, the
CLI link and a stale marketplace, `admin daemon install` for the plist, then codex, omp, pi); places that are not
installed stay that way, and the first failing install stops the rest and names them. `release status` and a refused
switch print `run: ccmem install` for those places. To run a fixed snapshot instead:

```bash
ccmem admin release build [--label <name>]   # text-only; snapshot into <data root>/releases/<id>
ccmem admin release list [--json]
ccmem admin release show <id> [--verify] [--json]
ccmem admin release use <id> [--restart] [--json]   # move current to it; previous keeps the old target
ccmem admin release rollback [--restart] [--json]   # swap current and previous (a second rollback returns)
ccmem admin release status [--json]          # current/previous, how each install routes, what the daemon loaded
```

Each release verb parses its exact arguments before building or switching anything; unknown flags, missing values,
extra positionals and `--json` on `build` exit 64 with no release directory or link change. Under `--json` the other
verbs print one JSON result, or a JSON error object on stdout for invalid input or a failure (`use` and `rollback`
include `current`, `previous`, `restarted`, `pid` and `migrationPending`).
`show <id> --verify --json` with file mismatches prints its normal verification report on stdout and exits 1; only an
input or load failure uses the error object.

A switch renames one link; no install file changes. New hook and CLI processes use the new tree at once; long-running
agent sessions keep their loaded extension until they restart. Without `--restart` the daemon notices the switch and
restarts onto it by itself; with it, the command reloads the job and waits until the daemon reports the new tree. A
release that needs a migration the store has not had is migrated by the restarted daemon before it reports the new tree
(the wait covers the migration while the daemon says it is migrating). A release older than the store's schema is
refused.

## Database upgrades

On a fresh install, ccmem initializes its empty database. After updating an
existing install, the daemon applies pending migrations itself: it restarts onto
new code once the code has not changed for two minutes (at once after a release
switch), and before it takes any work it verifies and saves a full pre-upgrade
snapshot as `global.db.bak.<epoch-ms>`, applies the migrations in one transaction
and records an `audit_log` row `schema_migrated`. `ccmem admin daemon restart`
does it now. Until then hooks keep injecting from the old schema (or turn memory
off for a migration that rewrites data) and save nothing. If the migration fails,
the daemon records it in `<dataRoot>/daemon-migration.json`, does not retry it on
the same code, and `ccmem admin daemon status` shows the error; new code or
`ccmem admin daemon restart` retries it. Without a daemon, stop nothing and run
`ccmem admin migrate` from a terminal: same snapshot, same transaction.
`ccmem admin migrate --dry-run [--json]` shows what it would do (current and
target schema, the pending migration files, whether it backs up first) and
writes nothing. Large stores can take time to back up. Existing backup retention policy still applies
during daily maintenance. The same command can
repair recognized full-text search (FTS) artifacts even when no schema upgrade
is pending; it is not a repair for legacy table constraints.

When all pending migrations are additive and hook reads still work on the old
schema, SessionStart and UserPromptSubmit can keep injecting memories from a
read-only database connection. SessionStart reports that new memories from the
session will not be saved while the upgrade is pending. If a pending migration
is non-additive or the hook cannot read the old schema, memory injection turns
off until the upgrade. Diagnostic commands such as `ccmem admin diagnose` and
`ccmem stats` can still answer from a read-only view. Stop capture, `ccmem save`,
and daemon startup on the new code require the upgrade.

If the upgrade fails, keep the published backup and the active database together
with its SQLite sidecars. Restore a verified backup with all ccmem processes
stopped and the current database files moved aside.

### Repair a table with old constraints

The daemon does this by itself: at its next start it rebuilds every shipped table whose columns match the shipped
definition and whose constraints do not, after a backup, and records `legacy_schema_repair` in `audit_log`. The command
below is for a store the daemon refused, or for looking first.

Run `ccmem admin diagnose --migrations` to check every shipped table except the metadata tables and the full-text index.
At the current schema version, `admin repair-legacy-schema` can rebuild a table that the diagnosis says the daemon can
rebuild. The repair preserves existing rows, including historical `failed` tasks and their error excerpts, and puts the
table's triggers back. `admin migrate` leaves old constraints in place. If a migration is
pending, finish the upgrade before checking the table shapes again.

Preview the table you want to repair. Repeat `--table` to include more.
The preview names each table that differs, the selected changes, counts, ID sequences,
dependencies and a `plan-id`. It leaves the main database and committed WAL bytes
unchanged. SQLite can maintain the shared-memory index or create an empty WAL.

```bash
ccmem admin repair-legacy-schema --table tasks
ccmem admin repair-legacy-schema --table tasks --apply --confirm '<plan-id>'
```

Before running the second command, stop the daemon with `ccmem admin daemon stop`,
disable any automatic restarts, and drain hooks and other database clients. Replace
`<plan-id>` with the ID from the preview and use the same table selection. Apply
requires a regular database file with one hard link in WAL or DELETE journal mode.
Any row in `daemon_lock` blocks repair, even a stale row. Keep the database path and
its sidecars in place throughout the maintenance window. If the plan is stale, run
and review a fresh preview. A confirmed selection of current tables returns
`no_change` without creating a backup.

Apply holds SQLite's writer reservation through backup, rehearsal and one live
commit. It publishes a new `global.db.bak.<epoch>` snapshot beside the store,
verifies it against the reserved database, and reports its path and SHA-256
before making live changes. Keep that backup and its hash for [offline readback
and operator recovery](#offline-readback-and-operator-recovery). With `--json`,
the backup notice goes to stderr and stdout carries one result object.

#### Offline readback and operator recovery

On `indeterminate` or an interrupted run, keep clients stopped and check the store
before deciding whether to restore. `rolled_back` means SQLite acknowledged the
rollback on the writer connection. `committed` means the repair committed, even
if cleanup failed and the command exited 1. A backup reported as `unverified`
needs independent verification before it can be used for recovery.

1. Preserve `global.db` with any matching `global.db-wal`, `global.db-shm` or
   `global.db-journal` files as one frozen set. Open a disposable copy of the set
   so SQLite can read committed WAL frames or replay a hot journal. Check
   `PRAGMA integrity_check` for `ok`, `PRAGMA foreign_key_check` for zero rows,
   and compare version bookkeeping, both table verdicts, rows, sequences,
   dependencies and planner statistics against the verified starting snapshot
   and the expected repair. Keep the files and investigate if neither state matches.
2. Before any restore, verify a standalone copy of the backup against the
   reported SHA-256, run the same SQLite checks, and confirm the starting schema,
   rows, sequences and legacy behavior. Restoring the whole store discards any
   commits made since that snapshot. The operator decides whether to proceed.
3. With clients and restarts still stopped, move the current main file and its
   matching sidecars together into a private location. Stage the verified backup
   on the store filesystem with appropriate ownership and mode, fsync the staged
   file, and atomically rename it into the vacated `global.db` path. Fsync the
   parent directory. Verify the restored database before allowing clients back
   in, and keep both the backup and the preserved file set.

## Background LLM backend

The daemon's summarization and synthesis tasks run through `llm.backend` (`claude`, `codex`, or `omp`). Related config:
`llm.backend_order`, `llm.models` (every backend defaults to `null`; `null` or `""` omits `-m`, leaving that CLI's own
default; codex defaulted to `gpt-6-luna` until tester #459, which a provider without that model answered with 404), `llm.commands` (the executable per backend; `CCMEM_CLAUDE_P_COMMAND` also overrides `claude`).

```bash
ccmem admin llm status
ccmem admin llm use codex
ccmem admin llm order claude,codex,omp
ccmem admin llm approve        # in a terminal; a script must add --yes
ccmem admin llm reject
```

- When a backend reaches its usage limit, ccmem proposes a switch and tells it at
  session start. A quota-driven switch requires `ccmem admin llm approve`. The daemon returns to its preferred backend
  after the reset time. A short HTTP 429 response is handled as a rate limit.
- If the preferred backend repeatedly fails for reasons other than quota, the daemon can temporarily switch to an
  available backend in `llm.backend_order` and retry the preferred one later. `ccmem admin llm status` shows that
  failover. Set `llm.failover_on_unhealthy` to `false` to disable it.
- `ccmem admin llm approve` refuses (exit 77) when stdin is not a terminal, so an agent's shell call cannot approve a possibly paid backend; pass `--yes` to approve from a script. Approving also runs at once the queued tasks that were waiting for the exhausted backend's reset.
- After changing `llm.backend`, re-run `ccmem admin daemon install`; until then `daemon status` reports PATH as `benign_changed`.
- Known gap: the Codex summarizer still loads `$CODEX_HOME/AGENTS.md`.

- Summarized output is never silently truncated: an over-long result is rewritten by the refiner or rejected with an audit row (`summarize_refine_rejected`, `monthly_meta_refine_rejected`, `weekly_synthesis_refine_rejected`).

## Running the tests

```bash
npm test                # scripts/run-tests.sh: node --test over tests/unit and tests/integration
```

The suite runs in an isolated data root, temp HOME and temp TMPDIR, with a stub `claude` on PATH, so it never touches
your `~/.claude/ccmem`, your real credentials or your LLM quota. It uses the node you run `npm test` with; to pin
another one, set `CCMEM_INSTALL_NODE_PATH` to its absolute path (the runner also looks at `/usr/local/bin/node`,
`/opt/homebrew/bin/node`, `/usr/bin/node` and then `node` on `PATH`, and says which variable to set when it finds
none).

## Notes

- `ccmem admin daemon install` currently writes a user `launchd` agent on macOS.
- The daemon can restart itself after a code change once the files have settled and no schema migration is pending.
  `ccmem admin daemon status` shows code and schema freshness. Set `daemon.self_restart_on_code_change` to `false` to
  manage code reloads yourself.
- The launcher suppresses Node's `ExperimentalWarning` output for normal ccmem CLI, hook, and daemon usage.
