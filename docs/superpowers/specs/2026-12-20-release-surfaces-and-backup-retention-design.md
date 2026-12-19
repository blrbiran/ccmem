# A release switch needs every surface on `current`; migration backups keep two (#686, #662) — rev2

Orca session of 2026-12-20 (third round), base: ccmem main after `docs(handoff): record the 2026-12-20 second round …`.
Human ruling (same session): "都按你的建议走" — keep the single `current` route as the only install mode, migrate the
legacy direct installs once, and keep two migration backups by default.
Rev2 folds in the independent review of rev1 (same session; B1–B2, S1–S5, N1–N3 at the end).

## 1. Problems (read from the code and the development machine)

P1 **Split brain on a partial install.** `release use` / `rollback` check only that `<dataRoot>/current` exists
(`assertInstalled`). The surfaces that load code are read by `readSurfaces` (plugin, bin, plist, codex, omp, pi), but the
switch never consults it. On a machine where some surfaces still name the checkout directly — every install made before
2026-12-18 is like that, and re-running only `ccmem install claude` creates `current` — `release use B` moves the plugin
and the CLI onto B while the daemon plist and the Codex/omp/pi hooks keep running the checkout. Two code versions then
write one store; when B migrates the schema, the old hook code goes read-only. This is exactly what #686 asks to rule out
("all six surfaces point to B after `use B`").

P2 **The remedy is generic.** `release status` ends with `not through current: … -- re-run their installs (ccmem install
claude|codex|omp|pi, ccmem admin daemon install)`; a person has to map each surface to its command.

P3 **Five full copies of the store.** `migration_backup.max_keep` defaults to 5 and each backup is a whole `VACUUM INTO`
copy: 1.66 GB on the development machine (5–6 × ~330 MB; one over until daily maintenance prunes), and a 1.73 GB store
(spec 2026-12-20 §3.5) would keep about 8.7 GB. Since 2026-12-20 the daemon migrates on every upgrade that ships a
migration, so a backup is taken per such upgrade rather than per manual `admin migrate`. A backup is a rollback for a
migration (or for running older code again); restoring one older than the previous migration discards every memory saved
since, so nobody restores it.

## 2. Design

R1. **One table, surface → remedy.** `surfaces.mjs` exports `INSTALL_COMMAND`: plugin and bin → `ccmem install claude`,
plist → `ccmem admin daemon install`, codex/omp/pi → `ccmem install <name>`. A live directory marketplace has no install
command; its remedy names the file to edit (remove its `ccmem` entry). The PATH's first `ccmem`, when it is not the bin
link, has the remedy `ccmem install claude --bin-link <that path>`. Costs named with the commands: `install codex`
changes the hook commands, so Codex asks for a new approval in `/hooks` (until then Codex skips the hooks); `install
omp|pi` refuses when its manifest does not match and says to uninstall first.
R2. **A switch refuses only what would leave code outside its target.** The hazard is not "a direct surface" but "after
the switch, some code-loading place resolves to a tree other than the target". `surfacesOutside(report, toRoot)` returns
every surface, the PATH `ccmem` and a directory marketplace whose route is `direct` and whose `realpath(points)` is not
inside `realpath(toRoot)` (surfaces through `current` follow the switch by construction). `release use <id>` (when it
would move `current`) and `release rollback` call it before the first rename and refuse with
`release-surfaces-outside-target:` followed by one `<surface> loads <its tree>` per entry and the de-duplicated remedies
(R1), changing nothing. So a rollback that puts every surface back on the checkout they name is allowed, and `use B`
from a dev install whose codex hook names the checkout is refused. Absent, unconfigured, dangling, unreadable and
foreign surfaces do not refuse (they load no ccmem code, or nothing can be said; `release status` shows them).
R2b. **A daemon that did not start through `current`.** Its stamp says `via_current: false` and it would not follow the
switch by itself; `use`/`rollback` without `--restart` refuse with `release-daemon-not-via-current: run with --restart
(it loads the plist), or \`ccmem admin daemon install\` first`. With `--restart` the reload starts the plist, which R2
has already required to route through `current` or into the target.
R3. **Status names exact remedies.** The `not through current` line lists each direct surface with what it loads, then
`run: <de-duplicated commands joined by " && ">` and the Codex re-approval note when codex is among them. A machine with
no `current` and every surface direct (the pre-12-18 layout) is a working checkout install; the line stays, because
migrating once is the supported path and R2 now names the hazard of not doing it.
R4. **Two newest backups, of any producer.** `migration_backup.max_keep` defaults to 2 (`config.mjs` and
`config.default.json`, kept in parity by the existing test); the `?? 5` fallback in `pruneMigrationBackups` is removed so
the default lives only there. Honest scope: pruning keeps the newest two valid `global.db.bak.<ms>` files whatever wrote
them — a migration (the daemon's, `prune:false` inside its transaction, pruned at the next backup or daily maintenance),
FTS reconcile, `admin tasks-prune --apply`, trust-expiry repair, auto schema repair, `admin store backup`. Each is the
pre-image of one destructive operation; every producer but the migration is rare or explicit. What it loses: after a
migration, two later destructive operations rotate the pre-migration image out (today: five), and the `schema_migrated`
audit row then names a file that is gone (the audit is a record of what happened, not a pointer that must stay valid).
A person who wants a copy kept outside the rotation copies it under another name; `admin store backup` stays in the
rotation, and the deploy procedure no longer needs it (the daemon backs up before every migration).

## 3. Invariants and failing observations

- I1 A world whose codex hook names the checkout and `current` → checkout: `release use B` exits non-zero with
  `release-surfaces-outside-target` naming `codex`, the checkout and `ccmem install codex`; `current`, `previous` and every
  surface are byte-identical afterwards. Fails if the check is removed.
- I2 A world with `current` → B and codex naming the checkout: `rollback` (to the checkout) succeeds. Fails if the check
  is target-blind ("any direct surface refuses").
- I3 Same codex world, `current` → checkout, previous → B: `rollback` to B is refused (I1's rule for rollback).
- I4 A world with every surface through `current` switches as before (existing A→B→A test unchanged).
- I5 A dangling omp loader, absent codex hooks and an unconfigured bin do not refuse.
- I6 A stamp with `via_current: false`: `use` without `--restart` refuses `release-daemon-not-via-current`.
- I7 `release status` on a world with plugin+bin+plist direct prints `run: ccmem install claude && ccmem admin daemon
  install` (claude once). Fails if de-duplication is dropped.
- I8 `loadConfig().migration_backup.max_keep === 2`; `pruneMigrationBackups()` with no `maxKeep` keeps the newest two of
  three numeric backups (one written by each of two producers). Fails if the `?? 5` fallback is restored and the config
  default missing.

## 4. Not done (and why)

- An `adopt`/`install --all` verb: the legacy layout exists on two machines; R3's exact command list is the whole
  remedy, and a verb would be migration code kept forever.
- Separate name patterns per backup producer (so a migration image could be protected by name): touches every producer,
  `listMigrationBackups`, `db-stats` and operators' globs; the producers other than migration are rare or explicit.
- Compressing backups: saves space at the cost of CPU and start latency on every migration; fewer copies is enough.
- Age-based backup retention: backups arise only on migrations or repairs, so a count bounds them as well as an age would.

## 5. Review of rev1 (independent subagent, same session) and what rev2 did

- B1 target-blind refusal blocks the rollback that heals a split → R2 compares each direct surface's real tree with the
  switch target; I2, I3. (N1 lexical spelling disappears with it: the comparison is by realpath.)
- B2 R4's "before the latest migration" was false → R4 states "newest two of any producer" and what it loses; I8.
- S1 third default `?? 5` → removed (R4), I8 calls prune with no argument.
- S2 live directory marketplace loads other code → included in R2 with a file-edit remedy (R1).
- S3 daemon not started through current → R2b, I6.
- S4 PATH `ccmem` can differ from bin → included in R2 with `--bin-link` remedy (R1); §4 reasoning dropped.
- S5 costs of the remedies → named in R1/R3.
- N2 one tree per message → one `<surface> loads <tree>` per entry (R2). N3 test-mode real paths → new tests use the full
  redirected world of `admin-release-use.test.mjs`.
