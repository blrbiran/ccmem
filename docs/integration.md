# JSON output and Orca integration

## Memory rows

`list --json` and `show --json` answer the same row shape `export` writes (plus `score`), so a caller that needs one
query's hits does not have to pull the whole store. Both are read-only: neither runs the periodic maintenance `list`
does in its text form. `list --json` uses the same default project visibility and explicit `--scope project|global|all`,
and the same `--limit`/`--offset` paging, as text `list`; queries support only project scope. `show --json` keeps the v1
payload. `export --json --scope project` and `--scope global` remain separate projections for callers that read them
independently.

- `ccmem list` and `ccmem show` display each memory's `origin_agent`. `ccmem export` does not include it (Orca's export schema is strict).

## Orca CLI contract

Orca reads and writes here over the CLI only (it never opens the database):

```text
ccmem orca-outcome upsert           # one orca-run-outcome-v1 JSON on stdin; cwd names the project
ccmem orca-outcome list [--project KEY] [--since DATE] [--json]
ccmem orca-correction upsert       # one JSON on stdin; cwd is the target repository
ccmem orca-correction withdraw     # one JSON on stdin; cwd is the target repository
```

See the [run outcome parser](../scripts/lib/cmd/orca-outcome.mjs) and the [correction import spec](superpowers/specs/2026-10-21-orca-correction-import-design.md) for the JSON fields and responses.

These examples and live Orca integration are untested in this update. The CLI help lists the Orca commands.
