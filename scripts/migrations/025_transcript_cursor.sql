-- ============================================================
-- migrations/025_transcript_cursor.sql
-- A per-session transcript cursor for summarize_pending, and one queued row per session
-- ============================================================
-- Spec: docs/superpowers/specs/2026-12-18-transcript-cursor-design.md (rev1 as amended by Rev2-Rev5).
-- session_context gains the cursor:
--   target_byte        the newest complete-line end a Stop has seen (the work to do ends here);
--   observed_byte      where extraction has reached; NULL = a session that existed before this migration (legacy:
--                      its first task seeds the cursor at the trailing span the old tail window would have read);
--                      rows created later default to 0;
--   observed_fp        sha256 of the <=4 KiB before observed_byte (tells a rewritten file from the same one);
--   observed_tail      the last <=1,000 characters of extracted text, the next chunk's context block;
--   observed_failures  failed attempts at the current observed_byte (3 = the chunk is skipped as a recorded gap);
--   transcript_agent   the parser the Stop used (claude-code, codex, omp, pi); session_context.agent is attribution.
-- A queued summarize_pending row's payload becomes { session_id } only. Each session's newest queued legacy row is
-- converted (its transcript_window.endByte becomes the target, NULL meaning the end of the file at run time; a running
-- row's window counts too, and the daemon's startup sweep resumes such a session), the others are settled 'superseded' (a status both the legacy and the current tasks CHECK accept), and only then is the
-- old (session, last_message_seq) index replaced by one unique queued row per session.
-- Not additive (UPDATE, DROP INDEX): hooks stay read-only until `ccmem admin migrate` runs, with the daemon stopped.
--
-- Rollback, either -- prefer (1): after (2) the old code reads session_context.last_seq written by the new Stop, which
-- counts only the tail window's entries, not the whole transcript as the old summarize expects:
--   (1) stop every database client (daemon, hooks) and restore the pre-migration
--       global.db.bak.<epoch> that `ccmem admin migrate` wrote; or
--   (2) on a copy, with the daemon stopped -- queued summarize rows are settled (the old code cannot read a
--       { session_id } payload; the next Stop queues a fresh one) and the cursor columns are dropped:
--   BEGIN IMMEDIATE;
--   UPDATE tasks SET status = 'superseded', finished_at = strftime('%s','now') * 1000
--     WHERE type = 'summarize_pending' AND status = 'queued';
--   DROP INDEX uniq_tasks_summarize_session_queued;
--   CREATE UNIQUE INDEX uniq_tasks_summarize_session_seq
--     ON tasks(type, json_extract(payload, '$.session_id'), json_extract(payload, '$.last_message_seq'))
--     WHERE type = 'summarize_pending' AND status IN ('queued', 'running');
--   ALTER TABLE session_context DROP COLUMN target_byte;
--   ALTER TABLE session_context DROP COLUMN observed_byte;
--   ALTER TABLE session_context DROP COLUMN observed_fp;
--   ALTER TABLE session_context DROP COLUMN observed_tail;
--   ALTER TABLE session_context DROP COLUMN observed_failures;
--   ALTER TABLE session_context DROP COLUMN transcript_agent;
--   DELETE FROM schema_migrations WHERE to_version = 25;
--   UPDATE schema_meta SET version = 24;
--   COMMIT;
-- After (2), code older than this migration must be the code running against the store; a running summarize row
-- left by the new code (none once the daemon is stopped) would carry a { session_id } payload the old code skips.

ALTER TABLE session_context ADD COLUMN target_byte INTEGER;
ALTER TABLE session_context ADD COLUMN observed_byte INTEGER DEFAULT 0;
ALTER TABLE session_context ADD COLUMN observed_fp TEXT;
ALTER TABLE session_context ADD COLUMN observed_tail TEXT;
ALTER TABLE session_context ADD COLUMN observed_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE session_context ADD COLUMN transcript_agent TEXT;

-- Every session that exists now is legacy; a row inserted after this statement keeps the default 0.
UPDATE session_context SET observed_byte = NULL;

-- R3.6: each session's newest legacy row -- queued, or running when the daemon was stopped mid-task (SIGTERM does not
-- wait) -- sets its target and parser: the highest-id queued row, the same row the conversion below keeps; a running
-- row only when the session has no queued one.
UPDATE session_context SET
  target_byte = (
    SELECT json_extract(t.payload, '$.transcript_window.endByte') FROM tasks t
    WHERE t.type = 'summarize_pending' AND t.status IN ('queued', 'running')
      AND json_extract(t.payload, '$.session_id') = session_context.session_id
    ORDER BY t.status = 'queued' DESC, t.id DESC LIMIT 1),
  transcript_agent = (
    SELECT json_extract(t.payload, '$.agent') FROM tasks t
    WHERE t.type = 'summarize_pending' AND t.status IN ('queued', 'running')
      AND json_extract(t.payload, '$.session_id') = session_context.session_id
    ORDER BY t.status = 'queued' DESC, t.id DESC LIMIT 1)
WHERE EXISTS (
  SELECT 1 FROM tasks t
  WHERE t.type = 'summarize_pending' AND t.status IN ('queued', 'running')
    AND json_extract(t.payload, '$.session_id') = session_context.session_id);

UPDATE tasks SET status = 'superseded', finished_at = strftime('%s','now') * 1000
WHERE type = 'summarize_pending' AND status = 'queued' AND id NOT IN (
  SELECT max(id) FROM tasks WHERE type = 'summarize_pending' AND status = 'queued'
  GROUP BY json_extract(payload, '$.session_id'));

UPDATE tasks SET payload = json_object('session_id', json_extract(payload, '$.session_id'))
WHERE type = 'summarize_pending' AND status = 'queued';

DROP INDEX IF EXISTS uniq_tasks_summarize_session_seq;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_tasks_summarize_session_queued
  ON tasks(json_extract(payload, '$.session_id'))
  WHERE type = 'summarize_pending' AND status = 'queued';

UPDATE schema_meta SET version = 25, applied_at = strftime('%s','now') * 1000;
INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by)
  VALUES (24, 25, 'Per-session transcript cursor; one queued summarize_pending row per session', strftime('%s','now') * 1000, 'ccmem-cli');
