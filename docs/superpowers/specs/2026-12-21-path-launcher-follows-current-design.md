# The PATH launcher follows `current`; install never stops on one surface (#686)

Date: 2026-12-21. Session: Orca coordinating session (2026-12-21 round), base ccmem `main` at the subject line
`docs(handoff): note the 2026-12-20 sixth Orca round (no ccmem change)`. Status: rev2 (independent review folded in, §9).

## 1. Problem (observed, not hypothesised)

Both the dev machine and the tester's machine read, from `ccmem admin release status`:

```
bin   direct   /usr/local/bin/ccmem -> /Users/…/ccmem/bin/ccmem
not through current: plugin, bin -- run: ccmem install
```

(the tester's: `plugin, bin, plist, codex, omp, pi`). Neither has run `ccmem install` for days, because:

1. `/usr/local/bin` is root-owned (dev machine: `stat -f %Su /usr/local/bin` = `root`). Moving the link onto
   `<dataRoot>/current/bin/ccmem` needs `sudo`.
2. `installClaude` checks both links before writing either, so an unwritable bin parent also leaves the
   user-owned plugin link untouched.
3. `ccmem install` (no target) stops at the first failing install, and `claude` runs first, so `daemon`, `codex`,
   `omp` and `pi` never run either.

One root-owned link therefore keeps six surfaces on a checkout, and every future switch of a machine whose PATH link
was made by hand repeats the problem. The design question is not the install order; it is why the shell's `ccmem`
needs a root-owned link rewritten at all.

## 2. Design

**The PATH's `ccmem` means "the installed ccmem", which is whatever `current` names.** That is a property of the
launcher, not of the link that reaches it.

### D1. `bin/ccmem` follows `current` when it is reached through a symlink

After resolving its own real location (it already does, hop by hop), the launcher:

- if `$0` is a symlink (it was reached through a PATH link, an npm link, or `ORCA_CCMEM_BIN`), and
- `CCMEM_TEST_MODE` is not `1` unless `CCMEM_DATA_ROOT` is set (a test never execs the person's tree), and
- `<dataRoot>/current/bin/ccmem` is executable, where `<dataRoot>` is `${CCMEM_DATA_ROOT:-$HOME/.claude/ccmem}`, and
- the real path of `<dataRoot>/current` is not the launcher's own code root,

then `exec`s `<real current>/bin/ccmem "$@"` by its real path. Otherwise it runs its own `scripts/cli.mjs`, as today.

- **No loop**: the follow execs a real path, which is not a symlink, so the second launcher never follows.
- **Direct invocation runs that copy**: `./bin/ccmem`, `<release>/bin/ccmem` by path, and tests run exactly the tree
  named. Only "the ccmem on PATH" means "current".
- **Cost**: one `cd -P` and one `exec` of bash on the mismatched path, measured in §6 (no second node start).
- **One definition of the default data root**: bash cannot import `paths.mjs`, so the default is written twice
  (`defaultDataRoot()` and the launcher). A test runs the launcher with a temp `HOME` and no `CCMEM_DATA_ROOT` and
  asserts it follows `$HOME/.claude/ccmem/current`, and the launcher carries a comment naming `defaultDataRoot()`;
  changing one without the other is red.
- The launcher carries one marker line, `# ccmem-launcher: follows <dataRoot>/current when reached through a symlink`,
  which D2 reads. A launcher without it (any build before this change) never counts as following.

### D2. Status: a link to a following launcher routes through `current`

`readSurfaces` classifies the `bin` surface and the PATH's first `ccmem` as `through-current` (with
`via: 'launcher'`) when the path is a symlink whose chain ends (directly, not through `current`) at a regular file
that carries the D1 marker. Everything else is classified as today. `surfacesOutside`, `installTargets` and
`remedyLine` need no change: they already treat `through-current` as done.

Effect on the two machines: once the checkout has this launcher, the existing `/usr/local/bin/ccmem ->
<checkout>/bin/ccmem` link is `through-current`; no `sudo` is asked for, now or at any later switch.

### D3. `install claude` writes each link on its own

- A link that is already `through-current` (by D2 or by pointing inside `current`) is left alone (`unchanged`).
- Each link is checked and written independently; a bin link whose parent is not writable no longer blocks the plugin
  link. The failure is reported for that link only (`install-link-parent-not-writable:<dir>: run \`sudo ln -sfn …\`
  or pass --bin-link <a writable path on PATH>`), and the command exits 1 after doing the rest.
- Default bin link when nothing is configured and no `ccmem` symlink is on PATH (a fresh machine): the first of
  `/usr/local/bin/ccmem`, `$HOME/.local/bin/ccmem` whose directory is on PATH and writable, else
  `/usr/local/bin/ccmem` (which then fails with the `sudo ln` line). `CCMEM_BIN_LINK` / `--bin-link` still win.

### D4. `ccmem install` (no target) runs every planned install

Surfaces are independent, so a failing install no longer hides the others. Each planned install runs once in order;
the command ends with one line naming every failed install and its exit status and exits with the first non-zero
status. (`ccmem install: failed: ccmem install claude (exit 1); the others ran`.)

## 3. Invariants

- I1 The shell's `ccmem` (reached through any symlink) runs the tree `current` names, whenever `current` resolves to
  an executable `bin/ccmem`.
- I2 A launcher invoked by a non-symlink path runs its own tree.
- I3 Under `CCMEM_TEST_MODE=1` without `CCMEM_DATA_ROOT`, the launcher never follows.
- I4 `release status` reports `through-current` for a link only when invoking it would run `current` (I1 holds).
- I5 No install writes a link that already satisfies I1.
- I6 One failing surface install does not prevent the others from running.

## 4. Failing observations (before the change)

- F1 With `current -> B`, a symlink `L -> A/bin/ccmem` runs A (`ccmem --version`-style probe prints A's root).
- F2 `readSurfaces` reports such an `L` as `direct`.
- F3 `install claude` with an unwritable bin parent leaves the plugin link unchanged.
- F4 `ccmem install` with a failing first target does not run the second.

Each becomes a test that is red on `main` and green after (mutations in §5).

## 5. Tests and mutations

- Launcher follow (F1/I1), direct-path run (I2), test-mode refusal (I3), default data root under a temp `HOME`, and a
  pre-change launcher (no marker) in `current` still running. Mutation: drop the `-L "$0"` test → I2 test red; drop
  the test-mode guard → I3 red; change the default root → default-root test red.
- `readSurfaces`: link to marker launcher → `through-current`/`launcher`; link to a marker-less file → `direct`.
  Mutation: skip the marker read → red.
- `installClaude` with a read-only bin parent: plugin written, bin reported, exit 1 (F3). Mutation: restore the
  all-before-any check → red.
- `ccmem install` runs the second target after the first fails (F4). Mutation: restore `break` → red.

## 6. Measurement

Wall time of `ccmem --help` through a symlink with `current` elsewhere vs direct, 10 runs each, reported with spread.
Expected: the follow costs one extra bash start (a few ms) against a ~100 ms node start.

## 7. External writers (AGENTS.md Rule 13 table)

The CLI-link row changes its default and its failure behaviour (D3). No new file or path is written.

## 8. Out of scope

The plugin link (user-owned, written by D3 when needed), the plist, Codex/omp/pi installers, and the release layout
are unchanged. Whether `/usr/local/bin/ccmem` should be removed in favour of `~/.local/bin` on existing machines is
not decided here: with D1 it no longer matters.

## 9. Independent review (2026-12-21) and rev2 changes

One blocker, eight should-fix, five minor; all accepted.

- **B1 `release build` source.** It builds `repoRootFromModule()`, the running tree; under D1 a PATH call runs
  `current`, so `git pull && ccmem admin release build` would re-snapshot the installed release. rev2: when the launcher
  follows, it exports `CCMEM_INVOKED_ROOT=<its own real root>`; `release build` takes its source from that when set,
  else the running tree, and refuses a source under the releases directory (`release-build-source-is-a-release:<dir>:
  build from a checkout (run <checkout>/bin/ccmem admin release build)`). Test: a symlink call with `current` at a
  release R builds the invoked checkout, never R.
- **S1 bootstrap.** §10 states the order. A machine whose `current` names a pre-change release keeps the old status and
  install until a release built from this change is used; the dev machine (`current` -> the checkout) and the tester's
  (`current` absent; the first `ccmem install` creates it -> checkout) follow at once.
- **S2/S3/S4 launcher robustness.** `HOME` read as `${HOME:-}`; an empty `HOME` or an empty `CCMEM_DATA_ROOT` never
  follows; `cd -P` runs inside an `if` so a dangling or unreadable `current` falls back instead of exiting; `current`
  present but its `bin/ccmem` not executable prints one stderr line and runs the launcher's own tree.
- **S5 loop.** Follow only when `<real current>/bin/ccmem` is not a symlink (structural termination); tested.
- **S6 named correction.** D3 overturns the 12-18 spec's "bin parent not writable → nothing written" and the
  all-before-any check; a dated correction is appended there, and `install-current.test.mjs`'s case is rewritten (plugin
  written, bin reported). Per-link result: `{ name, path, target, changed, error? }`; any `error` → exit 1 after the rest.
- **S7 shared precondition.** `ccmem install` (no target) calls `ensureCurrentLink()` once before planning and stops on
  its error; only per-surface failures continue.
- **S8 status truth.** `via: 'launcher'` only when `current` resolves to an executable, non-symlink `bin/ccmem` (D1's own
  condition, and the test-mode rule); otherwise `direct`. Status prints the launcher's path for such rows (it now
  depends on that tree existing).
- **M1** the code and spec name `BASH_SOURCE[0]`. **M2** the marker is the functional line
  `CCMEM_LAUNCHER_FOLLOWS_CURRENT=1` (the follow branch tests it), read from a bounded 4 KiB prefix. **M3** the
  `~/.local/bin` default applies only when no `ccmem` is on PATH at all. **M4** README/operations: run a worktree by its
  path (`<worktree>/bin/ccmem`); an npm link now means "current". **M5** noted: `daemon install` in tests creates
  `current` -> the launcher's own root, so a symlinked test BIN does not follow.

## 10. Rollout order

1. Pull the checkout (its launcher now follows `current`).
2. Dev machine: `current` -> the checkout, so status and install change at once. Tester: `ccmem install` creates
   `current` -> the checkout, writes the plugin link, leaves the root-owned bin link alone (it follows), and installs
   daemon/codex/omp/pi; no sudo.
3. A machine whose `current` names an older release: `<checkout>/bin/ccmem admin release build`, then
   `ccmem admin release use <new>`; from then on status and install are this design's.
