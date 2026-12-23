# Plan: one CLI command table; a stored task outcome

Spec: `docs/superpowers/specs/2026-12-23-cli-command-table-and-task-outcome-design.md` (Revision 1 wins). Session `df795fb6`, 2026-12-23.
Two branches from the same commit; Part B lands first because it is small, then Part A rebases on it.

## Part B (`feat/1223-task-outcome`)

1. Tests of spec B5, red at the base.
2. `isAdditiveMigration` learns the new-column UPDATE (R9) with negative tests.
3. Migration 027: column, backfill, rollback steps in its header; agreement test against the old classifier's rules on fixtures.
4. Writers: `loop.mjs` settlements in one transaction with the retry (R11, R12), `reclaimOrphanedTasks`, skips as values.
5. Readers move to the column; the text classifier is deleted (R13 to R19).
6. Readouts, README, AGENTS.md table if a write path changed.

## Part A (`feat/1223-cli-table`)

1. Characterization tests over the inventory below and spec A4 / R6, green at the base.
2. Registry, dispatcher, generated help, `parseIntent` additions (R1 to R5).
3. Write commands, then read commands; delete the old chain, `isReadOnlyVerb` and the help literal.
4. The registry walk; README and command docs; the two tests of R8.

## Inventory (today's behaviour)

Store modes: **W** = `openDb`, creates the store and refuses a pending migration. **R** = in `isReadOnlyVerb`: frozen when pending, otherwise like W. **E** = existing store only. **O** = opens its own. **–** = none. "Ignores" means unknown or extra arguments are silently accepted. Any `--help` or `-h` exits 0 unless noted. Uncaught errors exit 1.

| Command | Arguments | Exits | Store | `--json` |
|---|---|---|---|---|
| (none), `help`, `--help`, `-h` | | 0; unknown verb 64 | – | no |
| `save` | words…, `--global --expires V --replaces ID` | 0, 64 | W (E probe for `--replaces`) | refused |
| `list` | query…, `--limit --offset --days --scope --score --quarantined --never-injected` | 0, 64 | R | yes, not with the last two |
| `show` | id; ignores | 0, 2, 64; no id 0; missing with json 0 | R (text mode may run tier 1.5 writes) | yes |
| `forget`, `revert` | id; ignores | 0, 2, 64; no id 0 | W | ignored |
| `pin` | id, `--remove`; ignores | 0, 2, 64; no id 0 | W | ignored |
| `promote` | id, `--global`; ignores; stdin confirm | 0, 2, 64, 78; no id 0 | W | ignored |
| `resurrect` | one or more of five mode flags, `--all --limit N`; ignores; stdin | 0, 64 | W | ignored |
| `export` | `--scope V` | 0, 64 | R | always JSON |
| `export --current-for-run` | exactly with `--json` | 0, 1, 2 | O read-only | required |
| `export … --query-stdin` | exactly 3 flags; stdin | 0, 1, 2 | O read-only | required |
| `import` | file | 0, 64 | W (none if empty) | refused |
| `mode` | [active\|shadow\|off] | 0, 64 | E without argument, W with | refused |
| `stats` | `--buckets`; ignores | 0 | R | yes |
| `audit show` | id | 0, 2, 64; bare `audit` 0 | E | accepted; output always JSON |
| `orca-correction upsert\|withdraw` | stdin; ignores | 0, 1, 64; bare 64 | W | output always JSON |
| `orca-outcome upsert` | stdin; ignores | 0, 1, 64; bare 64 | W | output always JSON |
| `orca-outcome list` | `--project K --since D`; ignores | 0, 1, 64 | W | yes |
| `eval replay --bundle F --json` | exact order | 0, 2 on usage; other codes not checked | – | required |
| `eval build\|judge\|report`, `replay --name` | passed to child | child's | – | child's |
| `install` | none | 0, 1, or first failed child's | – | no |
| `install claude` | `--bin-link P` | 0, 1, 64 | – | refused |
| `install`/`uninstall codex\|omp\|pi` | ignores | 0, 1; bad target 64 | – | ignored |
| `admin` | accepts a leading `--` | bare 0, unknown 64 | – | no |
| `admin daemon status` | | 0, 64 | R | yes (repeat accepted) |
| `admin daemon start\|stop\|restart` | none | 0, 1, 64; restart also 3 | W, allowed while pending | refused |
| `admin daemon install\|uninstall` | none | 0, 1, 64 | W | refused |
| `admin daemon rotate-log` | `--keep-bytes N` (no `=` form) | 0, 1, 64 | W | refused |
| `admin migrate` | `--dry-run [--json]`, fixed order | 0, 1, 64 | O | dry-run only |
| `admin repair-legacy-schema` | `--table T` (repeatable), `--dry-run`, `--apply --confirm ID` | 0, 1, 64; other apply codes not checked | O | yes, errors too |
| `admin tasks-prune` | `--failed-days N --success-days N`, `--dry-run\|--apply` | 0, 1, 64 | O | refused |
| `admin cron list` | `--issues`, or `--history [N] --task T`, `--verbose`; ignores | 0, 64 bad type; bare `cron` 0 | W | ignored |
| `admin cron run` | type, `--session ID`; ignores | 0, 64; no type 0, silent | W | ignored |
| `admin llm status\|use X\|order X\|approve [--yes]\|reject` | ignores | 0, 1, 64, 77; bare 0 | W | ignored |
| `admin semantic on\|off\|status` | `--provider P`; ignores | 0, 64; bare 0 | W | ignored |
| `admin retrieval-check` | `--corpus P --k L`; ignores | 0, 1 | W | ignored |
| `admin recall-report` | `--days --top --by-agent` | 0, 64 | R | yes |
| `admin db-stats` | | 0, 1, 64 | O read-only | yes |
| `admin release build\|list\|show ID\|use ID\|rollback\|status` | `--label`; `--json` (list, show, status); `--verify` (show); `--restart` (use, rollback) | 0, 1, 64; bare 0 | O read-only facts | list, show, status, errors too |
| `admin store backup` | ignores | 0; bare or unknown 64 | W | ignored |
| `admin alias` | old, new; ignores; stdin confirm | 0, 2, 64; missing 0 | W | ignored |
| `admin diagnose` | `--migrations --key --sessions --security --tuning --metrics --retrieval --synthesis --restart-history --injections --context-history --config`, `--embedding-circuit [open\|close\|status]`, `--session --hash --days`; first match wins; ignores (`--days=3` too) | 0, 1, 64 | R; circuit open/close W; `--migrations` O read-only | yes |
| `admin diagnose --feedback\|--cost` | `--days N` | 0, 64 | – | yes, errors too |
