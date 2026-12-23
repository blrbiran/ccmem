-- ============================================================
-- migrations/027_task_outcome.sql
-- What happened to a task, stored by the process that settled it
-- ============================================================
-- Spec: docs/superpowers/specs/2026-12-23-cli-command-table-and-task-outcome-design.md, Part B and Revision 1.
-- tasks.outcome (scripts/lib/task-outcome.mjs): success, skip, deferred, chunk_retry, observation_gap, reclaimed, failure,
-- backend_retry. NULL means the row is not settled, or was superseded.
-- The UPDATE below fills the rows settled before the column existed, once, from the rules the readers used until then
-- (status, reclaimed_ms and the wording of error_excerpt). They exist only here. Old rows never become 'backend_retry':
-- the old store does not say which of its failures were a backend that gave no answer.
-- Additive: it writes only the column it adds, so hooks read through it while it is pending.
--
-- Rollback (`release rollback` refuses a store newer than the release it goes back to). Restoring the pre-migration
-- backup instead would lose every memory saved since:
--   1. ccmem admin daemon stop            (do not start the new code again)
--   2. ccmem admin store backup
--   3. on global.db:
--   BEGIN IMMEDIATE;
--   ALTER TABLE tasks DROP COLUMN outcome;
--   DELETE FROM schema_migrations WHERE to_version = 27;
--   UPDATE schema_meta SET version = 26;
--   COMMIT;
--   4. ccmem admin release rollback --restart

ALTER TABLE tasks ADD COLUMN outcome TEXT;

-- 'skipped: ' is 9 bytes. A store whose tasks.status CHECK predates 'skipped' holds a skip as 'failed' with that prefix, a
-- reason and the exact 49-byte suffix. Compared as BLOB: case-sensitive, and an embedded NUL does not end the text.
UPDATE tasks SET outcome = CASE
  WHEN reclaimed_ms IS NOT NULL OR error_excerpt = 'daemon exited while this task was running' THEN 'reclaimed'
  WHEN status IN ('success', 'completed') THEN 'success'
  WHEN status = 'failed' AND NOT (typeof(error_excerpt) = 'text'
    AND octet_length(error_excerpt) > 9 + 49
    AND substr(CAST(error_excerpt AS BLOB), 1, 9) = CAST('skipped: ' AS BLOB)
    AND substr(CAST(error_excerpt AS BLOB), -49) = CAST(' (this tasks.status CHECK cannot store ''skipped'')' AS BLOB)) THEN 'failure'
  WHEN typeof(error_excerpt) <> 'text' THEN 'skip'
  WHEN substr(CAST(error_excerpt AS BLOB), 1, 20) = CAST('skipped: chunk_retry' AS BLOB) THEN 'chunk_retry'
  WHEN substr(CAST(error_excerpt AS BLOB), 1, 21) = CAST('skipped: chunk_failed' AS BLOB) THEN 'observation_gap'
  WHEN substr(CAST(error_excerpt AS BLOB), 1, 17) = CAST('skipped: deferred' AS BLOB) THEN 'deferred'
  ELSE 'skip'
END
WHERE outcome IS NULL AND status IN ('success', 'completed', 'failed', 'skipped');

UPDATE schema_meta SET version = 27, applied_at = strftime('%s','now') * 1000;
INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by)
  VALUES (26, 27, 'Stored task outcome', strftime('%s','now') * 1000, 'ccmem-cli');
