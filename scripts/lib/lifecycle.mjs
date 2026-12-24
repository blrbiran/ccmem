import { writeAuditMany } from './audit.mjs';
import { runInTransaction } from './db.mjs';

/** Every status a row can leave for the archive. A person's verdict also accepts `archived`: it is recorded even then. */
export const UNARCHIVED = ['active', 'probation', 'candidate_expire', 'quarantine'];
export const ANY_DECAY_STATUS = [...UNARCHIVED, 'archived'];

/** The automatic batch moves, which `revertBatch` can undo. */
const FLAGGED = 'lifecycle_flagged';
const ARCHIVED = 'lifecycle_archived';
const REVERTED = 'lifecycle_reverted';
/** One archived row a person brought back (cmd/unarchive.mjs). */
export const UNARCHIVED_BY_PERSON = 'memory_unarchived';

/**
 * Tester #799: the only writer of `memories.decay_status` on an existing row (inserts: memory-row.mjs). It moves the rows
 * of `ids` whose current status is in `from` to `to`, and writes one audit that names every moved row and, under
 * `details.lifecycle`, the status each had: `{ from: { active: [12, 13] }, to: 'candidate_expire' }`. No row moved, no audit.
 *
 * Runs inside the caller's IMMEDIATE transaction; `changeDecayStatus` opens one.
 * `quarantined_at` is set on entering quarantine, kept through the archive (a restore needs it) and cleared elsewhere.
 */
export function changeDecayStatusInTxn(db, { ids, from, to, action, details = {}, now = Date.now() }) {
  const which = `id IN (SELECT value FROM json_each(?)) AND decay_status IN (SELECT value FROM json_each(?))`;
  const args = [JSON.stringify(ids), JSON.stringify(from)];
  const rows = db.prepare(`SELECT id, scope, project_key, decay_status FROM memories WHERE ${which} ORDER BY id`).all(...args);
  if (rows.length === 0) return { auditId: null, rows };

  db.prepare(
    `UPDATE memories
     SET decay_status = ?1,
         quarantined_at = CASE
           WHEN ?1 = 'quarantine' AND decay_status != 'archived' THEN ?2
           WHEN ?1 = 'quarantine' THEN COALESCE(quarantined_at, ?2)
           WHEN ?1 = 'archived' THEN quarantined_at
         END,
         updated_at = ?2
     WHERE id IN (SELECT value FROM json_each(?3)) AND decay_status IN (SELECT value FROM json_each(?4))`
  ).run(to, now, ...args);

  const previous = {};
  for (const row of rows) (previous[row.decay_status] ??= []).push(row.id);
  const auditId = writeAuditMany(db, action, rows.map((row) => row.id), { ...details, lifecycle: { from: previous, to } });
  return { auditId, rows };
}

export const changeDecayStatus = (db, change) => runInTransaction(db, () => changeDecayStatusInTxn(db, change));

/**
 * Automatic judgement that active rows are stale: hidden now, archived after the wait. A row a person has restored, from
 * such a batch or from the archive, is never flagged again; the next run would repeat the verdict they just undid.
 */
export function flagForExpiryInTxn(db, { ids, details, now }) {
  const eligible = db.prepare(
    `SELECT value AS id FROM json_each(?) WHERE value NOT IN (
       SELECT t.mem_id FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id WHERE a.action IN ('${REVERTED}', '${UNARCHIVED_BY_PERSON}'))`
  ).all(JSON.stringify(ids)).map((row) => row.id);
  return changeDecayStatusInTxn(db, { ids: eligible, from: ['active'], to: 'candidate_expire', action: FLAGGED, details, now });
}

/** The second half of a flag: the wait is over. */
export function archiveFlaggedInTxn(db, { ids, details, now }) {
  return changeDecayStatusInTxn(db, { ids, from: ['candidate_expire'], to: 'archived', action: ARCHIVED, details, now });
}

/**
 * Undoes one automatic batch. A row goes back to the status the batch took it from when nothing but the lifecycle itself
 * has moved it since: the later lifecycle audits are followed in order, and only the daily archive step and the undo of
 * another batch carry the row along. Any other one (a forget, an expiry date, a quarantine, an earlier undo of this batch)
 * is a later decision about the row and stands. Returns null for an unknown audit, `{ refused }` for one that is no batch.
 */
export function revertBatch(db, batchId) {
  return runInTransaction(db, () => {
    const batch = db.prepare('SELECT action, details FROM audit_log WHERE id = ?').get(batchId);
    if (!batch) return null;
    if (![FLAGGED, ARCHIVED].includes(batch.action)) return { refused: `audit ${batchId} is ${batch.action}, not a lifecycle batch` };

    const { from, to } = JSON.parse(batch.details).lifecycle;
    const reached = new Map(Object.values(from).flat().map((id) => [id, { status: to }]));
    for (const later of db.prepare(
      `SELECT t.mem_id, a.id, a.action, json_extract(a.details, '$.lifecycle.to') AS status, json_extract(a.details, '$.batch_id') AS batch_id
       FROM audit_log_targets t
       JOIN audit_log a ON a.id = t.audit_id
       WHERE t.audit_id > ?1 AND t.mem_id IN (SELECT mem_id FROM audit_log_targets WHERE audit_id = ?1)
         AND json_extract(a.details, '$.lifecycle.to') IS NOT NULL
       ORDER BY a.id`
    ).all(batchId)) {
      const state = reached.get(later.mem_id);
      if (state.decided) continue;
      if (later.action === ARCHIVED || (later.action === REVERTED && later.batch_id !== batchId)) state.status = later.status;
      else state.decided = `${later.action} (audit ${later.id}) decided about it since`;
    }

    const current = db.prepare('SELECT decay_status FROM memories WHERE id = ?');
    const skipped = [];
    const rows = [];
    for (const [previous, ids] of Object.entries(from)) {
      const restorable = ids.filter((id) => {
        const { status, decided } = reached.get(id);
        const now = current.get(id)?.decay_status ?? 'gone';
        const reason = decided ?? (now === status ? null : `it is ${now} now, not ${status}`);
        if (reason) skipped.push({ id, reason });
        return !reason;
      });
      const moved = changeDecayStatusInTxn(db, {
        ids: restorable, from: ANY_DECAY_STATUS, to: previous, action: REVERTED, details: { batch_id: batchId, batch_action: batch.action }
      });
      rows.push(...moved.rows.map((row) => ({ ...row, restored_to: previous })));
    }
    return { rows, skipped };
  });
}
