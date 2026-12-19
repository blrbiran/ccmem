-- ============================================================
-- migrations/026_query_indexes.sql
-- The two query indexes the design documents list (tester #753)
-- ============================================================
-- idx_tasks_dispatch serves the daemon's dispatch query (status = 'queued' AND scheduled_for <= ?, ordered by
-- scheduled_for) on every tick; idx_feedback_session serves the per-session reads of memory_feedback (feedback.mjs,
-- summarize-pending.mjs). IF NOT EXISTS: a v0.1/v0.2 store may already carry them under these names (SQLite stores
-- the SQL without IF NOT EXISTS, so an identical old index compares equal to the shipped one). Additive: hooks read
-- through it while it is pending, and the daemon applies it when it starts (spec 2026-12-20-daemon-applies-migrations).
--
-- Rollback (only on a copy, with the daemon stopped):
--   BEGIN IMMEDIATE;
--   DROP INDEX idx_tasks_dispatch;
--   DROP INDEX idx_feedback_session;
--   DELETE FROM schema_migrations WHERE to_version = 26;
--   UPDATE schema_meta SET version = 25;
--   COMMIT;
-- Or restore the pre-migration global.db.bak.<epoch> with all database clients stopped.

CREATE INDEX IF NOT EXISTS idx_tasks_dispatch ON tasks(status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_feedback_session ON memory_feedback(session_id, recorded_at);

UPDATE schema_meta SET version = 26, applied_at = strftime('%s','now') * 1000;
INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by)
  VALUES (25, 26, 'Query indexes for task dispatch and per-session feedback reads', strftime('%s','now') * 1000, 'ccmem-cli');
