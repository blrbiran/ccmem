import { rebuildInjectionCache } from '../injection-cache.mjs';
import { runInTransaction } from '../db.mjs';
import { changeDecayStatusInTxn, UNARCHIVED_BY_PERSON } from '../lifecycle.mjs';
import { parseMemoryId } from '../memory-id.mjs';
import { readReplacementReceipt } from '../supersede.mjs';

const refuse = (reason) => ({ status: 'refused', reason });

/**
 * Where an archived row was before the archive: the newest audit that moved it out of another status. `forget` on a row
 * that was already archived names `archived`, so the search goes past it. Rows archived before audits named every moved
 * row (`details.lifecycle`) carry `previous_decay_status`, or nothing.
 */
function beforeArchive(db, id) {
  const audits = db.prepare(
    `SELECT a.action, a.details FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE t.mem_id = ? ORDER BY a.id DESC`
  ).all(id);
  let action = null;
  for (const audit of audits) {
    let details;
    try { details = JSON.parse(audit.details ?? '{}') ?? {}; } catch { continue; }
    const from = Object.entries(details.lifecycle?.from ?? {}).find(([, ids]) => ids.includes(id))?.[0] ?? details.previous_decay_status;
    if (typeof from !== 'string') continue;
    action ??= audit.action;
    if (from !== 'archived') return { action, status: from };
  }
  return { action, status: null };
}

/**
 * `ccmem unarchive`: the undo of any archive of one memory, whoever made it. A memory taken out of quarantine by the
 * archive goes back there (`ccmem resurrect --quarantined` decides about it); one the stale checks had hidden comes back
 * live, because the person has just overruled them, and they never flag it again (lifecycle.mjs). A date that has passed
 * is dropped, or tomorrow's maintenance would archive the row again.
 */
export function cmdUnarchive(db, { id }) {
  const memoryId = parseMemoryId(id);
  const outcome = runInTransaction(db, () => {
    const row = memoryId === null ? undefined : db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId);
    if (!row) return null;
    if (row.decay_status !== 'archived') return refuse(`it is ${row.decay_status}, not archived`);
    const before = beforeArchive(db, memoryId);
    if (before.action?.startsWith('orca_correction_')) return refuse('Orca withdrew or replaced this correction; reopen it there');

    const now = Date.now();
    const to = ['quarantine', 'probation'].includes(before.status) ? before.status : 'active';
    const undated = db.prepare(
      "UPDATE memories SET expires_at = NULL, expire_reason = 'kept' WHERE id = ? AND expires_at <= ?"
    ).run(memoryId, now).changes === 1;
    const { auditId } = changeDecayStatusInTxn(db, {
      ids: [memoryId], from: ['archived'], to, action: UNARCHIVED_BY_PERSON,
      details: { archived_by: before.action, ...(undated ? { dropped_expires_at: row.expires_at } : {}) }, now
    });
    const supersededBy = row.status === 'superseded' ? row.superseded_by : null;
    const automaticReplacement = supersededBy != null && readReplacementReceipt(db, memoryId, supersededBy)?.details.by === 'converge';
    return { status: 'restored', id: memoryId, restoredTo: to, undated, supersededBy, automaticReplacement, auditId, projectKey: row.project_key ?? null };
  });
  if (outcome?.status === 'restored') rebuildInjectionCache(db, outcome.projectKey);
  return outcome;
}
