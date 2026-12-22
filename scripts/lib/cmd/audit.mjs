import { CliUsageError } from '../cli-intent.mjs';

export async function cmdAuditShow(db, { id }) {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new CliUsageError('audit show id requires a positive safe integer');
  }
  return db?.prepare(`SELECT * FROM audit_log WHERE id = ?`).get(id) ?? null;
}
