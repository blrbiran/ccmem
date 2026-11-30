-- ============================================================
-- migrations/023_explicit_expiry_and_attribution.sql
-- Explicit memory expiry and per-write attribution
-- ============================================================
-- Rollback (only on a copy, with the daemon stopped):
--   BEGIN IMMEDIATE;
--   ALTER TABLE memory_feedback DROP COLUMN agent;
--   ALTER TABLE recent_injections DROP COLUMN agent;
--   ALTER TABLE memories DROP COLUMN expire_reason;
--   ALTER TABLE memories DROP COLUMN expires_at;
--   DELETE FROM schema_migrations WHERE to_version = 23;
--   UPDATE schema_meta SET version = 22;
--   COMMIT;
-- Or restore the pre-migration global.db.bak.<epoch> with all database
-- clients stopped. Once daily maintenance has archived expired rows, a rollback also loses
-- their decay_status='archived' and expire_reason; 022's "no row is
-- rewritten" cannot be repeated after that pass has run.

ALTER TABLE memories ADD COLUMN expires_at INTEGER;
ALTER TABLE memories ADD COLUMN expire_reason TEXT;
ALTER TABLE recent_injections ADD COLUMN agent TEXT CHECK (agent IS NULL OR agent IN ('claude-code','codex','omp'));
ALTER TABLE memory_feedback ADD COLUMN agent TEXT CHECK (agent IS NULL OR agent IN ('claude-code','codex','omp'));

UPDATE schema_meta SET version = 23, applied_at = strftime('%s','now') * 1000;
INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by)
  VALUES (22, 23, 'Explicit expiry and per-write attribution', strftime('%s','now') * 1000, 'ccmem-cli');