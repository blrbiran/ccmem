-- ============================================================
-- migrations/024_pi_agent_attribution.sql
-- Admit 'pi' in the three CHECKed attribution columns
-- ============================================================
-- Spec: docs/superpowers/specs/2026-12-01-pi-omp-coverage-design.md §2.5 option (a).
-- SQLite cannot alter a CHECK. Each column carries a column-level CHECK, which DROP COLUMN
-- removes with the column, so each column is rebuilt in place: add a widened copy, copy every
-- value, drop the old column, rename the copy. Row ids, sqlite_sequence, indexes and the FTS
-- triggers keep their behaviour (none names these columns; memories_au fires only on UPDATE OF
-- content). Each renamed column moves to the end of its table; no code reads by position.
-- Needs SQLite >= 3.35 (DROP COLUMN).
--
-- DROP/RENAME COLUMN re-checks every trigger in the schema and fails on one whose target is
-- missing (a canonical FTS trigger left behind on a store whose memories_fts is gone, the
-- state ftsDiagnostics calls repair-needed). Such a store could then never be migrated, and the
-- FTS repair runs only after the migration. So the three canonical FTS triggers are dropped
-- before the first rebuild and recreated after the last one with the same SQL as db.mjs FTS_TRIGGER_SQL; no FTS
-- row is touched. On a store where FTS is unusable, the reconciliation that `admin migrate`
-- runs next drops them again, as it does today.
--
-- Rollback, either:
--   (1) stop every database client (daemon, hooks) and restore the pre-migration
--       global.db.bak.<epoch> that `ccmem admin migrate` wrote; or
--   (2) on a copy, with the daemon stopped -- this sets every 'pi' value to NULL, so pi
--       attribution written after the migration is lost:
--   BEGIN IMMEDIATE;
--   UPDATE memories SET origin_agent = NULL WHERE origin_agent = 'pi';
--   UPDATE recent_injections SET agent = NULL WHERE agent = 'pi';
--   UPDATE memory_feedback SET agent = NULL WHERE agent = 'pi';
--   ALTER TABLE memories ADD COLUMN origin_agent_v23 TEXT CHECK (origin_agent_v23 IN ('claude-code','codex','omp'));
--   UPDATE memories SET origin_agent_v23 = origin_agent;
--   ALTER TABLE memories DROP COLUMN origin_agent;
--   ALTER TABLE memories RENAME COLUMN origin_agent_v23 TO origin_agent;
--   ALTER TABLE recent_injections ADD COLUMN agent_v23 TEXT CHECK (agent_v23 IS NULL OR agent_v23 IN ('claude-code','codex','omp'));
--   UPDATE recent_injections SET agent_v23 = agent;
--   ALTER TABLE recent_injections DROP COLUMN agent;
--   ALTER TABLE recent_injections RENAME COLUMN agent_v23 TO agent;
--   ALTER TABLE memory_feedback ADD COLUMN agent_v23 TEXT CHECK (agent_v23 IS NULL OR agent_v23 IN ('claude-code','codex','omp'));
--   UPDATE memory_feedback SET agent_v23 = agent;
--   ALTER TABLE memory_feedback DROP COLUMN agent;
--   ALTER TABLE memory_feedback RENAME COLUMN agent_v23 TO agent;
--   DELETE FROM schema_migrations WHERE to_version = 24;
--   UPDATE schema_meta SET version = 23;
--   COMMIT;
-- After (2), code older than this migration must be the code running against the store.

DROP TRIGGER IF EXISTS memories_ai;
DROP TRIGGER IF EXISTS memories_ad;
DROP TRIGGER IF EXISTS memories_au;

ALTER TABLE memories ADD COLUMN origin_agent_v24 TEXT CHECK (origin_agent_v24 IS NULL OR origin_agent_v24 IN ('claude-code','codex','omp','pi'));
UPDATE memories SET origin_agent_v24 = origin_agent;
ALTER TABLE memories DROP COLUMN origin_agent;
ALTER TABLE memories RENAME COLUMN origin_agent_v24 TO origin_agent;

ALTER TABLE recent_injections ADD COLUMN agent_v24 TEXT CHECK (agent_v24 IS NULL OR agent_v24 IN ('claude-code','codex','omp','pi'));
UPDATE recent_injections SET agent_v24 = agent;
ALTER TABLE recent_injections DROP COLUMN agent;
ALTER TABLE recent_injections RENAME COLUMN agent_v24 TO agent;

ALTER TABLE memory_feedback ADD COLUMN agent_v24 TEXT CHECK (agent_v24 IS NULL OR agent_v24 IN ('claude-code','codex','omp','pi'));
UPDATE memory_feedback SET agent_v24 = agent;
ALTER TABLE memory_feedback DROP COLUMN agent;
ALTER TABLE memory_feedback RENAME COLUMN agent_v24 TO agent;

-- Recreated only after the last DROP/RENAME COLUMN: each of those re-checks every trigger in the schema.
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content); END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN DELETE FROM memories_fts WHERE rowid = old.id; END;
CREATE TRIGGER memories_au AFTER UPDATE OF content ON memories BEGIN DELETE FROM memories_fts WHERE rowid = old.id; INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content); END;

UPDATE schema_meta SET version = 24, applied_at = strftime('%s','now') * 1000;
INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by)
  VALUES (23, 24, 'Admit pi in origin_agent and per-write agent attribution', strftime('%s','now') * 1000, 'ccmem-cli');
