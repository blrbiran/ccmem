import { writeAudit } from './audit.mjs';
import { loadConfig } from './config.mjs';

const DAY_MS = 86400000;

/**
 * #568: if the row's latest audit is `memory_expired`, expiry is what archived it, so undating it puts it back where
 * it was (`previous_decay_status`, recorded by the archive step; a quarantined row that expired returns to quarantine).
 * Any later audit means something else has decided about the row since, and it is left alone.
 */
function restoreIfExpired(db, id, now) {
  const latest = db.prepare(
    `SELECT a.action, a.details FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE t.mem_id = ? ORDER BY a.id DESC LIMIT 1`
  ).get(id);
  if (latest?.action !== 'memory_expired') {
    return false;
  }
  let previous = null;
  try {
    previous = JSON.parse(latest.details ?? '{}').previous_decay_status ?? null;
  } catch {}
  const restoredTo = typeof previous === 'string' && previous !== 'archived' ? previous : 'active';
  const updated = db.prepare(
    `UPDATE memories SET decay_status = ? WHERE id = ? AND decay_status = 'archived'`
  ).run(restoredTo, id);
  if (updated.changes === 0) {
    return false;
  }
  writeAudit(db, 'memory_expiry_reverted', id, { previous_decay_status: 'archived', restored_decay_status: restoredTo, at: now });
  return true;
}

/**
 * #568: the daily dating pass (spec 2026-12-02 §3.3), one transaction, never writing updated_at:
 *   1. a pinned time-bound row loses a default/model date and is marked `kept` (restored if expiry archived it);
 *   2. TTL 0 switches the default off: every `default_ttl` row is undated (same restore rule); TTL > 0 dates every
 *      undated, reason-less, unpinned time-bound row at created_at + TTL (`default_ttl`).
 * Explicit dates (reason NULL, `save --expires`) and `kept` rows are never re-dated. The archive step runs after this.
 */
export function runDatingPass(db, cfg = loadConfig()) {
  const ttlDays = Number(cfg.expiry?.time_bound_default_days ?? 30);
  const now = Date.now();
  const touched = new Set();
  let kept = 0;
  let undated = 0;
  let dated = 0;
  let restored = 0;

  const restoreRows = (rows) => {
    for (const row of rows) {
      touched.add(row.scope === 'global' ? null : row.project_key);
      if (restoreIfExpired(db, row.id, now)) restored += 1;
    }
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    const pinnedRows = db.prepare(
      `SELECT id, scope, project_key FROM memories
       WHERE temporal_type = 'time-bound' AND pinned = 1
         AND ((expire_reason IS NULL AND expires_at IS NULL) OR expire_reason IN ('default_ttl', 'model'))`
    ).all();
    const keep = db.prepare(`UPDATE memories SET expires_at = NULL, expire_reason = 'kept' WHERE id = ?`);
    for (const row of pinnedRows) kept += keep.run(row.id).changes;
    restoreRows(pinnedRows);

    if (!(Number.isFinite(ttlDays) && ttlDays > 0)) {
      const defaultRows = db.prepare(
        `SELECT id, scope, project_key FROM memories WHERE expire_reason = 'default_ttl'`
      ).all();
      const undate = db.prepare(`UPDATE memories SET expires_at = NULL, expire_reason = NULL WHERE id = ?`);
      for (const row of defaultRows) undated += undate.run(row.id).changes;
      restoreRows(defaultRows);
    } else {
      dated = Number(db.prepare(
        `UPDATE memories SET expires_at = created_at + ?, expire_reason = 'default_ttl'
         WHERE temporal_type = 'time-bound' AND expires_at IS NULL AND expire_reason IS NULL AND pinned = 0`
      ).run(Math.round(ttlDays * DAY_MS)).changes);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { kept, undated, dated, restored, touched };
}
