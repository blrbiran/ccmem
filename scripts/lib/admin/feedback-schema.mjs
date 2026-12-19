import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ensureSchema, getSchemaVersion, latestMigrationVersion } from '../db.mjs';

const COMMENTS_AND_QUOTES = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/;
// Skip only SQLite layout: JavaScript's \s would also skip U+00A0, which is an identifier character.
const NON_LAYOUT = /[^ \t\n\f\r]/;
const REPAIR_TOKENS = new RegExp(`${COMMENTS_AND_QUOTES.source}|\\w+|${NON_LAYOUT.source}`, 'g');
// SQLite also recognizes a BOM at the start of a token (not within an identifier) and vertical-tab layout.
const CHECK_TOKENS = new RegExp(`${COMMENTS_AND_QUOTES.source}|\\uFEFF|[\\w$\\u0080-\\uFFFF]+|[^ \\t\\n\\v\\f\\r]`, 'g');

function schemaTokens(sql, pattern) {
  return (sql.match(pattern) ?? []).filter(token => !token.startsWith('--') && !token.startsWith('/*'));
}

export function normalizeSchemaSql(sql) {
  return schemaTokens(sql, REPAIR_TOKENS)
    .map((token) => /^\w/.test(token) ? token.toLowerCase() : token)
    .join(' ');
}

function checkClauses(sql) {
  // Unlike exact repair's historical normalization, this scanner keeps '$' and non-ASCII identifier bytes
  // together, and folds only ASCII in unquoted tokens (SQLite's identifier case behavior).
  const tokens = schemaTokens(sql, CHECK_TOKENS).filter(token => token !== '﻿')
    .map(token => /^[\w$\u0080-￿]/.test(token) ? token.replace(/[A-Z]/g, ch => ch.toLowerCase()) : token);
  if (tokens[0] !== 'create' || tokens[1] !== 'table' || tokens[3] !== '(') return null;

  const clauses = [];
  let depth = 1;
  let start = -1;
  // A CHECK can only start at table-body depth. A parenthesized default or expression is deeper, and
  // quote/comment spans cannot change depth or contribute a CHECK keyword.
  for (let i = 4; i < tokens.length; i++) {
    const token = tokens[i];
    if (depth === 1 && token === 'check' && tokens[i + 1] === '(') start = i;
    if (token === '(') depth++;
    if (token === ')') {
      if (--depth === 0) return clauses;
      if (depth === 1 && start !== -1) {
        clauses.push(tokens.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return null;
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

// Spec rev3 R3.9 / N4: a registered legacy text has the shipped layout, so the daemon can rebuild it at its next start.
const DAEMON_REBUILDS = (table) => `the ccmem daemon can rebuild ${table} to the shipped definition at its next start (backup `
  + `first); \`ccmem admin repair-legacy-schema --table ${table} --dry-run\` shows whether it will.`;
const LEGACY_MESSAGES = {
  memory_feedback: 'memory_feedback matches the v0.2 design document\'s definition: its injection_source CHECK admits '
    + 'only \'user_prompt_submit\' and \'session_start\', so it refuses summarize_pending judgment writes. '
    + '`ccmem admin migrate` leaves that CHECK in place; ' + DAEMON_REBUILDS('memory_feedback'),
  tasks: 'tasks uses the legacy status CHECK on the shipped column layout. The status CHECK admits only \'queued\', '
    + '\'running\', \'success\', \'failed\' and \'superseded\'. A summarize task that should settle \'skipped\' is '
    + 'recorded \'failed\', with the reason kept in error_excerpt. `ccmem admin migrate` leaves that CHECK in place; '
    + DAEMON_REBUILDS('tasks')
};

/** The table's writable layout: its `pragma_table_list` row and its `pragma_table_xinfo` columns. */
// Direct PRAGMA statements, not the pragma_table_* table-valued functions: a catalog object with such a name could shadow
// a function in SELECT, never a PRAGMA. `name` is always a fixed table name of the caller, quoted here anyway.
export function tableLayout(db, name) {
  const quoted = `"${name.replaceAll('"', '""')}"`;
  const listed = db.prepare(`PRAGMA main.table_list(${quoted})`).all().find((row) => row.schema === 'main' && row.name === name);
  return {
    table: listed ? { type: listed.type, ncol: listed.ncol, wr: listed.wr, strict: listed.strict } : undefined,
    columns: db.prepare(`PRAGMA main.table_xinfo(${quoted})`).all().sort((a, b) => a.cid - b.cid)
  };
}

// Spec 2026-12-19-daemon-schema-repair-design.md rev3 R3.1/R3.8/R3.10: the facts a rebuild must not change are the table
// kind (ncol, WITHOUT ROWID, STRICT) and, per position, each column's name, exact declared type, primary key and
// hidden-ness. NOT NULL and DEFAULT are constraints and converge. The repair's gates and the diagnosis both ask this.
const LAYOUT_FIELDS = ['cid', 'name', 'type', 'pk', 'hidden'];
export function convergibleLayout(live, shipped) {
  if (!live?.table || !shipped?.table || !isDeepStrictEqual(live.table, shipped.table)) return false;
  if (live.columns.length !== shipped.columns.length) return false;
  return live.columns.every((column, index) => LAYOUT_FIELDS.every((field) => column[field] === shipped.columns[index][field]));
}

function tableDefinition(db, table) {
  return db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table)?.sql || null;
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
  const expectedSql = tableDefinition(reference, table);
  if (!expectedSql) throw new Error(`migrations did not create ${table}`);
  const actualSql = tableDefinition(db, table);
  const actual = actualSql == null ? null : normalizeSchemaSql(actualSql);
  if (actual === normalizeSchemaSql(expectedSql)) return { status: 'match' };
  if (actual != null && KNOWN_LEGACY_SHAPES[table].includes(actual)) {
    return { status: 'known_legacy', message: LEGACY_MESSAGES[table] };
  }
  const problem = actual == null ? 'is missing' : 'definition differs (check its columns or CHECK constraints)';
  const difference = schemaDifference(db, reference, table, actualSql === null);
  // Spec 2026-12-19-daemon-schema-repair-design.md rev2 R2.9: the shipped columns with other constraints is what the
  // daemon repairs at start (its index and ledger gates permitting); anything else still needs a person.
  const columnsMatch = actual != null && convergibleLayout(tableLayout(db, table), tableLayout(reference, table));
  const verdict = {
    status: 'mismatch',
    message: columnsMatch
      ? `${table} has the shipped columns but other constraints; ${DAEMON_REBUILDS(table)}`
      : `${table} ${problem} compared with the shipped migrations; it is not a known legacy shape. `
        + 'Back up the database and ask a ccmem maintainer to help repair it.'
  };
  if (differences) {
    verdict.difference = difference;
    const liveChecks = actualSql == null ? null : checkClauses(actualSql);
    const shippedChecks = checkClauses(expectedSql);
    if (liveChecks !== null && shippedChecks !== null && !isDeepStrictEqual(liveChecks, shippedChecks)) {
      verdict.difference.checkConstraintsDiffer = true;
    }
  }
  return verdict;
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
