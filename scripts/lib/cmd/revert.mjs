import { writeAudit, writeAuditMany } from '../audit.mjs';
import { rebuildInjectionCache, rebuildInjectionCachesOf } from '../injection-cache.mjs';
import { revertBatch } from '../lifecycle.mjs';
import { parseMemoryId } from '../memory-id.mjs';

function refuse(reason) {
  return { status: 'unsupported', reason };
}

// Fact supersession (spec 2026-12-02 §2): the undo of supersedeMemory. Taken only when the newest `memory_replaced`
// audit naming the target names exactly (target, its superseded_by) -- a merge source is also superseded with a
// pointer, but has no such audit, and is left to the merge branch's own rules. Runs inside cmdRevert's transaction.
function revertReplacement(db, target) {
  const replacementId = Number(target.superseded_by);
  const audit = db.prepare(
    `SELECT a.details FROM audit_log a
     JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE t.mem_id = ? AND a.action = 'memory_replaced'
     ORDER BY a.id DESC
     LIMIT 1`
  ).get(target.id);
  let details = null;
  try {
    details = JSON.parse(audit?.details ?? 'null');
  } catch {}
  if (Number(details?.replaced_id) !== Number(target.id) || Number(details?.replacement_id) !== replacementId) {
    db.exec('ROLLBACK');
    return refuse('replacement audit is missing or does not match');
  }

  if (Number(db.prepare(
    `UPDATE memories SET status = 'active', superseded_by = NULL, updated_at = ?
     WHERE id = ? AND status = 'superseded' AND superseded_by = ?`
  ).run(Date.now(), target.id, replacementId).changes) !== 1) {
    throw new Error(`memory changed during revert: ${target.id}`);
  }
  writeAuditMany(db, 'memory_replacement_reverted', [target.id, replacementId], {
    replaced_id: Number(target.id),
    replacement_id: replacementId
  });
  db.exec('COMMIT');
  rebuildInjectionCache(db, target.scope === 'global' ? null : (target.project_key ?? null));
  // Expiry archives by decay_status regardless of status, so a restored row may still not be injected: say so.
  return { status: 'restored', id: Number(target.id), replacementId, decayStatus: target.decay_status };
}

/** `revert --batch`: the undo of one automatic lifecycle batch (lifecycle.mjs), then the caches of the scopes it touched. */
export function cmdRevertBatch(db, { batchId }) {
  const result = revertBatch(db, batchId);
  if (result?.rows) rebuildInjectionCachesOf(db, result.rows);
  return result;
}

export function cmdRevert(db, { id }) {
  const memoryId = parseMemoryId(id);
  if (memoryId == null) {
    return refuse('invalid memory id');
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const target = db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId);
    if (!target) {
      db.exec('ROLLBACK');
      return { status: 'not_found' };
    }
    if (target.status === 'superseded' && target.superseded_by != null) {
      return revertReplacement(db, target);
    }
    if (target.status !== 'active' || !['active', 'probation'].includes(target.decay_status)
      || target.superseded_by != null || target.parent_id == null || Number(target.version) < 2) {
      db.exec('ROLLBACK');
      return refuse('not a current merged version');
    }

    const audits = db.prepare(
      `SELECT details FROM audit_log
       WHERE action = 'synthesis_dedup_merged' AND affected_ids = ?
       ORDER BY id`
    ).all(JSON.stringify([memoryId]));
    if (audits.length !== 1) {
      db.exec('ROLLBACK');
      return refuse('merge audit is missing or ambiguous');
    }

    let details;
    try {
      details = JSON.parse(audits[0].details ?? 'null');
    } catch {
      details = null;
    }
    const sourceIds = details?.source_ids;
    if (!Array.isArray(sourceIds) || sourceIds.length < 2
      || sourceIds.some((sourceId) => !Number.isSafeInteger(sourceId) || sourceId <= 0)
      || new Set(sourceIds).size !== sourceIds.length
      || !sourceIds.includes(Number(target.parent_id))
      || Number(details.parent_id) !== Number(target.parent_id)) {
      db.exec('ROLLBACK');
      return refuse('merge source list is invalid');
    }

    const placeholders = sourceIds.map(() => '?').join(', ');
    const linked = db.prepare(
      `SELECT id, scope, project_key, status, superseded_by
       FROM memories WHERE superseded_by = ? ORDER BY id`
    ).all(memoryId);
    const expectedIds = [...sourceIds].sort((a, b) => a - b);
    const linkedIds = linked.map((row) => Number(row.id));
    const sourceRows = db.prepare(
      `SELECT id, scope, project_key, status, superseded_by
       FROM memories WHERE id IN (${placeholders}) ORDER BY id`
    ).all(...sourceIds);
    const sourcesAreValid = sourceRows.length === sourceIds.length
      && sourceRows.every((row) => row.status === 'superseded'
        && Number(row.superseded_by) === memoryId
        && row.scope === target.scope
        && (row.project_key ?? null) === (target.project_key ?? null));
    if (JSON.stringify(linkedIds) !== JSON.stringify(expectedIds) || !sourcesAreValid) {
      db.exec('ROLLBACK');
      return refuse('merge sources no longer match this version');
    }

    const now = Date.now();
    if (Number(db.prepare(
      `UPDATE memories SET status = 'superseded', updated_at = ?
       WHERE id = ? AND status = 'active' AND superseded_by IS NULL`
    ).run(now, memoryId).changes) !== 1) {
      throw new Error(`memory changed during revert: ${memoryId}`);
    }
    const restore = db.prepare(
      `UPDATE memories SET status = 'active', superseded_by = NULL, updated_at = ?
       WHERE id = ? AND status = 'superseded' AND superseded_by = ?`
    );
    for (const sourceId of sourceIds) {
      if (Number(restore.run(now, sourceId, memoryId).changes) !== 1) {
        throw new Error(`merge source changed during revert: ${sourceId}`);
      }
    }

    writeAudit(db, 'memory_reverted', memoryId, {
      restored_ids: sourceIds,
      merge_version: Number(target.version)
    });
    db.exec('COMMIT');
    rebuildInjectionCache(db, target.project_key ?? null);
    return { status: 'reverted', id: memoryId, restoredIds: sourceIds };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}
