# Plan: release surfaces and backup retention (spec 2026-12-20-release-surfaces-and-backup-retention-design.md rev2)

1. `surfaces.mjs`: `INSTALL_COMMAND`, `surfaceRemedy(row)`, `surfacesOutside(report, toRoot)`, `directRemedies(report)`.
2. `release.mjs`: `switchTo` callers (use/rollback) run the R2 check and R2b before the first rename; status text uses
   `directRemedies` (R3).
3. `config.mjs` + `config.default.json`: `migration_backup.max_keep: 2`; `db.mjs` drops `?? 5`.
4. Tests: `admin-release-use.test.mjs` worlds for I1–I7; a unit test for I8. Mutations per invariant.
5. Gate: `TMPDIR=/tmp sh scripts/run-tests.sh` (full suite, ccmem convention); merge ff; restart daemon; read back.
