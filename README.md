# ccmem

ccmem gives coding agents memory across sessions. Save a preference, project rule, or lesson from a debugging session once, then look it up later. With a supported agent connected, ccmem can bring relevant memories into its context automatically.

## Who it's for

Anyone who uses a coding agent can save and look up memories with the standalone CLI. Claude Code, Codex CLI, oh-my-pi (OMP), and pi have their own integrations for automatic recall. Teams using Orca can also connect it through the [ccmem CLI](docs/integration.md).

## For agents and automation

- **Use the CLI without installing hooks.** Run the [save → JSON readback](#save-and-recall-your-first-memory) from a
  source checkout. Use a fresh `CCMEM_DATA_ROOT` and unset `CCMEM_CONFIG_PATH` so it neither changes your usual memories
  nor inherits a custom backend. Verify exit `0` and match the saved ID and content in `memories`.
- **Parse JSON, not terminal text.** Use `list --json` or `show --json` to read memories. See
  [JSON output and Orca integration](docs/integration.md) for row shapes and the Orca-specific CLI contract.
- **Connect hooks only when requested.** Follow [Agent setup](docs/agent-setup.md) for Claude Code, Codex CLI, OMP and
  pi. A temporary data root does not redirect the installer's agent configuration paths.

## Install from source

Clone or download this repository and open a shell in the checkout. ccmem is installed from source (`package.json` sets `"private": true`). It requires Node.js 22.5 or later with `node:sqlite`.

```bash
./bin/ccmem --help
```

## Save and recall your first memory

Save to a temporary data root so the example does not change your regular memories. The default configuration needs no
agent, model, or daemon. `--global` makes the memory available across projects within that store.

```bash
demo=$(mktemp -d)
env -u CCMEM_CONFIG_PATH CCMEM_DATA_ROOT="$demo" ./bin/ccmem save "Prefer concise answers" --global
env -u CCMEM_CONFIG_PATH CCMEM_DATA_ROOT="$demo" ./bin/ccmem list --json --scope global
```

The save prints a memory ID. Look for the same ID and `"content":"Prefer concise answers"` in the `memories` array.

## Connect your agent

Claude Code loads ccmem as a [plugin](docs/agent-setup.md#claude-code). For Codex CLI, OMP, or pi, run the matching installer from the checkout and then start a new agent session.

- Codex CLI — `./bin/ccmem install codex`. Open Codex interactively and use `/hooks` to approve the three ccmem hooks. Non-interactive `codex exec` skips unapproved hooks.
- oh-my-pi — `./bin/ccmem install omp`.
- pi — `./bin/ccmem install pi`.

See [Agent setup](docs/agent-setup.md) for plugin launch, installer details, and removal.

## What runs where

- **Storage** is local SQLite under `~/.claude/ccmem/` by default. Set `CCMEM_DATA_ROOT` to choose another location.
- **Retrieval** is lexical by default. SQLite FTS5 provides full-text search, with a simpler text search on builds without it. Embeddings are disabled by default. You can enable a local or remote provider for semantic search.
- **Background extraction** is optional. The daemon can turn session transcripts into memories and run scheduled maintenance. Extraction sends transcript content to your configured model backend and consumes model usage.

## Documentation

- [Agent setup](docs/agent-setup.md) covers hook approval, extension paths, and memory injection.
- [CLI and operations](docs/operations.md) covers memory commands, configuration, embeddings, the daemon, and database maintenance and repair. Semantic search offers `--provider transformers-local`, `openai`, `jina`, or `ollama`. The shadow OR retrieval diagnostic is off by default: set `retrieval.fts.shadow_or: true` to collect it as described in the guide.
- [JSON output and Orca integration](docs/integration.md) covers `list --json`, `orca-outcome`, and `orca-correction`.
- Developing ccmem? Run `npm test` from the source checkout; see [test setup](docs/operations.md).
