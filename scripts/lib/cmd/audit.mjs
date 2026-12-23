import { CliUsageError } from '../cli-intent.mjs';

/** The newest audit rows, optionally of one action. */
export function cmdAuditList(db, { action = null, limit = 20 } = {}) {
  return db?.prepare(
    'SELECT id, ts, action, affected_ids, details FROM audit_log WHERE ?1 IS NULL OR action = ?1 ORDER BY id DESC LIMIT ?2'
  ).all(action, limit) ?? [];
}

export async function cmdAuditShow(db, { id }) {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new CliUsageError('audit show id requires a positive safe integer');
  }
  return db?.prepare(`SELECT * FROM audit_log WHERE id = ?`).get(id) ?? null;
}
