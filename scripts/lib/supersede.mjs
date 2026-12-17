import { writeAuditMany } from './audit.mjs';
import { injectableWhere } from './injectable.mjs';
import { rebuildInjectionCache } from './injection-cache.mjs';

// Fact supersession (spec 2026-12-02-fact-supersession-design.md §2, Revision 1): the only writer that retires one
// memory in favour of another. Every caller -- `save --replaces`, `resurrect --contradictions` keep_a/keep_b and the
// contradiction resolver -- goes through here, so the scope rule, the guarded write and the `memory_replaced` audit
// that `revert` reads back are written one way.

function refused(message, reason) {
  return Object.assign(new Error(`ccmem: refused supersede (${message})`), { exitCode: 64, code: 'CCMEM_REPLACES_REFUSED', ...(reason ? { reason } : {}) });
}

/**
 * R1.4: same scope and project, or a global replacement for a project row. A project row never retires a global one
 * (it would vanish from every other project), and one project never retires another's row.
 */
export function scopeAllows(oldRow, newRow) {
  if (newRow.scope === 'global') {
    return oldRow.scope === 'global' || oldRow.scope === 'project';
  }
  return oldRow.scope === 'project' && newRow.scope === 'project'
    && (oldRow.project_key ?? null) === (newRow.project_key ?? null);
}

/**
 * Must run inside the caller's transaction. No JS precheck of the old row's status: the guarded UPDATE is the only
 * status check (R1.5), so a row that changed after the caller read it is refused here, not overwritten.
 * Returns the old row's scope for the caller's cache rebuild.
 */
export function supersedeInTxn(db, { oldId, newId, by, alertId = null }) {
  const oldNum = Number(oldId);
  const newNum = Number(newId);
  if (oldNum === newNum) {
    throw refused(`m${oldNum} cannot replace itself`);
  }
  const oldRow = db.prepare('SELECT id, scope, project_key FROM memories WHERE id = ?').get(oldNum);
  if (!oldRow) {
    throw refused(`m${oldNum}: no such memory`);
  }
  const newRow = db.prepare(`SELECT id, scope, project_key FROM memories WHERE id = ? ${injectableWhere()}`).get(newNum);
  if (!newRow) {
    throw refused(`replacement m${newNum} is not an injectable memory`, 'replacement_not_injectable');
  }
  if (!scopeAllows(oldRow, newRow)) {
    throw refused(`m${newNum} (${newRow.scope}${newRow.project_key ? ` ${newRow.project_key}` : ''}) may not replace m${oldNum} (${oldRow.scope}${oldRow.project_key ? ` ${oldRow.project_key}` : ''})`);
  }
  const updated = db.prepare(
    `UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ?
     WHERE id = ? AND status = 'active'`
  ).run(newNum, Date.now(), oldNum);
  if (Number(updated.changes) !== 1) {
    throw refused(`m${oldNum} is not active`);
  }
  writeAuditMany(db, 'memory_replaced', [oldNum, newNum], {
    replaced_id: oldNum,
    replacement_id: newNum,
    by,
    ...(alertId == null ? {} : { alert_id: Number(alertId) })
  });
  return { scope: oldRow.scope, project_key: oldRow.project_key ?? null };
}

/** One transaction: the status write and its audit land together or not at all; then the old row's cache is rebuilt. */
export function supersedeMemory(db, args) {
  db.exec('BEGIN IMMEDIATE');
  let result;
  try {
    result = supersedeInTxn(db, args);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  rebuildInjectionCache(db, result.scope === 'global' ? null : result.project_key);
  return result;
}
