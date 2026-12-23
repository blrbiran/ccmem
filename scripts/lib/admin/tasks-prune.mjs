import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { CliError } from '../cli-intent.mjs';
import { createMigrationBackup, DB_BUSY_TIMEOUT_MS, getDbPath } from '../db.mjs';

const DAY_MS = 86_400_000;
// #507: shared with daily_maintenance's retention (scripts/lib/retention.mjs), so the CLI and the daemon prune the same rows.
export const TASKS_PRUNE_ELIGIBLE = `(status = 'failed' AND finished_at < ?) OR (status = 'success' AND finished_at < ?)`;

export function cmdAdminTasksPrune({ failedDays, successDays, apply = false }) {
  const file = getDbPath();
  if (!existsSync(file)) throw new CliError(`no ccmem database at ${file}`, { exitCode: 64 });
  const now = Date.now();
  const cutoffs = [now - failedDays * DAY_MS, now - successDays * DAY_MS];
  const eligible = TASKS_PRUNE_ELIGIBLE;
  const db = new DatabaseSync(file, { readOnly: !apply });
  try {
    db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`);
    if (apply) db.exec('BEGIN IMMEDIATE');
    const counts = db.prepare(
      `SELECT COUNT(*) FILTER (WHERE status = 'failed') AS failed,
              COUNT(*) FILTER (WHERE status = 'success') AS success
       FROM tasks WHERE ${eligible}`
    ).get(...cutoffs);
    let backup = null;
    if (apply) {
      if (counts.failed || counts.success) {
        backup = createMigrationBackup(file, null, { prune: false });
        if (!backup) throw new Error('could not back up the ccmem database');
        db.prepare(`DELETE FROM tasks WHERE ${eligible}`).run(...cutoffs);
      }
      db.exec('COMMIT');
    }
    return { ...counts, apply, backup };
  } finally {
    // Closing also rolls back an uncommitted deletion if backup or SQL failed.
    db.close();
  }
}
