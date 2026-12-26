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
  const found = [...sql.matchAll(CHECK_TOKENS)].filter(([token]) => token !== '﻿' && !token.startsWith('--') && !token.startsWith('/*'));
  const tokens = found.map(([token]) => /^[\w$\u0080-￿]/.test(token) ? token.replace(/[A-Z]/g, ch => ch.toLowerCase()) : token);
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
        // `condition`: the parenthesized expression as written, which SQLite can evaluate; the tokens only compare.
        clauses.push({ tokens: tokens.slice(start, i + 1), condition: sql.slice(found[start + 1].index, found[i].index + 1) });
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

// Observation #661: the shipped 001/010/021/027 column layout with the archived status CHECK appended, exactly as the
// coordinator's ledger cites it. The design document's nullable `attempts DEFAULT 0` is deliberately not an entry.
// SQLite adds a column before the table constraints, so 027 leaves `outcome` ahead of the CHECK; a store at that version
// without the column is damaged, not legacy.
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
  outcome TEXT,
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
    + '`ccmem admin migrate` leaves that CHECK in place; ',
  tasks: 'tasks uses the legacy status CHECK on the shipped column layout. The status CHECK admits only \'queued\', '
    + '\'running\', \'success\', \'failed\' and \'superseded\'. A summarize task that should settle \'skipped\' is '
    + 'recorded \'failed\', with the reason kept in error_excerpt. `ccmem admin migrate` leaves that CHECK in place; '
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

/** A table's indexes as `pragma_index_list` sees them, with their stored SQL (null for a table constraint's index). */
export function tableIndexes(db, name) {
  return db.prepare(`
    SELECT i.name, i."unique", i.origin, i.partial, s.type, s.tbl_name, s.sql
    FROM pragma_index_list(?, 'main') AS i
    LEFT JOIN main.sqlite_schema AS s ON s.name = i.name AND s.type = 'index'
    ORDER BY i.name COLLATE BINARY
  `).all(name);
}

export function normalizedIndexes(indexes) {
  return indexes.map((index) => ({ ...index, sql: index.sql == null ? index.sql : normalizeSchemaSql(index.sql) }));
}

const sameIndex = (a, b) => a.unique === b.unique && a.origin === b.origin && a.partial === b.partial
  && (a.sql == null ? null : normalizeSchemaSql(a.sql)) === (b.sql == null ? null : normalizeSchemaSql(b.sql));

// Spec rev4 R4.1: how a table's indexes differ from the shipped ones, by name only (never SQL).
export function indexDifference(live, shipped) {
  const byName = new Map(live.map((index) => [index.name, index]));
  const shippedNames = new Set(shipped.map(({ name }) => name));
  return {
    missing: shipped.filter(({ name }) => !byName.has(name)).map(({ name }) => name),
    extra: live.filter(({ name }) => !shippedNames.has(name)).map(({ name }) => name),
    changed: shipped.filter((index) => byName.has(index.name) && !sameIndex(byName.get(index.name), index)).map(({ name }) => name)
  };
}

export const indexDifferenceIsEmpty = ({ missing, extra, changed }) => missing.length + extra.length + changed.length === 0;

/**
 * Spec rev4 R4.1/R4.8/R4.9: a rebuild converges the table's indexes to the shipped ones and is refused only when a shipped
 * unique index is missing or changed (a damaged store; its rows may not satisfy it) or a shipped index name is held by
 * another table's object (CREATE INDEX would fail after the backup). Returns null or `{ reason, message }`.
 */
function indexBlocker(db, reference, table) {
  const live = tableIndexes(db, table);
  const byName = new Map(live.map((index) => [index.name, index]));
  for (const index of tableIndexes(reference, table)) {
    if (!index.unique) continue;
    const observed = byName.get(index.name);
    if (!observed || !sameIndex(observed, index)) {
      return { reason: `unique_index_${table}`, message: `${table} is missing the shipped unique index ${index.name}, or it differs; the store looks damaged.` };
    }
  }
  for (const index of tableIndexes(reference, table)) {
    if (index.sql == null) continue;
    const holder = db.prepare('SELECT tbl_name FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE LIMIT 1').get(index.name);
    if (holder && holder.tbl_name.toLowerCase() !== table.toLowerCase()) {
      return { reason: `index_name_${table}`, message: `The shipped index name ${index.name} of ${table} is held by an object of ${holder.tbl_name}.` };
    }
  }
  return null;
}

/** The shipped CHECK a stored row does not satisfy, as SQL, or null. The rebuild's copy would stop on that row. */
function violatedCheck(db, reference, table) {
  // A CHECK holds unless it is false, so a NULL result passes; NOT(NULL) is not true either.
  return (checkClauses(tableDefinition(reference, table)) ?? []).map(({ condition }) => condition)
    .find((check) => db.prepare(`SELECT 1 FROM main.${table} WHERE NOT ${check} LIMIT 1`).get() !== undefined) ?? null;
}

const isAutoincrement = (sql) => /\bautoincrement\b/.test(normalizeSchemaSql(sql));

/** Only an AUTOINCREMENT table has a sequence, at or past its highest rowid; anything else is state to look at (rev5 R5.2). */
export function sequenceState(db, reference, table) {
  const count = db.prepare(`SELECT count(*) AS rows, max(rowid) AS maxId FROM main.${table}`);
  count.setReadBigInts(true);
  const { rows, maxId } = count.get();
  const sequence = db.prepare('SELECT name, seq FROM main.sqlite_sequence WHERE name = ? COLLATE NOCASE LIMIT 2');
  sequence.setReadBigInts(true);
  const entries = sequence.all(table);
  const entry = entries[0];
  const valid = entries.length <= 1 && (isAutoincrement(tableDefinition(reference, table)) ? Boolean(entry) || rows === 0n : entry === undefined)
    && (!entry || (entry.name === table && typeof entry.seq === 'bigint' && entry.seq >= 0n && (maxId === null || entry.seq >= maxId)));
  return { valid, rows: rows.toString(), sequence: entry?.seq.toString() ?? null };
}

/**
 * Why a table with the shipped columns still cannot be rebuilt, as `{ reason, message }`, or null. Asked before the backup;
 * the repair's gate and the diagnosis both ask it, so the diagnosis promises a rebuild only when one will happen.
 */
export function rebuildBlocker(db, reference, table) {
  const index = indexBlocker(db, reference, table);
  if (index) return index;
  if (!sequenceState(db, reference, table).valid) {
    return { reason: `sequence_${table}`, message: `${table} has missing, invalid or ambiguous sqlite_sequence state.` };
  }
  const check = violatedCheck(db, reference, table);
  return check && { reason: `rows_${table}`, message: `${table} has rows the shipped CHECK ${check} does not admit.` };
}

function tableDefinition(db, table) {
  return db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(table)?.sql || null;
}

/** The tables that say which schema a store has. A rebuild trusts them, so it requires them exact and never rebuilds them. */
export const METADATA_TABLES = ['schema_meta', 'daemon_lock', 'config_kv', 'schema_migrations'];

/**
 * Rev5 R5.1: the tables a rebuild can converge, read from the shipped schema itself: every ordinary table with rowids that
 * is not metadata. `PRAGMA table_list` types FTS5's tables `virtual` and `shadow`, and SQLite's own tables are named apart.
 */
export function repairableTables(reference) {
  return reference.prepare('PRAGMA main.table_list').all()
    .filter(({ schema, name, type, wr }) => schema === 'main' && type === 'table' && wr === 0
      && !name.startsWith('sqlite_') && !METADATA_TABLES.includes(name))
    .map(({ name }) => name).sort();
}

/** Build one migrated reference for every table. The caller owns the open connection. */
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
  // Names come from the shipped reference, never the live catalog. A direct PRAGMA is not shadowable by a table named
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

// Spec rev4 R4.3/I9: the "daemon can rebuild" wording appears exactly when the repair's gates admit the table.
function rebuildWording(db, reference, table) {
  const blocker = rebuildBlocker(db, reference, table);
  return blocker ? `${blocker.message} Back up the database and ask a ccmem maintainer to help repair it.` : DAEMON_REBUILDS(table);
}

function describeShape(db, table, reference, differences) {
  if (!reference) return { status: 'not_checked', message: `${table} shape check requires the current schema version` };
  const expectedSql = tableDefinition(reference, table);
  if (!expectedSql) throw new Error(`migrations did not create ${table}`);
  const actualSql = tableDefinition(db, table);
  const actual = actualSql == null ? null : normalizeSchemaSql(actualSql);
  // Rev4 R4.3: with differences, every verdict names how the table's indexes differ from the shipped ones (names only).
  const indexes = differences && actualSql != null ? { indexes: indexDifference(tableIndexes(db, table), tableIndexes(reference, table)) } : {};
  if (actual === normalizeSchemaSql(expectedSql)) return { status: 'match', ...indexes };
  if (actual != null && KNOWN_LEGACY_SHAPES[table]?.includes(actual)) {
    return { status: 'known_legacy', message: `${LEGACY_MESSAGES[table]}${rebuildWording(db, reference, table)}`, ...indexes };
  }
  const problem = actual == null ? 'is missing' : 'definition differs (check its columns or CHECK constraints)';
  const difference = schemaDifference(db, reference, table, actualSql === null);
  // Spec rev2 R2.9 / rev3 R3.9 / rev4 R4.3: the shipped columns with other constraints is what the daemon repairs at start
  // (its unique-index, ledger and NULL gates permitting); anything else still needs a person.
  const columnsMatch = actual != null && convergibleLayout(tableLayout(db, table), tableLayout(reference, table));
  const verdict = {
    status: 'mismatch',
    message: columnsMatch
      ? `${table} has the shipped columns but other constraints; ${rebuildWording(db, reference, table)}`
      : `${table} ${problem} compared with the shipped migrations; it is not a known legacy shape. `
        + 'Back up the database and ask a ccmem maintainer to help repair it.',
    ...indexes
  };
  if (differences) {
    verdict.difference = difference;
    const checks = (sql) => checkClauses(sql)?.map(({ tokens }) => tokens) ?? null;
    const liveChecks = actualSql == null ? null : checks(actualSql);
    const shippedChecks = checks(expectedSql);
    if (liveChecks !== null && shippedChecks !== null && !isDeepStrictEqual(liveChecks, shippedChecks)) {
      verdict.difference.checkConstraintsDiffer = true;
    }
  }
  return verdict;
}

/** One `<table>_schema` verdict per repairable table, for the diagnosis and the repair. */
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
    // A pending migration is not run to say that nothing is checked: the names are then the store's own.
    return Object.fromEntries(repairableTables(current ?? db).map(table => [
      `${table}_schema`, describeShape(db, table, current, differences)
    ]));
  } finally {
    try { ownedReference?.close(); }
    finally { if (differences) db.exec('RELEASE ccmem_schema_diagnosis'); }
  }
}
