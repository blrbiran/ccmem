# JSON output and Orca integration

## Memory rows

`list --json` and `show --json` answer the same row shape `export` writes (plus `score`), so a caller that needs one
query's hits does not have to pull the whole store. `list` runs one query for both forms: the JSON carries `total`, the
text ends with `ccmem: 1-20 of 5406`. `list` and `show` only read. Visibility is the project's by default, or
`--scope project|global|all`; queries support only project scope. `show --json` keeps the v1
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
ccmem export --json --current-for-run --query-stdin   # a task's goal on stdin; answers orca-run-memory-v2
```

See the [run outcome parser](../scripts/lib/cmd/orca-outcome.mjs) and the [correction import spec](superpowers/specs/2026-10-21-orca-correction-import-design.md) for the JSON fields and responses.

These examples and live Orca integration are untested in this update. The CLI help lists the Orca commands.
