# Plan: install through `<dataRoot>/current` (#686, #695)

Spec: `docs/superpowers/specs/2026-12-18-current-link-install-design.md`. Base `29d623c`, branch
`feat/current-link-20261218`. Tests use `sh scripts/run-tests.sh` (isolated HOME/data root, stub `claude`).

1. **paths** — `scripts/lib/paths.mjs`: `defaultDataRoot(home)`, `getCurrentLink()`, `getPreviousLink()`,
   `getEvalDir()`. Replace the hard-coded `~/.claude/ccmem` in `daemon.mjs` (plan + installed-context fallbacks),
   `eval-corpus.mjs` (eval dir, source root, protected paths), `eval-corpus/replay.mjs`, `retrieval-eval.mjs`.
   Check: `rg "'\.claude', 'ccmem'|\.claude/ccmem" scripts` → only `paths.mjs`.
2. **current link primitives** — `scripts/lib/install/current.mjs`: `swapLink` (temp symlink + rename, temp removed on
   failure), `ensureCurrentLink({ dataRoot, codeRoot })`, `readLinkTarget`. Unit tests: create/keep/refuse non-link;
   swap replaces atomically; failed rename leaves no temp.
3. **surfaces** — `scripts/lib/install/surfaces.mjs`: the one list of six surfaces (paths + route reader) and PATH
   lookup; `install claude` writer (plugin + bin link) with preflight and test-mode guard.
4. **installers** — `cli.mjs`: `install claude`; codex/omp/pi pass `repoRoot = ensureCurrentLink(...)`; daemon plist /
   fallback / detached start use `<current>/scripts/daemon/main.mjs` (`daemonMainPath()`), daemon install ensures
   current first.
5. **release** — `release.mjs`: build requires `integrations/`; `use` = verify, lock, `previous` then `current` swap;
   `rollback` = toggle; `--restart` = kickstart (bootstrap fallback) + verify startup stamp root. Delete plist
   rewrite, link switching per surface, v1 state/backup/retry code; keep the `.next` refusal. Replace
   `release-inspect.mjs` with `release status`.
6. **daemon** — `self-restart.mjs`: stamp `root` + `via_current`; root change restarts without settle (migration gate
   against the new root); status freshness uses the same live root rule.
7. **tests** — rewrite `admin-release-use.test.mjs` for the link model, replace `admin-release-inspect.test.mjs` with a
   status test, extend `admin-release-command`, install tests (current path), self-restart unit tests. Name one
   mutation per new branch and observe red.
8. **gate** — full `npm test` under Node 24.22.3 and the release/install files under Node 22.23.4, logs to the worktree
   git dir.
