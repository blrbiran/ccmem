import { writeAudit } from './audit.mjs';
import { createMigrationBackup, getDbPath } from './db.mjs';

// The refiner used to store a model's answer whole when the model wrapped its text once more, so memories read
// `{"content":"..."}` (fixed in content-refiner.mjs). This takes the text out once per store, behind this config_kv marker.
export const REPAIR_MARKER = 'repair.wrapped_content_v1';

// Only an object whose single key is `content` with text in it: any other key may be what was meant.
const WRAPPED = `SELECT id, trim(json_extract(content, '$.content')) AS text FROM memories
  WHERE CASE WHEN json_valid(content) THEN json_type(content) = 'object' AND json_type(content, '$.content') = 'text'
    AND (SELECT count(*) FROM json_each(content)) = 1 AND trim(json_extract(content, '$.content')) <> '' ELSE 0 END`;

/**
 * The words do not change and the search index follows through the content triggers. The vectors were taken from the wrapped
 * text, so they are dropped and vec_backfill (later in the same maintenance) makes them again. A verified backup comes
 * first; when it fails the repair is skipped (audited) and the next daily run retries.
 */
export function runWrappedContentRepairOnce(db, { dbPath = getDbPath() } = {}) {
  if (db.prepare('SELECT 1 FROM config_kv WHERE key = ?').get(REPAIR_MARKER)) return { ran: false, skipped: 'already_applied' };

  let backup = null;
  if (db.prepare(`${WRAPPED} LIMIT 1`).get()) {
    // VACUUM INTO cannot run inside a transaction, so the backup comes before BEGIN.
    try {
      backup = createMigrationBackup(dbPath, db);
    } catch (error) {
      writeAudit(db, 'repair_wrapped_content_error', null, { error: String(error?.message ?? error).slice(0, 200) });
      return { ran: false, skipped: 'backup_failed' };
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    const rows = db.prepare(WRAPPED).all();
    const update = db.prepare('UPDATE memories SET content = ?, embedding = NULL, embedding_sig = NULL, updated_at = ? WHERE id = ?');
    for (const { id, text } of rows) update.run(text, now, id);
    db.prepare('INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)').run(REPAIR_MARKER, String(rows.length), now);
    // The ids go in the details, not in the audit targets: queries there read the latest decision about a memory, and this is none.
    if (rows.length) writeAudit(db, 'memory_content_unwrapped', null, { count: rows.length, ids: rows.map((row) => row.id), backup });
    db.exec('COMMIT');
    return { ran: true, unwrapped: rows.length, backup };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
