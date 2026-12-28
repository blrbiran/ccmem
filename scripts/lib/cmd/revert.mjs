import { writeAudit, writeAuditMany } from '../audit.mjs';
import { injectableWhere } from '../injectable.mjs';
import { rebuildInjectionCache, rebuildInjectionCachesOf } from '../injection-cache.mjs';
import { changeDecayStatusInTxn, revertBatch, UNARCHIVED_BY_PERSON } from '../lifecycle.mjs';
import { parseMemoryId } from '../memory-id.mjs';
import { REPLACEMENT_UNDO_VERSION, readReplacementReceipt, replacementUndoDigest } from '../supersede.mjs';

const MERGE_SOURCES_RESTORED = 'memory_merge_sources_restored';

function refuse(reason) {
  return { status: 'unsupported', reason };
}

function restoreReplacedRow(db, id, replacementId, now) {
  if (Number(db.prepare(
    `UPDATE memories SET status = 'active', superseded_by = NULL, updated_at = ?
     WHERE id = ? AND status = 'superseded' AND superseded_by = ?`
  ).run(now, id, replacementId).changes) !== 1) {
    throw new Error(`memory changed during revert: ${id}`);
  }
}

// Seek the target PK from the original audit ID. CROSS JOIN makes SQLite filter pair membership on the covering
// key before probing audit_log by rowid. Lifecycle changes write the shared marker; the named actions cover
// replacement/merge and explicit decisions that may have no marker (including a revalidation "keep").
function laterReplacementDecision(db, originalAuditId, targetId, replacementId) {
  return db.prepare(
    `SELECT a.id, a.action
     FROM audit_log_targets t CROSS JOIN audit_log a ON a.id = t.audit_id
     WHERE t.audit_id > ? AND t.mem_id IN (?, ?)
       AND (a.action IN ('memory_replaced', 'memory_replacement_reverted', 'memory_reverted',
                         'synthesis_dedup_merged', '${MERGE_SOURCES_RESTORED}', 'forget', '${UNARCHIVED_BY_PERSON}',
                         'revalidation_resurrect')
            OR CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.lifecycle.to') IS NOT NULL END)
     ORDER BY t.audit_id LIMIT 1`
  ).get(originalAuditId, targetId, replacementId);
}

function undoAutomaticReplacement(db, target, replacementId, originalAuditId, evidence) {
  const id = Number(target.id);
  const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (evidence?.version !== REPLACEMENT_UNDO_VERSION || !isDigest(evidence.replaced_digest) || !isDigest(evidence.replacement_digest)) {
    return refuse('the automatic replacement has no usable undo evidence');
  }
  const members = db.prepare('SELECT mem_id FROM audit_log_targets WHERE audit_id = ?').all(originalAuditId);
  if (members.length !== 2 || !members.some((row) => Number(row.mem_id) === replacementId)) {
    return refuse('replacement audit membership does not match the pair');
  }

  const now = Date.now();
  const replacement = db.prepare(
    `SELECT * FROM memories WHERE id = ?1 AND superseded_by IS NULL ${injectableWhere('', { nowSql: '?2' })}`
  ).get(replacementId, now);
  if (!replacement) return refuse(`replacement m${replacementId} is not a live current memory`);
  if (replacement.pinned) return refuse(`replacement m${replacementId} is pinned`);
  if (replacementUndoDigest(target) !== evidence.replaced_digest || replacementUndoDigest(replacement) !== evidence.replacement_digest) {
    return refuse('one of the two memories has changed since the automatic replacement');
  }
  const canRestore = db.prepare(
    `SELECT 1 FROM memories WHERE id = ?1 ${injectableWhere('', { assumeActive: true, nowSql: '?2' })}`
  ).get(id, now);
  if (!canRestore) return refuse(`m${id} would not be injectable after restore (expired or no longer eligible)`);
  if (db.prepare("SELECT 1 FROM memories WHERE superseded_by = ? AND id != ? AND status = 'superseded' LIMIT 1").get(replacementId, id)) {
    return refuse(`another superseded memory depends on m${replacementId}`);
  }
  const decision = laterReplacementDecision(db, originalAuditId, id, replacementId);
  if (decision) return refuse(`a later decision (${decision.action}, audit ${decision.id}) applies to this pair`);

  restoreReplacedRow(db, id, replacementId, now);
  const { rows } = changeDecayStatusInTxn(db, {
    ids: [replacementId], from: [replacement.decay_status], to: 'archived',
    action: 'memory_replacement_undo_archived', now
  });
  if (rows.length !== 1) throw new Error(`replacement changed during revert: ${replacementId}`);
  writeAuditMany(db, 'memory_replacement_reverted', [id, replacementId], {
    replaced_id: id, replacement_id: replacementId, original_audit_id: originalAuditId
  });
  rebuildInjectionCachesOf(db, [target, replacement]);
  return { status: 'replacement_undone', id, replacementId };
}

// Fact supersession (spec 2026-12-02 §2): the undo of supersedeMemory, inside cmdRevert's transaction.
function revertReplacement(db, target) {
  const replacementId = Number(target.superseded_by);
  const receipt = readReplacementReceipt(db, target.id, replacementId);
  if (!receipt) {
    db.exec('ROLLBACK');
    return refuse('replacement audit is missing or does not match');
  }

  if (receipt.details.by === 'converge') {
    const result = undoAutomaticReplacement(db, target, replacementId, receipt.id, receipt.details.undo);
    db.exec(result.status === 'unsupported' ? 'ROLLBACK' : 'COMMIT');
    return result;
  }

  restoreReplacedRow(db, target.id, replacementId, Date.now());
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

    const revertAuditId = writeAudit(db, 'memory_reverted', memoryId, {
      restored_ids: sourceIds,
      merge_version: Number(target.version)
    });
    // Keep the existing output receipt intact; name the actual restored rows so later decisions can find their history.
    writeAuditMany(db, MERGE_SOURCES_RESTORED, sourceIds, { merge_id: memoryId, revert_audit_id: revertAuditId });
    db.exec('COMMIT');
    rebuildInjectionCache(db, target.project_key ?? null);
    return { status: 'reverted', id: memoryId, restoredIds: sourceIds };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}
