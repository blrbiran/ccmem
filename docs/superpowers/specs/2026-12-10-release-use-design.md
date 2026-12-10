# ccmem release use: switching a deployment and rolling it back

Issue #644 round eleven (master spec 2026-12-07 §9.16.D, S11-2b) · 2026-12-10 · Orca session `c6ce913e`

`admin release build` snapshots the runnable tree. This document is the second half: `release use` switches ccmem to a
snapshot, and `release rollback` restores the previous deployment. It rewrites installed state, so its defaults are the
real paths and every path is environment-redirectable (Rule 17); the criteria use only redirected temp paths and a fake
`launchctl`, and no criterion touches the live daemon.

## What a switch consists of

ccmem is installed in three places, and all three must agree:

| surface | path (default) | env override |
|---|---|---|
| Claude Code plugin | `~/.claude/plugins/ccmem` (symlink) | `CCMEM_PLUGIN_LINK` |
| CLI | `/usr/local/bin/ccmem` (symlink to `bin/ccmem`) | `CCMEM_BIN_LINK` |
| daemon | `~/Library/LaunchAgents/com.ccmem.daemon.plist` (ProgramArguments names the daemon's `main.mjs`) | `CCMEM_LAUNCHAGENT_DIR`, `CCMEM_LAUNCHCTL_BIN` (already exist) |

A switch, in order:

1. **Verify the release before any change**: `build-info.json` exists and matches its id, every manifest entry
   re-hashes, and `<release>/scripts/daemon/main.mjs` exists. A mismatch refuses with `release-invalid` and writes
   nothing.
2. **Record the previous deployment** in `<dataRoot>/release-state.json` (0600): each link's path and current target
   (null when absent) and the plist backup path. The state file is written before the first mutation, so a crash after
   it still leaves a rollback target.
3. **Back up the plist** to `<dataRoot>/release-backups/<ms>.plist`.
4. **Rewrite the plist**: replace exactly the one `<string>…/scripts/daemon/main.mjs</string>` with the release's
   daemon main. Zero or more than one match refuses (`release-plist-ambiguous`) and restores nothing (nothing was
   changed yet, because the rewrite is the first mutation after the backup).
5. **Switch the two symlinks atomically**: create a sibling `.<name>.tmp-<uuid>` symlink and `rename` it over the
   link, so no reader sees a missing link. A link path that does not exist is created.
6. **`--restart` only**: `launchctl bootout gui/<uid> <plist>` (ignoring "not loaded") then
   `launchctl bootstrap gui/<uid> <plist>`, through `CCMEM_LAUNCHCTL_BIN`. A bootstrap failure restores the previous
   plist and loads that one before rethrowing, so a failed switch does not leave the daemon down on the new plist.
   Without the flag nothing is restarted and the command prints the exact two commands. `release use` never calls the
   daemon CLI's `restart`: that path re-renders the plist from the current checkout and would undo the switch.
   `kickstart -k` is not enough: launchd restarts the job with the arguments it already loaded, which is the old daemon.

`release rollback` restores the state recorded by the last `use`: the two links return to their recorded targets (or
are removed if they did not exist) and the plist is restored from its backup; `--restart` behaves as above. Rollback
refuses when there is no recorded previous state (`release-no-previous`).

## Invariants and criteria

- A switch is all-or-nothing at the state-file level: a failure before step 4 leaves the installed surfaces untouched;
  a failure in step 5 restores the already-rewritten plist before rethrowing.
- The current release is never deleted by a switch; rollback points at a previous recorded deployment, not a guess.
- A→B→A drill (temp dirs, fake `launchctl`): build A, build B with a marker file, `use B --restart`, assert the plugin
  link, the bin link and the plist all name B and the fake launchctl saw `bootout` then `bootstrap` naming the plist;
  `rollback --restart`, assert all three name A again and the launchctl sequence repeats. Mutation: skip the plist
  rewrite → the drill's plist assertion is red; skip the state write → rollback refuses, red.
- A stale `release use` after someone else switched: `release-state.json` holds the *current* previous, so a rollback
  goes to the deployment the state records, not to an older one. A concurrent switch is outside this design (ccmem's
  daemon lock is the system's single-writer mechanism and `release use` is a human action).
- No criterion reads or writes the real `~/.claude/plugins`, `/usr/local/bin` or `~/Library/LaunchAgents`.

## Not in this slice

- A resume of an interrupted `use`: the operations are individually idempotent (a re-run reads the current state and
  records it as previous), so a re-run is the recovery; a receipt for it adds no safety.
- Rebuilding `node_modules` inside a release (the dependency closure is `package-lock.json`; ccmem's core runs on node
  built-ins).
- A daemon restart that bypasses launchd (the daemon CLI's `start` path) — out of scope.