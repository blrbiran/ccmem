# ccmem agent rules

These rules apply to every task in this project unless explicitly overridden.
Bias: caution over speed on non-trivial work. Use judgment on trivial tasks.
This file is the single source of the rules for every agent host; `CLAUDE.md` only imports it.

## Rule 1 — Think Before Coding
State assumptions explicitly. If uncertain, ask rather than guess.
Present multiple interpretations when ambiguity exists.
Push back when a simpler approach exists.
Stop when confused. Name what's unclear.

## Rule 2 — Simplicity First
Minimum code that solves the problem. Nothing speculative.
No features beyond what was asked. No abstractions for single-use code.
Test: would a senior engineer say this is overcomplicated? If yes, simplify.

## Rule 3 — Surgical Changes
Touch only what you must. Clean up only your own mess.
Don't "improve" adjacent code, comments, or formatting.
Don't refactor what isn't broken. Match existing style.

## Rule 4 — Goal-Driven Execution
Define success criteria. Loop until verified.
Don't follow steps. Define success and iterate.
Strong success criteria let you loop independently.

## Rule 5 — Use the model only for judgment calls
Use me for: classification, drafting, summarization, extraction.
Do NOT use me for: routing, retries, deterministic transforms.
If code can answer, code answers.

## Rule 6 — Context thresholds are checkpoint triggers
The thresholds (T1 and T2) are the person's, not this repository's: `~/.orca/dev/level.json` (or `$ORCA_DEV_DIR/level.json`), with the defaults in Orca's `src/level/config.ts`. Do not copy the numbers here. When Orca is installed, `.claude/settings.json` runs Orca's level hook; at each threshold write the checkpoint it asks for (it lands in this repository's `.git/orca/checkpoints/`, never in a commit); past T2, also tell the person once. Then keep working: start a new session only when the person asks or when you can no longer describe the current state (Rule 10).

**The unit is context-window occupancy, not cumulative tokens consumed.** The two differ by orders of magnitude, and a sister repository misread them (reading cumulative spend, it wrongly declared a session over budget).

**Cumulative spend is a different number**: copy only what the tool reports; if it is unavailable, say so.

## Rule 7 — Surface conflicts, don't average them
If two patterns contradict, pick one (more recent / more tested).
Explain why. Flag the other for cleanup.
Don't blend conflicting patterns.

## Rule 8 — Read before you write
Before adding code, read exports, immediate callers, shared utilities.
"Looks orthogonal" is dangerous. If unsure why code is structured a way, ask.

## Rule 9 — Tests verify intent, not just behavior
Tests must encode WHY behavior matters, not just WHAT it does.
A test that can't fail when business logic changes is wrong.

## Rule 10 — Checkpoint after every significant step
Summarize what was done, what's verified, what's left.
Don't continue from a state you can't describe back.
If you lose track, stop and restate.

## Rule 11 — Match the codebase's conventions, even if you disagree
Conformance > taste inside the codebase.
If you genuinely think a convention is harmful, surface it. Don't fork silently.

## Rule 12 — Fail loud
"Completed" is wrong if anything was skipped silently.
"Tests pass" is wrong if any were skipped.
Default to surfacing uncertainty, not hiding it.

---

# Rule 13 — User data (specific to this repository, highest priority)

**ccmem is the only component in this toolchain that writes the user's global data.** None of the twelve general rules above mention it, yet it is this repository's largest risk surface.

**Where the data lives** (all outside the repository; `git checkout` cannot restore it):

| Path | What it is |
|---|---|
| `~/.claude/ccmem/global.db` | **All memories.** Measured scale: close to ten thousand rows, 150MB+ |
| `~/.claude/ccmem/*.db-wal` / `*.db-shm` | SQLite write-ahead log: **deleting it deletes data** |
| `~/.claude/ccmem/config.json` | Runtime configuration |
| `~/.claude/ccmem/*.jsonl` | Metrics and probe output |
| `${CODEX_HOME:-~/.codex}/hooks.json` | Written by `ccmem install codex` (atomic replace, never a half-written file). It first backs up to `hooks.json.bak.<ms>`, then writes the manifest, then this file. Residue: if writing this file fails, the manifest and `.bak` remain and the error points to `ccmem uninstall codex` to restore; after a successful `uninstall`, a corrupted or hand-edited file also leaves a `.bak` (the bytes before the corruption or hand edit) |
| `<agent dir>/extensions/ccmem.ts` (default `~/.omp/agent/`) | Written by `ccmem install omp` (atomic replace). Same order: back up to `ccmem.ts.bak.<ms>` (next to the loader; OMP's `*.ts` scan does not pick it up), then the manifest, then this file. Same residue: a failed write leaves the manifest and `.bak` and points to `ccmem uninstall omp`; `uninstall` leaves another `.bak` when the loader was hand-edited |
| `<agent dir>/extensions/ccmem.ts` (default `~/.pi/agent/`, redirected by `CCMEM_PI_AGENT_DIR`) | Written by `ccmem install pi` (atomic replace); backup, manifest and residue rules are identical to the OMP row (same `scripts/lib/install/extension-loader.mjs`). When it would collide with OMP on the same `extensions/ccmem.ts` (the other side's install-manifest `target`, or the other side's resolved directory; both honor `PI_CODING_AGENT_DIR`), install refuses and writes nothing; `install omp` refuses the reverse case too (the pi side only trusts its manifest and an explicit `CCMEM_PI_AGENT_DIR`) |
| `<dataRoot>/current`, `<dataRoot>/previous` (symlinks) | #686: every installed surface routes through `current`. Any install creates `current` when absent (pointing at the code tree it runs from); `admin release use`/`rollback` change only these two links, each by an atomic rename of a temp link (the temp link is removed when the rename fails). Residue: a crash between the two renames leaves `previous` and `current` naming the same tree, and `rollback` then refuses |
| `~/.claude/plugins/ccmem` and the CLI link (`CCMEM_PLUGIN_LINK` / `CCMEM_BIN_LINK` / `--bin-link`) | Written by `ccmem install claude` (temp link + rename), each link after its own checks (spec 2026-12-21 D3). Default CLI link: the first `ccmem` on PATH when it is a symlink; with no `ccmem` on PATH, the first writable of `/usr/local/bin`, `~/.local/bin` on PATH, else `/usr/local/bin/ccmem`. A link that ends at a launcher following `current` is left alone; one whose directory is not writable is reported with the `sudo ln -sfn` command while the other link is still written. Under test mode only explicitly redirected links are accepted |
| `<claude dir>/settings.json`, `<claude dir>/plugins/known_marketplaces.json` (`<claude dir>` = two levels above the plugin link, so `CCMEM_PLUGIN_LINK` redirects them) | Written by `ccmem install claude` only when an entry named `ccmem` is a `directory` marketplace whose directory no longer exists: that entry (and, in `settings.json`, the `enabledPlugins` keys `*@ccmem`) is removed; each file is first backed up to `<file>.bak.<ms>`, then replaced atomically (existing mode kept). A live or remote `ccmem` marketplace and every other key are left alone. `admin release status` only reads them. Residue: a failure after the backup leaves the `.bak` and the unchanged file |
| `<dataRoot>/daemon-migration.json` (redirected by `CCMEM_DATA_ROOT`) | Written `0600` (temp + rename) by the daemon start when the store has pending migrations: `running` before `openDb({ migrate: true })`, removed on success, `failed` with the error when the migration itself failed (spec 2026-12-20-daemon-applies-migrations §3.3). Cleared by new code, `ccmem admin daemon restart` / `install`, or a successful `admin migrate`. Residue: a crash leaves a `running` record that every reader treats as absent (other host, dead pid or older than an hour), and a `.tmp` beside it if the crash hit the write |
| `<dataRoot>/installs/{codex,omp,pi}.json` | Install manifests for the three rows above (`uninstall` relies on them), **written before the target file**. Residue: when the target write fails the manifest stays (precisely so `uninstall` can restore). When the target file no longer exists, `uninstall` **silently** deletes the manifest and returns "unchanged" (for OMP with a backup, it restores the backup) |
| `~/.claude/ccmem-eval/<bundle>/` (redirected by `CCMEM_EVAL_DIR`) | Written by `scripts/analysis/eval-corpus.mjs`, run only explicitly by a human: a read-only `VACUUM INTO` copy of the production database as `snapshot.db`, `config.json` with credential keys removed, real prompts in `cases.jsonl`, plus `replay.jsonl`, `labels.jsonl` and `report.json`; `build --group orca-run` also scans `~/.orca/control/**` JSON read-only (redirected by `--orca-root`) for confirmed task goals and targetRepo, and never writes `~/.orca`. Also reachable as `ccmem eval build|replay|judge|report --name` (same implementation). Directories `0700`, new files `0600`; **never writes `~/.claude/ccmem/**`**. Residue: a build that fails midway leaves a half bundle directory (building the same name again refuses because `snapshot.db` exists; use another name or delete it by hand) |
| `~/.claude/ccmem-eval/<bundle>/` (redirected by `CCMEM_EVAL_DIR`), history bundles | Written by `scripts/analysis/history-eval.mjs`, run only explicitly by a human: `source.db` (read-only `VACUUM INTO` copy), `work.db` (the copy the replay may change), credential-free `config.json`, real prompts in `candidates*.jsonl` and `cases.jsonl`, `replay.<arm>.jsonl`, `judge*.jsonl`. `freeze` reads the store and `~/.claude/projects` read-only and skips files that exist; `build` overwrites `work.db`, `cases.jsonl` and `manifest.json`. Directories `0700`, files `0600`; never writes `~/.claude/ccmem/**`. Residue: a killed run may leave `<os.tmpdir>/ccmem-history-*` |
| `<dataRoot>/eval-rejected.jsonl` | Only with `eval.record_rejected: true` (default false): the daemon appends the full text of memories the extraction refused (`0600`, never rotated or pruned; delete it by hand). A failed write is reported on stderr and changes nothing else |
| `<os.tmpdir>/ccmem-orca-eval-*` (redirected by `TMPDIR`) | Explicit synthetic Orca replay (`scripts/analysis/eval-corpus/orca-consumer.mjs`) streams a verified snapshot DB and a caller-supplied evaluator into one private `0700` directory as `0600` files before opening the copy read-only. It prints a versioned stdout result only after worker success and cleanup, and never writes the bundle, the original artifact, or ccmem data. Residue: abrupt termination may leave that private directory; no completed output or input rewrite. |

## Iron rules

1. **Back up before running any command that writes `~/.claude/ccmem/**`.**
   `global.db` already has several `.bak.<epoch>` files next to it: **use that naming; do not invent a new one**.
2. **Never write to the production database during development.** To try a schema migration, run a daemon job, or try `forget`/`prune`, **first copy the db to a temporary path** and run against the copy.
3. **Schema migrations are irreversible.** Before migration code runs against the production database you must:
   (a) back up, (b) run it successfully on a copy, (c) **write down how to roll back**. If you cannot write the rollback steps, **do not run it; find a human**.
4. **The daemon is resident in the background**: after changing `scripts/daemon/**`, **the old process still runs the old code**.
   Before verifying, run `ccmem admin daemon status` and restart if needed, **or you are verifying the previous version**.
5. **Hooks run on every session and every prompt** (`SessionStart` / `UserPromptSubmit` / `Stop`, 2–5s timeouts).
   Changing `hooks/**` or `scripts/handlers/**` **affects every interaction**:
   **one uncaught exception or one timeout affects every session the user has, not just this repository.**
6. **`install`/`uninstall` are triggered only explicitly by a human; development and criteria never run them against the real `~/.codex`, `~/.omp` or `~/.pi`.**
   Criteria always point `CODEX_HOME`/`CCMEM_OMP_AGENT_DIR`/`CCMEM_PI_AGENT_DIR`/`CCMEM_DATA_ROOT` at temporary directories. Create new directories `0700` and files `0600`; keep the mode of existing files.
7. **Delete memories only through `forget` / the quarantine flow; never a direct `DELETE`.**
   Memories carry a state machine (`trust_score`, `decay_status`, `quarantined_at` and more); bypassing it leaves inconsistent rows.

## Evidence discipline (same as the sister repositories)

- **Never filter a verification run** (a pipeline swallows the exit status); redirect to a file and read it back in full.
- **Report cost, elapsed time and counts only as numbers the tool gives. If unavailable, say so; never estimate.**
- **Pushing needs individual human authorization.**
- **Merging and cleanup follow Orca's Tier 0 gate** (human ruling 2026-10-18, Orca session `1710772d`; Orca `AGENTS.md` Rule 15): agents may run `git merge --ff-only` into `main`, `git branch -d` (merged branches only) and `git worktree remove` (without force) directly; forced forms (`branch -D`, `worktree remove --force`, `worktree prune`, a non-fast-forward merge into `main`) still need individual authorization every time.
