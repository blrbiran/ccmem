# CLI intent boundary and output contract

2026-12-22 · feedback tranche · base `9b83c6d` · #774/#776/#778/#779/#780/#770/#775.

## Intent

A command must establish what the caller asked for before it opens a store, writes a memory, or builds/switches a release. A valid explicit option must affect the result; an invalid, missing, unsupported, or surplus argument must fail with a named usage error before side effects. Text and JSON are renderings of the same result, and documented defaults must not vary by output mode.

## Approaches

1. Add unrelated conditionals to each action. Small patches, but the same parsing and output mistakes recur.
2. Replace the whole CLI with a command framework. Larger than the defect set and risks changing established verbs.
3. **Recommended:** use Node's existing argument parser behind a small pure command-intent helper for the affected command families. Keep command-specific schemas and business validators explicit; use one error writer and one pair of data/text renderers where commands share a result. Parse and validate before calling `getDb()` or any writer. Do not migrate unrelated commands.

## Command contracts

- Ordinary `export` remains the legacy backup projection. No `--scope` means all visible rows. Explicit `--scope` requires one of `all`, `global`, or `project`; a missing or unknown value exits 64 before opening the database. `project` uses the existing canonical project-key resolver. The two Orca-specific current-for-run exports keep their exact argument and wire contracts.
- `list` has one default visibility: `project` (global plus current project), for text and JSON. `--scope project|global|all` has the same visibility in both modes. A query uses the existing retrieval path and supports only project visibility; incompatible explicit scope is a named usage error, not fallback. `--offset` applies to ordinary list in both modes. Combinations it cannot paginate (`--quarantined`, `--never-injected`) reject `--offset`; existing own filters and output remain. Invalid numbers, missing values and unsupported options reject before database open.
- This deliberately changes text `list` without scope from all projects to current-project visibility. `--scope all` restores the broad listing explicitly.
- Read and validate an import document before opening the target database. Accept structured `0.6` and `0.7` exports and well-formed row objects; structural errors refuse the whole document with exit 64 and no writes. Empty array is a successful no-op. Row-level save/security rejection stays a failed count for that row, so valid rows are retained.
- Reject content whose Unicode-trimmed value is empty in the shared memory preparation/write path; preserve bytes of non-empty content. The CLI also validates before `getDb()`.
- `mode` accepts only `active`, `shadow`, or `off`; reject extra positionals before database open, and guard library setMode too.
- `audit show` accepts one positive safe integer ID and optional `--json`; preserve successful JSON row shape. Missing/unknown row is a named non-zero error, never `undefined`.
- `admin release` parses each verb's exact positionals/flags before building or changing a release. Unknown flags, missing values and unsupported `--json` fail before effects while `list`/`show`/`status` keep JSON success/failure. `build`/`use`/`rollback` stay text-only explicitly rather than widening wire shape.
- `diagnose --feedback --json` and `--cost --json` emit valid JSON as an available or no-data discriminated result, computed once then rendered; keep current text wording/order. No-data is not all zeros. JSON errors must not mix prose into stdout.

## Boundaries

No database migration, import/export version bump, current-for-run change, release format change or provider call. These are command-specific contracts rather than a global framework. Validation from argv/file bytes happens before `getDb()`; state-dependent validation before writes.

## Acceptance evidence

1. CLI fixtures prove unknown/missing `--scope`, empty `save`, invalid `mode`, malformed import, bad/missing audit ID and invalid release args fail before write; invalid `release build` creates no release.
2. Supported export/list scopes select the same IDs in text and JSON; default list visibility matches; paged text and JSON agree; unsupported pagination names its flag.
3. Versions `0.6` and `0.7` import; invalid top-level/row structures refuse before writes; empty array succeeds without writes; row-level rejection preserves counts.
4. Feedback/cost no-data and populated reports render the same structured result as JSON/text.
5. Removing a pre-effect validator or making text and JSON choose different scope makes an assertion fail. Existing Orca current-for-run exports remain compatible.

## Cost and decision

No new persistence or migration. Earlier validation reduces effects. A single `project` list default changes text output; `all` remains explicit. Real legacy `0.6` shape differences use a named adapter, not a loosened `0.7` validator. The optional output refactor could share data and error formatting; evaluation of existing callers might be required before implementing that part.

## Independent review disposition (2026-12-23)

The first review found three plan-blocking gaps; resolve them in the plan without weakening the old contracts:

- `list --quarantined` and `list --never-injected` remain their existing cross-project diagnostic queries. They refuse explicit `--scope` and `--offset` before opening the store. Ordinary list shares the visibility rule for text and JSON; JSON keeps the v1 payload and strict fields, uses no text-only `origin_agent`, and does not start text Tier 1.5 maintenance. The Orca fallback's global and project export paths stay separate and verify row scopes.
- Validation before `getDb()` must also mean no incidental open/creation. A structurally valid empty import against a missing data root returns the zero-import result without creating a database. On an existing store, it opens a read-only handle if state is needed and writes nothing. A `save --replaces <id>` whose target is missing or ineligible is checked against read-only state before Tier 1.5 maintenance or writes. Split import decode/validation from the existing internal write entry, retaining callers while using one row-insert rule; the existing no-version internal dedup fixture must carry a valid version if it is meant to prove import behavior.
- `release show <id> --verify --json` with file mismatches keeps its existing report on stdout and exit 1. Only input errors, unavailable release or inability to produce the report use the error envelope. The error formatter must not treat a valid verification report's nonzero status as a command failure. Retain integration assertions for the report shape, and make release validation before build/use/rollback free of effects.