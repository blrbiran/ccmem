import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { getDbPath } from '../db.mjs';

// #507 criterion 3: "which table is the database's size in?" used to mean hand-writing SQL against global.db (README's
// troubleshooting row). This answers it: per-table row counts and approximate bytes, the file and the WAL sizes. It
// opens its own SQLite read-only connection (SQLITE_OPEN_READONLY), so it cannot write, migrate or change the journal
// mode, and it answers on a store with a pending migration too.

export const DB_STATS_USAGE = 'ccmem admin db-stats [--json]';

const fileBytes = (file) => (existsSync(file) ? statSync(file).size : null);

export function cmdDbStats({ dbPath = getDbPath() } = {}) {
  if (!existsSync(dbPath)) {
    throw new Error(`no database at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const pageSize = Number(db.prepare('PRAGMA page_size').get().page_size);
    const pageCount = Number(db.prepare('PRAGMA page_count').get().page_count);
    const freePages = Number(db.prepare('PRAGMA freelist_count').get().freelist_count);
    // dbstat gives bytes per table and index; a SQLite build without it leaves table sizes unknown (null), and says so.
    let sizes = null;
    try {
      sizes = new Map(db.prepare('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name').all().map((row) => [row.name, Number(row.bytes)]));
    } catch {
      sizes = null;
    }
    const objects = db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name").all();
    const tables = objects.filter((row) => row.type === 'table' && !row.name.startsWith('sqlite_')).map((row) => {
      const indexBytes = sizes
        ? objects.filter((index) => index.type === 'index' && index.tbl_name === row.name).reduce((sum, index) => sum + (sizes.get(index.name) ?? 0), 0)
        : null;
      let rows = null;
      try {
        rows = Number(db.prepare(`SELECT count(*) AS n FROM "${row.name.replaceAll('"', '""')}"`).get().n);
      } catch {
        rows = null; // a virtual table whose module this build lacks
      }
      return { name: row.name, rows, bytes: sizes ? (sizes.get(row.name) ?? 0) : null, index_bytes: indexBytes };
    });
    // README's "database keeps growing" row used to ask for this query by hand: which audit action holds the rows.
    let auditActions = [];
    try {
      auditActions = db.prepare('SELECT action, count(*) AS n FROM audit_log GROUP BY action ORDER BY n DESC, action LIMIT 5').all()
        .map((row) => ({ action: row.action, rows: Number(row.n) }));
    } catch {
      auditActions = [];
    }
    tables.sort((a, b) => (b.bytes ?? 0) + (b.index_bytes ?? 0) - ((a.bytes ?? 0) + (a.index_bytes ?? 0)) || (b.rows ?? 0) - (a.rows ?? 0) || (a.name < b.name ? -1 : 1));
    return {
      path: dbPath,
      file_bytes: fileBytes(dbPath),
      wal_bytes: fileBytes(`${dbPath}-wal`),
      page_size: pageSize,
      page_count: pageCount,
      free_pages: freePages,
      dbstat: sizes !== null,
      tables,
      audit_top_actions: auditActions
    };
  } finally {
    db.close();
  }
}

const mb = (bytes) => (bytes == null ? '-' : `${(bytes / 1048576).toFixed(1)} MB`);

export function formatDbStats(stats) {
  const lines = [
    `database ${stats.path}`,
    `file ${mb(stats.file_bytes)}, WAL ${stats.wal_bytes == null ? 'none' : mb(stats.wal_bytes)}; ${stats.page_count} pages of ${stats.page_size} bytes, ${stats.free_pages} free (${mb(stats.free_pages * stats.page_size)} a VACUUM would return)`,
    stats.dbstat ? '' : 'table sizes unknown: this SQLite build has no dbstat; row counts only',
    '  table                              rows       table    indexes'
  ].filter((line) => line !== '');
  for (const table of stats.tables) {
    lines.push(`  ${table.name.padEnd(28)}${String(table.rows ?? '-').padStart(12)}${mb(table.bytes).padStart(12)}${mb(table.index_bytes).padStart(11)}`);
  }
  if (stats.audit_top_actions.length) {
    lines.push(`audit_log top actions: ${stats.audit_top_actions.map((row) => `${row.action} ${row.rows}`).join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}
