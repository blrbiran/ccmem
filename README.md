# ccmem

Cross-session memory for Claude Code, Codex CLI, oh-my-pi (OMP), and pi. ccmem keeps reusable facts, rules and
episodes in a local SQLite database and brings relevant context into later sessions. An optional daemon can extract
memories from session transcripts and run maintenance in the background.

## Requirements

- At least one supported agent. Claude Code loads the plugin, and Codex, OMP and pi use the [agent installers](#codex-cli-omp-and-pi).
- Node.js 22.5+ with `node:sqlite`. FTS5 enables full-text search. Builds without it use a simpler text search.
- macOS for `ccmem admin daemon install`, which uses `launchd`.

## Install from source

```bash
git clone https://github.com/blrbiran/ccmem.git
cd ccmem
export PATH="$PWD/bin:$PATH"
ccmem --help
```

The `PATH` change above applies to the current shell. To load the Claude Code plugin from this checkout, run
`claude --plugin-dir "$PWD"` while in the `ccmem` directory. For Codex, OMP or pi, run the matching `ccmem install`
command below and start a new agent session.

For OpenAI embeddings or local Transformers, run `npm ci` in the checkout to install the optional provider packages.

## What gets installed

- Plugin manifest: `.claude-plugin/plugin.json`
- Slash commands: `commands/*.md`
- Hooks: `hooks/hooks.json`
- CLI launcher: `bin/ccmem`
- Runtime code: `scripts/**`

User data lives outside the plugin directory under `~/.claude/ccmem/` (or `CCMEM_DATA_ROOT`). Its configuration is
`<data root>/config.json`, merged over the defaults in `config.default.json`; `CCMEM_CONFIG_PATH` names a different file
when it exists.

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
ccmem list
ccmem list "deploy" --score --limit 10
ccmem list --quarantined
ccmem show 12
```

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
ccmem admin daemon status [--json]
ccmem admin diagnose
```

`admin diagnose` reports daemon liveness and database health. If the daemon is unavailable, inspect `ccmem admin daemon status` and `ccmem admin diagnose`; diagnose reports detected launchd or startup problems. The daemon stderr log is `daemon.err.log` under the data root (`$CCMEM_DATA_ROOT`, default `~/.claude/ccmem/`). If a restart is appropriate, run `ccmem admin daemon restart`. `diagnose --migrations` shows schema history and exits nonzero for unhealthy FTS triggers. Run `ccmem admin diagnose --migrations` and `ccmem admin diagnose --retrieval` separately: the read-only migration check cannot be combined with retrieval diagnostics. For known legacy triggers or missing canonical triggers, stop the daemon and run `ccmem admin migrate`; it backs up the database and repairs those cases transactionally. An unrecognized trigger using a canonical name needs separate investigation.

### Promote or review memories

```bash
ccmem promote 12
ccmem promote 12 --global
ccmem resurrect
ccmem resurrect --quarantined | --alerts | --revalidation | --contradictions | --promote-candidates
ccmem revert 42                 # undo a current weekly synthesis merge
```

`revert` restores a current merged version's source memories and audits the action. It refuses a version that has a successor; merges made before schema 22 cannot be reconstructed.

### Export, import and audit

```bash
ccmem export --json --scope global > memories.json
ccmem import memories.json          # skips rows already present (same scope, same text up to case/whitespace); counts near-duplicates
ccmem audit show 42                 # one audit row
ccmem admin alias old-key new-key   # move every memory between project keys; type ALIAS to confirm
ccmem list "retrieval" --json       # the rows export writes, with a fused score, for a program
ccmem show 42 --json
```

`list --json` and `show --json` answer the same row shape `export` writes (plus `score`), so a caller that needs one
query's hits does not have to pull the whole store. Both are read-only: neither runs the periodic maintenance `list`
does in its text form.

Orca reads and writes here over the CLI only (it never opens the database):

```bash
ccmem orca-outcome upsert           # one orca-run-outcome-v1 JSON on stdin; cwd names the project
ccmem orca-outcome list [--project KEY] [--since DATE] [--json]
ccmem orca-correction upsert|withdraw   # one JSON on stdin; cwd is the target repository
```

### Semantic search

Retrieval is lexical by default. Turning embeddings on adds a semantic score to the ranking:

```bash
ccmem admin semantic status
ccmem admin semantic on             # the provider config.json declares
ccmem admin semantic on --provider transformers-local|openai|jina|ollama
ccmem admin semantic off
```

`status` reports the provider, model, dimensions, how many memories are embedded and how many still need backfill.
Changing the provider or model leaves old vectors stale until the daemon's `vec_backfill` task re-embeds them. If an
embedding call fails, retrieval falls back to lexical and says so on stderr.

`ollama` talks to a local Ollama server (`ollama pull bge-m3`, then `embedding.provider: "ollama"` with
`embedding.ollama_model`). Its keys are `ollama_base_url` (default `http://localhost:11434`), `ollama_model`
(required: there is no pinned default, so the model you pull is the model used) and `ollama_dim` (a guess only; the
dimension the server reports on the first embed wins). `ollama_timeout_ms` bounds each call, and `ollama_keep_alive`
(default `"30m"`) controls how long Ollama keeps the model loaded after a call. `remote_host` is for the
`transformers-local` provider when its model lives behind a remote inference server.

### Scheduled maintenance

```bash
ccmem admin cron list --issues
ccmem admin cron list --history 10 --task summarize_pending
ccmem admin cron run daily_maintenance   # queue one task now
ccmem admin retrieval-check [--corpus <path>] [--k 1,3,5]
ccmem admin recall-report [--days N] [--top N] [--by-agent] [--json]
```

`admin cron run` accepts `daily_maintenance`, `summarize_pending`, `weekly_synthesis`, `security_audit`,
`contradiction_audit`, `cross_project_patterns`, `monthly_meta_synthesis`, `revalidation_audit` and `vec_backfill`.
`summarize_pending` is the one job that turns transcripts into memories; a manual run names the session it is for
(`ccmem admin cron run summarize_pending --session <id>`), and the payload comes from what the Stop hook recorded.
`list` takes `--issues`, `--history N --task <type>` and `--verbose`; a type that never takes a lease
(`summarize_pending`) reports its last run from the task rows themselves, not from an empty lease table. An unknown
subcommand is refused with exit 64 and a usage line rather than exiting 0 in silence.

`contradiction_audit` sends candidate pairs to the model in batches and spends at most
`contradiction.audit.max_llm_calls_per_week` calls (default 700) per week, retries and manual runs included; the next
run puts recently injected memories first and tracks which pairs it has already sent. A failed batch is retried once
on a later run and counted if it fails again. The fact-supersession resolver runs over the stored alerts either way.
The audit row `contradiction_audit_run` records failures and whether the pass stopped.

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

`retrieval-check` runs lexical retrieval against a corpus and reports recall and precision at the given cutoffs; it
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

### When something looks wrong

| Symptom | Command | What to look for |
|---|---|---|
| No memories are injected | `ccmem admin diagnose` | the mode (`off`/`shadow` inject nothing), hook reach per agent, `migration pending` |
| Memory is read-only or off after an update | `ccmem admin diagnose`, `ccmem admin daemon status` | `migration pending` or `schema STALE`. See [Database upgrades](#database-upgrades) for when hooks can still inject and how to finish the upgrade. |
| New memories stop appearing | `ccmem admin daemon status` | `memory extraction last_success`, `failed_24h`, `last_error`, `newest extracted memory` |
| Saving a memory reports an error involving `memories_fts`, the full-text search index | `ccmem admin diagnose` | `FTS triggers: repair-needed` means the triggers that keep the index in sync need attention. See [Database upgrades](#database-upgrades) for how to stop the daemon and run `ccmem admin migrate` to repair recognized FTS artifacts. Ask a maintainer if the diagnosis lists unrecognized triggers. |
| SQLite reports a `CHECK constraint failed` error on `memory_feedback.injection_source` or `tasks.status` | `ccmem admin diagnose --migrations` | A `known_legacy` verdict identifies a candidate for [legacy schema repair](#repair-known-legacy-check-constraints). For a `mismatch` verdict, ask a maintainer. If a migration is pending, run the shape check again after upgrading. |
| The daemon runs old code | `ccmem admin daemon status` | `code/schema STALE: code-changed` → `ccmem admin daemon restart` |
| Background LLM calls fail or wait | `ccmem admin llm status` | `exhausted=…`, a pending `proposal` (`ccmem admin llm approve` / `reject`) |
| A scheduled job never runs again | `ccmem admin cron list --issues` | a lease left `failed`/`running`; `ccmem admin cron run <task>` queues one now |
| The database keeps growing | `ccmem admin db-stats` (read-only); `ccmem admin tasks-prune --failed-days 30 --success-days 90` | which table holds the bytes, the WAL size, and the `audit_log top actions` line: an action with millions of rows that `retention.audit.actions` does not list; the prune preview's counts (add `--apply`). The daemon prunes both nightly, a bounded amount per run |
| Injected memories look useless | `ccmem admin recall-report` | the top injected ids and their share of slots, never-injected count, and the headline: injected memories the extraction judged never used (or "too little extraction data"), next to never-referenced-verbatim (a lower bound) |
| Retrieval quality is in doubt | `ccmem admin diagnose --retrieval` | lexical share and candidate ratio; the `shadow OR` line: how often FTS "or" mode would add candidates or change the top-k, and what its df scan costs (off by default: set `retrieval.fts.shadow_or: true` to measure it on every prompt while mode is "and", ids and timings only; it costs the prompt hook p50 132 ms. The 2026-12-02 offline evaluation kept "and"). Under "and" the lexical line reporting that the FTS term rarely or never contributes is expected, not a fault |

## Codex CLI, OMP and pi

Claude Code uses the plugin. Codex, OMP and pi are wired in with an explicit install command; the data root stays `~/.claude/ccmem/` (or `CCMEM_DATA_ROOT`).

The installer uses `CCMEM_INSTALL_NODE_PATH` when it names an existing binary. Otherwise it looks for a usable
stable Node path before falling back to the Node that runs `ccmem install`. If an upgrade removes the recorded path,
`ccmem admin diagnose` reports the affected agent so you can reinstall its hooks.

### Codex

```bash
ccmem install codex
ccmem uninstall codex
```

- `install` writes `${CODEX_HOME:-~/.codex}/hooks.json` (never `config.toml`), backs up an existing file to `hooks.json.bak.<ms>`, and records what it added in `<dataRoot>/installs/codex.json`. It refuses when `config.toml` defines `[hooks]`.
- Then open Codex and approve the three ccmem hooks (SessionStart, UserPromptSubmit, Stop) with `/hooks`. ccmem never bypasses Codex's hook trust. Non-interactive `codex exec` cannot approve hooks and silently skips unapproved ones, so approve them once in an interactive Codex session first. Per Codex's source (ccmem code cannot show this), approval is needed again whenever the hook definitions change (for example after a reinstall with a different `node`).
- `uninstall` restores the backup or strips exactly what install added. Removing an entry can shift hook indices and revoke trust of user hooks added after ccmem in the same event. Per Codex's source, trust records stay in `config.toml`. If the file was damaged or edited by hand, uninstall leaves a `hooks.json.bak.<ms>` of those bytes.

### OMP

```bash
ccmem install omp
ccmem uninstall omp
```

- `install` writes `<agent dir>/extensions/ccmem.ts` and records it in `<dataRoot>/installs/omp.json`. The agent dir is `CCMEM_OMP_AGENT_DIR`, else OMP's own rules (a named `OMP_PROFILE`/`PI_PROFILE`, else `PI_CODING_AGENT_DIR`, else `~/<PI_CONFIG_DIR|.omp>/agent`). Install prints the path it used. A previous `ccmem.ts` is backed up as `ccmem.ts.bak.<ms>` next to it, and uninstall can leave another `.bak` if the loader was hand-edited.
- Per prompt, the extension returns prompt-submit's context to OMP as a hidden message. That context is non-empty only with `injection.inline_bounded` on or `injection.file_based` off; with the defaults ccmem only rewrites the `.ccmem/` context file, as before.

### pi

```bash
ccmem install pi
ccmem uninstall pi
```

- `install` writes `<agent dir>/extensions/ccmem.ts` and records it in `<dataRoot>/installs/pi.json`. The agent dir is `CCMEM_PI_AGENT_DIR`, else `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. Backups and uninstall work as for OMP. Install refuses when that directory is also OMP's, by OMP's install record or its resolved directory (OMP honours `PI_CODING_AGENT_DIR` too, and both loaders are `extensions/ccmem.ts`); `ccmem install omp` likewise refuses where pi is installed or where `CCMEM_PI_AGENT_DIR` points.
- Restart the ccmem daemon (`ccmem admin daemon restart`) before the first `ccmem install pi`: an older daemon does not know pi's transcript format.
- The read instruction is sent once per session (a marker entry keeps `/reload` from repeating it); a prompt runs prompt-submit; a settled run hands the session file to the learner. Print- and json-mode runs are skipped. pi itself puts no timeout on extension handlers; ccmem kills its own hook after 5 s, which bounds every pi handler, `agent_settled` included.
- pi sessions are recorded as `pi` in `session_context.agent`, `recent_injections.agent`, `memory_feedback.agent`, `memories.origin_agent` and the metrics line. Schema 24 admits `'pi'` in the three constrained columns: after upgrading, run `ccmem admin daemon stop && ccmem admin migrate` (hooks do nothing until then); rows written before it keep NULL.
- `ccmem admin diagnose` counts the last 24 h of OMP and pi sessions on disk against the sessions ccmem's hooks saw. The count includes print (and pi json) runs, which ccmem skips on purpose and the session file does not mark, so "0 seen" after a day of scripted runs is expected.

### Injection

Session start injects one short instruction to read a per-session file, `.ccmem/context-<hash of session id>.md` (the first 16 hex digits of the SHA-256 of the session id). That file holds the stable rules and the retrieved memories, bounded (stable section 4096 bytes, of which 2048 for the project share; whole file 12288 bytes). This applies to Claude Code too.

### Background LLM backend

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

- When a backend reaches its usage limit, ccmem proposes a switch and shows a notice in the context file and at
  session start. A quota-driven switch requires `ccmem admin llm approve`. The daemon returns to its preferred backend
  after the reset time. A short HTTP 429 response is handled as a rate limit.
- If the preferred backend repeatedly fails for reasons other than quota, the daemon can temporarily switch to an
  available backend in `llm.backend_order` and retry the preferred one later. `ccmem admin llm status` shows that
  failover. Set `llm.failover_on_unhealthy` to `false` to disable it.
- `ccmem admin llm approve` refuses (exit 77) when stdin is not a terminal, so an agent's shell call cannot approve a possibly paid backend; pass `--yes` to approve from a script. Approving also runs at once the queued tasks that were waiting for the exhausted backend's reset.
- After changing `llm.backend`, re-run `ccmem admin daemon install`; until then `daemon status` reports PATH as `benign_changed`.
- Known gap: the Codex summarizer still loads `$CODEX_HOME/AGENTS.md`.

### Notes

- Summarized output is never silently truncated: an over-long result is rewritten by the refiner or rejected with an audit row (`summarize_refine_rejected`, `monthly_meta_refine_rejected`, `weekly_synthesis_refine_rejected`, `contradiction_merge_refine_rejected`).
- `ccmem list` and `ccmem show` display each memory's `origin_agent`. `ccmem export` does not include it (Orca's export schema is strict).

## Daemon management

The daemon is optional.

- Tier 1 and Tier 1.5 behavior still work without it.
- Tier 2 behavior depends on it.

Install and manage the daemon with:

```bash
ccmem admin daemon install
ccmem admin daemon status
ccmem admin daemon restart
ccmem admin daemon stop
ccmem admin daemon uninstall
ccmem admin daemon rotate-log [--keep-bytes N]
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

`rotate-log` copies the last 5 MiB (default) of `daemon.err.log` to
`<path>.<epoch-ms>.tail` and then truncates the live file in place, so launchd's
open descriptor keeps writing to the same file. Install prints a one-line
notice when the log is over 10 MiB; it never rotates automatically.

`ccmem admin daemon status` may show `running=none`. That is normal when the daemon is alive but currently idle.

## Database upgrades

On a fresh install, ccmem initializes its empty database. After updating an
existing install, run `ccmem admin migrate` when ccmem reports a pending schema
upgrade. Stop any running daemon with `ccmem admin daemon stop`, then run the
upgrade once from a terminal. It verifies and saves a full pre-upgrade snapshot
as `global.db.bak.<epoch-ms>` before applying the migrations. Large stores can
take time to back up. Start the daemon again after the upgrade. Existing backup
retention policy still applies during daily maintenance. The same command can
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

### Repair known legacy CHECK constraints

Run `ccmem admin diagnose --migrations` to check both tables. On schema version 24,
`admin repair-legacy-schema` can rebuild a table that the diagnosis identifies as
`known_legacy`. It enables future `summarize_pending` judgment writes in
`memory_feedback` and future `skipped` statuses in `tasks`. The repair preserves
existing rows, including historical `failed` tasks and their error excerpts.
`admin migrate` leaves these legacy CHECK constraints in place. If a migration is
pending, finish the upgrade before checking the table shapes again.

Preview the table you want to repair. Repeat `--table` to include the other table.
The preview shows both shape verdicts, the selected changes, counts, ID sequences,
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
