# Daemon applies migrations — implementation plan

Spec: `docs/superpowers/specs/2026-12-20-daemon-applies-migrations-design.md` rev3. Orca session of 2026-12-20,
worktree `ccmem-wt/1220-daemon-migrates`, branch `feat/1220-daemon-migrates`. Executed inline by the session author;
an independent reviewer reviews the finished diff.

Each task: write or rewrite its criterion first, see it red on the base, implement, see it green.

1. **Migration 026** (`scripts/migrations/026_query_indexes.sql`), rollback comment; `docs/ccmem-design.md` corrected
   (outcome/unlocked indexes not shipped); `auto-schema-repair` / `admin-repair-legacy-schema` criteria updated (spec
   §8); C8 `EXPLAIN QUERY PLAN` test.
2. **db.mjs**: export `LOCK_STALE_MS`, `MIGRATION_REMEDY`, `pendingMigrations()`; `runMigration` returns/report the
   backup path, writes the `schema_migrated` audit row in the transaction, tags in-transaction errors
   `migrationFailed`; `openDb({ by, self })`; `assertDaemonStopped(db, { self })` with the heartbeat rule (C5).
   `lock.mjs` imports `LOCK_STALE_MS`.
3. **Marker** `scripts/daemon/migration-marker.mjs`: read / write (0600, temp + rename) / clear / `liveRunning`
   (C4).
4. **main.mjs**: early stamp, early SIGTERM flag, pending → marker → `openDb({ migrate: true, ... })` (C1, C3).
5. **self-restart.mjs**: drop the `migration-pending` branches and inputs (C2).
6. **release.mjs**: drop `release-migration-pending`; `reloadAndVerify` waits while the marker is live `running`
   (C7).
7. **CLI**: `admin migrate` refuses on a live `running` marker and clears a `failed` one on success; `admin daemon
   restart` / `install` clear a `failed` one; `admin daemon status` prints the marker; remedy texts use
   `MIGRATION_REMEDY` (C6).
8. AGENTS.md external-writer table row for the marker; README / operations text where it says the daemon refuses.
9. Gate: full `npm test` (Node 22); mutations in a `git clone --local` copy; independent review of the diff.
10. Deploy: back up `global.db`, ff-merge, `ccmem admin daemon restart` once (spec §5), read back C9.
