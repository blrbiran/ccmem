# One stable route: install through `<dataRoot>/current` (#686, #695 path convergence)

Issues #686 (release use switches 3 of 6 surfaces) and #695 (hard-coded data-root paths) · 2026-12-18 · Orca session
batch 2026-12-18, base `29d623c`. Supersedes the switching mechanism of `2026-12-10-release-use-design.md` and the
route inspection of `2026-12-12-release-inspection-design.md`/`2026-12-13-release-route-inspection-design.md`; the
publication rules of `2026-12-11-release-publication-design.md` stay.

## Problem

Six consumers hard-code the code location they were installed from: the Claude plugin link, the CLI link on PATH, the
launchd plist, three Codex hook commands, and the OMP and Pi loaders. Today every one of them names the dev checkout,
so `git pull` instantly runs new code against the production store (root of #593/#581). `release use` tries to rewrite
these consumers one by one; it covers three, its state machine (receipts, plist backups, `.next`, retry rules) grew
with every review, and it still cannot be atomic across six files owned by four programs.

## Design

Replace per-surface rewriting with one indirection that ccmem owns:

```
<dataRoot>/current  ->  <dataRoot>/releases/<id>     (release mode)
                    ->  <checkout>                   (dev mode)
<dataRoot>/previous ->  the target current had before the last switch
```

1. **Install writes `current`, never a code root.** Every installer writes paths under `<dataRoot>/current`:
   - `ccmem install claude` (new): plugin link `~/.claude/plugins/ccmem -> <current>` and CLI link
     `<bin> -> <current>/bin/ccmem` (`CCMEM_PLUGIN_LINK`, `CCMEM_BIN_LINK`/`--bin-link`; default `/usr/local/bin/ccmem`).
   - `ccmem install codex|omp|pi`: hook commands / loader imports use `<current>/scripts/hook.mjs` and
     `<current>/integrations/<agent>/...`.
   - `ccmem admin daemon install` (and the container fallback / detached start): ProgramArguments name
     `<current>/scripts/daemon/main.mjs`.
   Each installer first ensures `current` exists: if absent it is created pointing at the running code's root
   (`realpath` of this checkout or release); if present it is left alone; if it exists and is not a symlink, install
   refuses. So a first install from a checkout is dev mode, exactly today's behavior.
2. **A switch is one atomic rename.** `release use <id>`: verify the release (existing manifest re-hash, now also
   requiring `integrations/`), take the release lock, write `previous -> <old current target>` (temp symlink + rename),
   then `current -> <release dir>` (temp symlink + rename). `release rollback` swaps `current` back to `previous` and
   `previous` to the old current (a toggle). No surface file is opened.
3. **Reload and verify the loaded code.** The plist does not change, so `--restart` is
   `launchctl kickstart -k gui/<uid>/com.ccmem.daemon` (falling back to `bootstrap` when the job is not loaded), then the
   CLI polls `config_kv.daemon_startup_code_stamp` until its `root` equals `realpath(current)` with `set_at` after the
   swap (bounded wait, `CCMEM_RELEASE_VERIFY_TIMEOUT_MS`, default 30 s). Without `--restart` the daemon converges by
   itself (point 4); the command says so.
4. **The daemon notices a switch.** Node resolves the main module and its imports to real paths, so a running daemon
   keeps executing the tree it started from even after `current` moves (good: no mixed versions inside one process).
   The startup code stamp gains `root` (the realpath it loaded) and `via_current` (its argv entry is under
   `<dataRoot>/current`). The #581 self-restart check compares against `realpath(current)` when `via_current`, and
   restarts without the code-settle wait when only the root changed (a rename is atomic; there is nothing to settle).
   A daemon not launched via `current` keeps today's rule (its own root's stamp), so a legacy plist pointing at a
   checkout can never restart-loop because `current` points elsewhere. `admin daemon status` uses the same rule, so
   `code_stale` is true while a swapped-away daemon still runs.
5. **`release status` replaces `release inspect`.** Read-only: current target (release id or dev path), previous, each
   surface's route (`through-current` / `direct:<path>` / `absent` / `unreadable`), the `ccmem` first on PATH, and the
   daemon's loaded root versus current. The surface list is defined once (`scripts/lib/install/surfaces.mjs`) and is
   used by both status and the installers' expected values. This is also the dry run for migration: it lists exactly
   which surfaces a re-install would change.

## Invariants

- I1 Every surface written by install resolves through `<dataRoot>/current`; no installer writes a code root.
- I2 A switch changes exactly one directory entry (`current`) with `rename(2)`; any reader resolves either the old or the
  new target completely. Each process resolves `current` once at start (realpath), so one *process* never mixes two
  trees. A long-lived host (an OMP/Pi session, a Claude session, the daemon's warm hook service) may drive hook
  processes of a newer tree until it restarts; this is already true in dev mode today, and the hook argv/stdin contract
  and hook socket protocol must stay compatible across adjacent releases (review finding 4, weakened rather than
  re-plumbed).
- I3 The rollback target is recorded (`previous`) before `current` moves. Crash between the two renames: `previous`
  equals the unchanged `current`; nothing switched.
- I4 `use --restart` reports success only after the daemon's recorded startup root equals `realpath(current)`;
  otherwise it exits 1 naming the state (disk on B, daemon unconfirmed) and the exact rollback command. It does not
  auto-roll back: a slow start (e.g. a migration) must not be undone by a timeout.
- I5 Dev mode keeps working: `current -> checkout` means a pull changes code as before, and the daemon's existing
  settle-then-restart rule applies.
- I6 Migration is explicit and idempotent: nothing rewrites a surface except a human-run install. Re-running an install
  whose surface already routes through current changes nothing.
- I8 Under `CCMEM_TEST_MODE=1`, `install claude` and `release use/rollback` refuse the real plugin, bin and
  LaunchAgents paths (existing guard, extended to the new writer).
- I7 Release trees are immutable after publication and never deleted by use/rollback, so the tree a running process
  loaded stays on disk.

## Migration (human, once)

`ccmem admin release status` shows which surfaces are `direct:`. Then, from the checkout:
`ccmem install claude` (bin link needs `sudo ln -sfn <current>/bin/ccmem /usr/local/bin/ccmem` if the parent is not
writable; install refuses before writing and prints that command), `ccmem uninstall codex && ccmem install codex`
(the hook command changes, so Codex asks for `/hooks` approval once more; later switches never change it again), same
uninstall/install for omp and pi, `ccmem admin daemon install`. Re-run `release status`: all `through-current`.

## Failure states and residue

| step | failure | state left | residue |
|---|---|---|---|
| verify release | mismatch / missing `integrations/` | unchanged | none |
| lock | another switch holds it (live pid) | unchanged | none; a dead holder's lock is taken over |
| write `previous` | rename fails | unchanged | `<dataRoot>/.previous.tmp-*` removed best-effort |
| write `current` | rename fails | `previous` == current (I3) | temp link removed best-effort |
| reload | launchctl fails | disk on B | exit 1, prints `kickstart`/`rollback` commands |
| verify | timeout | disk on B, daemon unknown | exit 1, same |
| install claude | bin parent not writable | nothing written | prints `sudo ln -sfn` and `--bin-link` |
| ensure current | `current` exists and is not a symlink | refuse | none |

Legacy v1 files (`release-state.json`, `release-state.json.next`, `release-backups/`) are no longer written or read
for switching; `use`/`rollback` refuse while `release-state.json.next` exists (an interrupted v1 switch may have left a
surface half-rewritten; a human re-runs install, then removes it), and `status` lists all three as legacy residue.

## Not changed / limits

- The data root does not move (#695). The tester's target `~/.ccmem` collides with the per-project context dir
  `<cwd>/.ccmem` when cwd is `$HOME` (verified: `~/.ccmem/context-*.md` exists on this machine). #695 here only
  converges every hard-coded `~/.claude/ccmem` onto `scripts/lib/paths.mjs` (`defaultDataRoot(home)`, `getEvalDir()`),
  so a future move is one edit plus a migration verb.
- `node_modules` is still not bundled: a release can run the `ollama` and `claude` paths; the optional `openai` /
  `transformers-local` embedding SDKs are not resolvable from a release tree (unchanged from #685).
- The Claude marketplace entries in `~/.claude/settings.json` are Claude Code's state, not written by ccmem; status does
  not read them.
- Runtime exclusion of old writers (#656) is out of scope: a swap plus verified reload proves which code the daemon
  loaded, not that no stale hook process is mid-write.

## Criteria (isolated HOME / data root, fake launchctl)

C1 install claude/codex/omp/pi and daemon install in a fresh data root create `current -> repo` and write only
`<current>/...` paths. C2 `use B` changes `current` and `previous` only (all surface bytes identical before/after);
every surface resolves into B. C3 `rollback` returns to A; second rollback toggles to B. C4 crash between the renames
(injected) leaves `current` unchanged. C5 `--restart` with a fake launchctl that records a matching startup stamp exits
0; one that does not exits 1 with disk on B. C6 a release without `integrations/` is refused before any write. C7 the
daemon restart decision fires on root change without settle when `via_current`, never when not. C8 `rg '\.claude.*ccmem'
scripts` finds only `paths.mjs` (and the eval default in the same file).

## Independent review disposition (2026-12-18, fresh general-purpose reviewer, read-only)

1. Blocker — migrations. Accepted. `use`/`rollback` read `schema_meta` (read-only) and the target's
   `scripts/migrations`: a target *behind* the store is refused (`release-schema-ahead`); a target *ahead* switches the
   disk but `--restart` is refused before any change (`release-migration-pending`), and the command prints
   `ccmem admin migrate` (which now runs the target's code via current); after it the daemon's schema self-restart moves
   it onto the target. The self-restart migration gate reads the live root's migrations, not its own.
2. Major — bin link default. Accepted. Default bin link = `CCMEM_BIN_LINK`/`--bin-link`, else the first `ccmem` on PATH
   when it is a symlink (e.g. the nvm npm-link, user-writable), else `/usr/local/bin/ccmem`. Status reports the first
   `ccmem` on PATH and whether it routes through current.
3. Major — realpath. Accepted (was the intent): one `getCurrentLink()` in `paths.mjs`; plist args, fallback wrapper,
   detached spawn, missing-program checks and the codex/omp/pi sources all use it. Criterion C1 checks the bytes
   contain `/current/` when install runs from a release reached via current.
4. Major — I2 for long-lived hosts. Accepted as a weakened invariant (see I2).
5. Major — manifest churn. Accepted: when ccmem still owns the bytes (loader equals manifest content; codex groups
   equal the manifest entries), install rewrites in place, keeps the original backup/`createdFile`, and updates the
   manifest. Migration is then `ccmem install <agent>`; Codex still asks for `/hooks` approval once.
6. Major — rollback edge. Accepted: `use` of the release `current` already resolves to is a no-op (`previous` kept;
   `--restart` allowed). `rollback` refuses `release-no-previous` when `previous` is missing, dangling or resolves to
   the same tree as `current`.
7. Minor — self-restart edges. Accepted: unresolvable `current` → no restart, reason `current-unresolvable`. Root
   change skips the settle wait; the stamp walk is skipped while the live root is an immutable release. Crash-guard:
   self-restarts count as starts (unchanged rule); documented.
8. Minor — verify. Accepted: success needs a stamp with `root == realpath(current)`, `set_at` after the swap, and a
   pid different from the pre-reload pid. "Loaded", not "healthy". Failure text points to `admin daemon status`,
   `admin daemon install` (a plist that predates the migration) and `release rollback --restart`.
9. Minor — test-mode. Accepted: under `CCMEM_TEST_MODE=1` with `CCMEM_DATA_ROOT` unset, ensure-current refuses.
10. Minor — C8 regex. Accepted: C8 is `rg "\.claude/ccmem|'\.claude', 'ccmem'" scripts` → only `paths.mjs`.
11. Minor — relative target. Accepted: `current -> releases/<id>` is relative; a checkout target stays absolute.
12. Minor — first install pin. Accepted: every installer prints the current target; creating `current` while a v1
    `release-state.json` exists is refused (the human chooses).
- Over-engineering: the release lock is dropped (each step is an atomic rename; a concurrent switch can only scramble
  `previous`, and switching is a human action). The `.next` refusal is dropped: the new switch never touches surfaces,
  so a half-rewritten v1 surface shows up as `direct:` in `release status`, which lists v1 files as legacy residue.
  The failure-table rows for lock and `.next` are superseded by this disposition.
- Unverified: whether Claude Code resolves `CLAUDE_PLUGIN_ROOT` to a real path at session start. Status and docs do not
  claim an immediate switch for Claude hooks; a new session is the boundary.

## Correction (2026-12-21, Orca coordinating session; spec 2026-12-21-path-launcher-follows-current-design.md)

The failure-table row "install claude | bin parent not writable | nothing written" and the all-before-any check are
superseded: `install claude` ensures `current`, then checks and writes each link on its own, reporting a link it cannot
write and exiting 1 after the rest; a CLI link that ends at a launcher following `current` is left alone. `ccmem
install` (no target) runs every planned install and names the failures. The rest of this spec stands.
