# Agent setup

You can [install from source](../README.md#install-from-source) and add the launcher's directory to your shell's `PATH` to invoke it as `ccmem`.

```bash
git clone https://github.com/blrbiran/ccmem.git
cd ccmem
export PATH="$PWD/bin:$PATH"
ccmem --help
```

The `PATH` change above applies to the current shell.

## Claude Code

To load the Claude Code plugin from this checkout, run `claude --plugin-dir "$PWD"` while in the `ccmem` directory.

For an installed setup, `ccmem install claude [--bin-link <path>]` links `~/.claude/plugins/ccmem` and the `ccmem` CLI
(by default the `ccmem` first on `PATH` when it is a symlink; on a machine with none, the first writable of
`/usr/local/bin` and `~/.local/bin` on `PATH`) to `<data root>/current`.

`bin/ccmem` reached through a symlink (the `PATH` link, an npm link, Orca's `ORCA_CCMEM_BIN`) runs the tree
`<data root>/current` names, so an existing link to any checkout's `bin/ccmem` -- even a root-owned one -- already
follows every `release use` and needs no rewrite or `sudo`. Run by its own path (`<worktree>/bin/ccmem`), it runs that
tree: that is how to try a worktree. Each link is written on its own; one that cannot be written is reported (with the
`sudo ln -sfn` command) and the command exits 1 after doing the rest.

## What gets installed

- Plugin manifest: `.claude-plugin/plugin.json`
- Slash commands: `commands/*.md`
- Hooks: `hooks/hooks.json`
- CLI launcher: `bin/ccmem`
- Runtime code: `scripts/**`

## Codex CLI, OMP and pi

Codex, OMP and pi are wired in with an explicit install command. Start a new agent session after installing. The data root stays `~/.claude/ccmem/` (or `CCMEM_DATA_ROOT`).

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
- Per prompt, the extension returns prompt-submit's context to OMP as a hidden message. That context is non-empty only with retrieved inlining on or `injection.file_based` off; with the defaults ccmem only rewrites the `.ccmem/` context file, as before. Inlining has two independent switches (#701): `injection.inline_stable` (SessionStart inlines the capped stable section once instead of the read instruction) and `injection.inline_retrieved` (each prompt inlines its retrieved rows). Each applies only with `file_based` on; left `null` (the default) it follows the legacy `injection.inline_bounded`, which turns both on.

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

## Injection

Session start injects one short instruction to read a per-session file, `.ccmem/context-<hash of session id>.md` (the first 16 hex digits of the SHA-256 of the session id). That file holds the stable rules and the retrieved memories, bounded (stable section 4096 bytes, of which 2048 for the project share; whole file 12288 bytes). This applies to Claude Code too.

The install and uninstall commands for Codex, OMP and pi were verified against temporary agent directories. Untested in this update are the remote clone, Claude Code plugin launch, live agent sessions (including Codex `/hooks`, `codex exec` and pi `/reload`), and the admin commands referenced above. See [CLI and operations](operations.md) for daemon management and database upgrades.
