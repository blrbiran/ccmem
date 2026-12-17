# Atomic `save --replaces`

2026-12-17 · ccmem #694 · `fix/694-save-replaces-atomic-20261217` · base `d513e69`

## Intent and scope

A failed current CLI replacement must not leave a newly visible memory. Orca's legacy writer qualification showed a real `save --replaces` failing at a trigger on the old row while the proposed replacement remained in SQLite, the stable cache, and `export --json --current-for-run`. The two writes are still separate at this base. This repair covers only the current `save --replaces`; a retained binary can still write the old way. It establishes neither a writer fence nor B intake, and changes no schema, v1 correction/Orca wire, or deployed pin.

## Approaches

Compensating with a delete cannot undo a committed visibility window and can itself fail. Wrapping the existing async save would hold SQLite's write lock across embedding and other non-SQL work, and rebuild the cache twice. Split preparation from synchronous persistence at the current insert boundary so both plain insertion and replacement share the same normalization and write code, and only replacement owns a new transaction.

## Contract

- Preserve the existing cheap target/status/requested-scope preflight and its refusal diagnostic, without relying on it for correctness. Do content checks, project resolution, config and embedding outside the write lock. Keep the public `insertMemory` API for ordinary saves, daemon callers and v1 commands; `revert` is unchanged.
- In one synchronous `BEGIN IMMEDIATE`, recheck the target using the prepared row's effective scope and project (tier 3 can demote a requested global save). Insert once, call `supersedeInTxn` (guarded update and `memory_replaced` audit with both links), then rebuild the stable cache once before committing. The old project key, if any, also covers same-project replacement and project-to-global replacement; the helper always refreshes the global entry. Roll back the whole write on any refusal or SQL/cache error. Do not change pin rules: the old row keeps its existing pin field; explicit save does not inherit it.
- Preserve successful stdout and known missing/inactive/scope refusals (exit 64). Report a non-injectable proposed replacement as a refusal (64), without displaying a provisional ID. Unexpected SQLite failures retain the standard error path. No result is returned before commit. If the optional post-commit near-duplicate check fails, keep the successful exit and print a warning. Preserve the existing Tier 1.5 prelude before preparation for both plain save and replacement. It is independent and may record maintenance even on refused attempts; the rollback guarantee is for the replacement, not unrelated maintenance. Do not move the prelude after commit, where active-mode revalidation could quarantine the new row before the CLI reports success.

## Evidence

Use the source CLI and private synthetic SQLite, with all CLI children isolated. Disable embeddings and housekeeping except in their explicit controls. A real v1 correction plus unrelated ordinary row seed the store; the real current-run export establishes what is visible. An UPDATE trigger on the correction must reproduce the legacy partial write before the patch and prove exit 1, no success text, and unchanged rows, cache, audits, links and export after it. Also abort the project-cache UPSERT after refreshing the global cache to prove late rollback. A clean control must prove both writes and exactly one refresh of each affected cache key commit. Test a pinned project-to-global replacement from two projects: old pin retained, new row unpinned, old project cache cleared, global cache populated.

The real CLI losing writer must pause after preflight in the built-in offline embedding stub while another CLI commits. Then it must refuse without residue. Test effective scope, an expired/non-injectable candidate, optional dedup failure and maintenance eligibility (a fresh store in active mode with the revalidation threshold set to quarantine the demoted replacement if the prelude runs after commit). No live stores, providers or services.

## Independent design review

The reviewer approved the synchronous transaction boundary after requiring the active-mode maintenance control and a mandatory two-writer barrier, neither of which the original mode-off rollback fixture could establish. The design above incorporates those corrections and the cache/pin and warning controls.
