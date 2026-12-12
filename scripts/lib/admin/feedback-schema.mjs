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

function describeShape(db, table, expected, pending) {
  // Comparing an older store with today's DDL would mistake a pending migration for drift. Pending wins for both
  // tables, and the catalogue lookup never runs before this gate.
  if (pending) {
    return { status: 'not_checked', message: `${table} shape check requires the current schema version` };
  }
  const actual = tableDefinition(db, table);
  if (actual === expected) return { status: 'match' };
  if (actual != null && KNOWN_LEGACY_SHAPES[table].includes(actual)) {
    return { status: 'known_legacy', message: LEGACY_MESSAGES[table] };
  }
  const difference = actual == null ? 'is missing' : 'definition differs (check its columns or CHECK constraints)';
  return {
    status: 'mismatch',
    message: `${table} ${difference} compared with the shipped migrations; it is not a known legacy shape. `
      + 'Back up the database and ask a ccmem maintainer to help repair it.'
  };
}

/** Both `memory_feedback` and `tasks` shape verdicts for `admin diagnose --migrations`. */
export function describeMigrationSchemas(db, reference) {
  const pending = getSchemaVersion(db) !== latestMigrationVersion();
  const ownedReference = !pending && !reference ? buildMigrationSchemaReference() : null;
  try {
    return Object.fromEntries(Object.keys(KNOWN_LEGACY_SHAPES).map((table) => {
      const expected = pending ? null : tableDefinition(reference ?? ownedReference, table);
      if (!pending && !expected) throw new Error(`migrations did not create ${table}`);
      return [`${table}_schema`, describeShape(db, table, expected, pending)];
    }));
  } finally {
    ownedReference?.close();
  }
}
