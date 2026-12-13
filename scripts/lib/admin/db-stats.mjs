import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { getDbPath, isMigrationBackupName } from '../db.mjs';

// #507 criterion 3: "which table is the database's size in?" used to mean hand-writing SQL against global.db (README's
// troubleshooting row). This answers it: per-table row counts and approximate bytes, the file and the WAL sizes. It
// opens its own SQLite read-only connection (SQLITE_OPEN_READONLY), so it cannot write, migrate or change the journal
// mode, and it answers on a store with a pending migration too.
//
// #662 adds a backup inventory to the same view. It aggregates owned names from one directory read with lstat; it never
// opens a backup (no integrity check, no repair), never prunes, and never follows a symlink. Retention already
// integrity-checks and ranks backups, so this makes no "prunable" claim; it only reports what is there.

export const DB_STATS_USAGE = 'ccmem admin db-stats [--json]';

const fileBytes = (file) => (existsSync(file) ? statSync(file).size : null);

// A sidecar is a naming observation even when no matching backup remains.
function backupBucket(name, base) {
  if (isMigrationBackupName(name, base)) return 'migration';
  const stem = name.replace(/-(?:wal|shm)$/, '');
  const prefix = `${base}.bak`;
  if (stem !== prefix && !stem.startsWith(`${prefix}.`) && !stem.startsWith(`${prefix}-`)) return null;
  return stem === name ? 'other' : 'sidecars';
}

function emptyBackups(state, reason) {
  return { state, reason, migration: null, other: null, sidecars: null, excluded: null };
}

/**
 * Read-only inventory of the names beside the store. `state` is `listed` when the directory was read,
 * `missing` when it is not there, and `skipped` when it exists but cannot be read -- the last two carry
 * null buckets, because "no backups" and "could not look" must not print the same number.
 */
export function inventoryBackups(dbPath = getDbPath(), { lstat = lstatSync, readdir = readdirSync } = {}) {
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  let names;
  try {
    if (lstatSync(dir).isSymbolicLink()) return emptyBackups('skipped', 'directory-symlink');
    names = readdir(dir, { encoding: 'buffer' });
  } catch (error) {
    if (error.code === 'ENOENT') return emptyBackups('missing', 'directory-missing');
    return emptyBackups('skipped', 'directory-unreadable');
  }

  const excluded = { symlink: 0, directory: 0, unmeasured: 0 };
  const buckets = { migration: { files: 0, bytes: 0 }, other: { files: 0, bytes: 0 }, sidecars: { files: 0, bytes: 0 } };
  for (const rawName of names) {
    const name = rawName.toString('utf8');
    const kind = backupBucket(name, base);
    if (kind === null) continue;
    // A lossy decode can alias a different entry whose name literally contains U+FFFD.
    if (!rawName.equals(Buffer.from(name, 'utf8'))) {
      excluded.unmeasured += 1;
      continue;
    }
    let entry;
    try {
      entry = lstat(path.join(dir, name));
    } catch {
      // Named like a backup but gone or unreadable: count it, do not invent bytes for it.
      excluded.unmeasured += 1;
      continue;
    }
    if (entry.isSymbolicLink()) {
      // A symlink is never followed: its target's bytes are not this backup's bytes.
      excluded.symlink += 1;
      continue;
    }
    if (entry.isDirectory()) {
      excluded.directory += 1;
      continue;
    }
    if (!entry.isFile()) {
      excluded.unmeasured += 1;
      continue;
    }
    const bucket = buckets[kind];
    bucket.files += 1;
    bucket.bytes += entry.size;
  }
  return { state: 'listed', reason: null, ...buckets, excluded };
}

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
      audit_top_actions: auditActions,
      backups: inventoryBackups(dbPath)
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
  lines.push(formatBackupInventory(stats.backups));
  return `${lines.join('\n')}\n`;
}

function formatBackupInventory(backups) {
  if (backups.state === 'missing') return 'backups: not listed (directory missing); no inventory inferred';
  if (backups.state === 'skipped') {
    const reason = backups.reason === 'directory-symlink' ? 'directory is a symlink' : 'directory unreadable';
    return `backups: not listed (${reason}); no safe inference`;
  }
  const counted = backups.migration.files + backups.other.files + backups.sidecars.files;
  const group = (bucket, label) => `${bucket.files} ${label} (${bucket.bytes} bytes)`;
  const notCounted = [
    backups.excluded.symlink ? `${backups.excluded.symlink} symlink` : '',
    backups.excluded.directory ? `${backups.excluded.directory} directory` : '',
    backups.excluded.unmeasured ? `${backups.excluded.unmeasured} unmeasured` : ''
  ].filter(Boolean);
  if (counted === 0 && notCounted.length === 0) return 'backups: none listed; read-only, retention is separate';
  const excluded = notCounted.length ? `not counted: ${notCounted.join(', ')}; ` : '';
  return `backups: ${group(backups.migration, 'migration-pattern')}, ${group(backups.other, 'other')}, ${group(backups.sidecars, 'sidecars')}; ${excluded}read-only, retention is separate`;
}
