import { DatabaseSync } from 'node:sqlite';
import { ensureSchema, getSchemaVersion, latestMigrationVersion } from '../db.mjs';

export function normalizeSchemaSql(sql) {
  // Keep quoted bytes intact and skip only SQLite layout and comments. JavaScript's \s would also skip U+00A0,
  // which SQLite accepts inside a column name.
  return (sql.match(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\w+|[^ \t\n\f\r]/g) ?? [])
    .filter((token) => !token.startsWith('--') && !token.startsWith('/*'))
    .map((token) => /^\w/.test(token) ? token.toLowerCase() : token)
    .join(' ');
}

// Observation #635: the v0.2 design-doc table (docs/ccmem-design.md, memory_feedback) after migration 024's
// add/copy/drop/rename leaves `agent` before the table-level CHECKs. Frozen: a future migration must not move the
// "legacy" definition along with the shipped one.
const DESIGN_DOC_FEEDBACK_WITH_AGENT = `CREATE TABLE memory_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  injection_source TEXT NOT NULL,
  injected_ids TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'unknown',
  outcome_locked INTEGER NOT NULL DEFAULT 0,
  evidence TEXT,
  recorded_at INTEGER NOT NULL,
  agent TEXT CHECK (agent IS NULL OR agent IN ('claude-code','codex','omp','pi')),
  CHECK (injection_source IN ('user_prompt_submit', 'session_start')),
  CHECK (outcome IN ('unknown',
                     'helpful', 'helpful_implicit',
                     'unhelpful', 'unhelpful_partial', 'unhelpful_unattributed'))
)`;

// Observation #661: the shipped 001/010/021 column layout with the archived status CHECK appended, exactly as the
// coordinator's ledger cites it. The design document's nullable `attempts DEFAULT 0` is deliberately not an entry.
const SHIPPED_TASKS_WITH_STATUS_CHECK = `CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload TEXT,
  scheduled_for INTEGER NOT NULL,
  enqueued_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  error_excerpt TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  reclaimed_ms INTEGER,
  CHECK (status IN ('queued', 'running', 'success', 'failed', 'superseded'))
)`;

const KNOWN_LEGACY_SHAPES = {
  memory_feedback: [normalizeSchemaSql(DESIGN_DOC_FEEDBACK_WITH_AGENT)],
  tasks: [normalizeSchemaSql(SHIPPED_TASKS_WITH_STATUS_CHECK)]
};

const LEGACY_MESSAGES = {
  memory_feedback: 'memory_feedback matches the v0.2 design document\'s definition: its injection_source CHECK admits '
    + 'only \'user_prompt_submit\' and \'session_start\', so it refuses summarize_pending judgment writes. '
    + '`ccmem admin migrate` leaves that CHECK in place. Back up the database and ask a ccmem maintainer to help.',
  tasks: 'tasks uses the legacy status CHECK on the shipped column layout. The status CHECK admits only \'queued\', '
    + '\'running\', \'success\', \'failed\' and \'superseded\'. A summarize task that should settle \'skipped\' is '
    + 'recorded \'failed\', with the reason kept in error_excerpt. `ccmem admin migrate` leaves that CHECK in place. '
    + 'Back up the database and ask a ccmem maintainer to help.'
};

function tableDefinition(db, table) {
  const sql = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table)?.sql;
  return sql ? normalizeSchemaSql(sql) : null;
}

/** Build one migrated reference for both tables. The caller owns the open connection. */
export function buildMigrationSchemaReference() {
  const reference = new DatabaseSync(':memory:');
  try {
    ensureSchema(reference);
    return reference;
  } catch (error) {
    reference.close();
    throw error;
  }
}

function schemaDifference(db, reference, table, tableMissing) {
  // Names come from KNOWN_LEGACY_SHAPES, never the catalog. A direct PRAGMA is not shadowable by a table named
  // pragma_table_xinfo; the main qualifier also keeps TEMP objects out. On a catalog miss do not inspect a view or alias.
  const metadata = `PRAGMA main.table_xinfo(${table})`;
  const shipped = reference.prepare(metadata).all();
  const live = new Map((tableMissing ? [] : db.prepare(metadata).all()).map(column => [column.name, column]));
  const fieldsByName = { ordinal: 'cid', type: 'type', notNull: 'notnull', default: 'dflt_value', primaryKey: 'pk', hidden: 'hidden' };
  const missingColumns = [], changedColumns = [];
  for (const column of shipped) {
    const { name } = column;
    const observed = live.get(name);
    if (!observed) missingColumns.push(name);
    else {
      const fields = Object.keys(fieldsByName).filter(field => observed[fieldsByName[field]] !== column[fieldsByName[field]]);
      if (fields.length) changedColumns.push({ name, fields });
    }
  }
  return { tableMissing, definitionDiffers: true, missingColumns,
    extraColumnCount: live.size - shipped.length + missingColumns.length, changedColumns };
}

function describeShape(db, table, reference, differences) {
  if (!reference) return { status: 'not_checked', message: `${table} shape check requires the current schema version` };
  const expected = tableDefinition(reference, table);
  if (!expected) throw new Error(`migrations did not create ${table}`);
  const actual = tableDefinition(db, table);
  if (actual === expected) return { status: 'match' };
  if (actual != null && KNOWN_LEGACY_SHAPES[table].includes(actual)) {
    return { status: 'known_legacy', message: LEGACY_MESSAGES[table] };
  }
  const difference = actual == null ? 'is missing' : 'definition differs (check its columns or CHECK constraints)';
  return {
    status: 'mismatch',
    message: `${table} ${difference} compared with the shipped migrations; it is not a known legacy shape. `
      + 'Back up the database and ask a ccmem maintainer to help repair it.',
    ...(differences ? { difference: schemaDifference(db, reference, table, actual === null) } : {})
  };
}

/** Both `memory_feedback` and `tasks` shape verdicts for diagnosis and explicit repair. */
export function describeMigrationSchemas(db, reference, { differences = false } = {}) {
  // An outer caller can already own a read or write transaction. A savepoint takes no write lock and preserves it.
  // Compare the version, catalog and column flags in one snapshot, not on opposite sides of a migration.
  if (differences) db.exec('SAVEPOINT ccmem_schema_diagnosis');
  let ownedReference;
  try {
    const version = differences
      ? db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='schema_meta'").get()
        ? db.prepare('SELECT version FROM main.schema_meta LIMIT 1').get()?.version
        : 0
      : getSchemaVersion(db);
    const pending = version !== latestMigrationVersion();
    if (!pending && !reference) ownedReference = buildMigrationSchemaReference();
    const current = pending ? null : reference ?? ownedReference;
    return Object.fromEntries(Object.keys(KNOWN_LEGACY_SHAPES).map(table => [
      `${table}_schema`, describeShape(db, table, current, differences)
    ]));
  } finally {
    try { ownedReference?.close(); }
    finally { if (differences) db.exec('RELEASE ccmem_schema_diagnosis'); }
  }
}
