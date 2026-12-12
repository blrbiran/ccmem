import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { FTS_TRIGGER_SQL, latestMigrationVersion } from '../db.mjs';
import { buildMigrationSchemaReference, describeMigrationSchemas, normalizeSchemaSql } from './feedback-schema.mjs';

const REPAIR_VERSION = 24;
const PLAN_REVISION = 'v1';
const TARGETS = ['memory_feedback', 'tasks'];
const METADATA = ['schema_meta', 'daemon_lock', 'config_kv', 'schema_migrations'];
const CHECK_CHANGES = {
  memory_feedback: ['Install the shipped injection_source and outcome definitions, preserving the agent CHECK.'],
  tasks: ['Install the shipped status definition so future tasks can settle as skipped.']
};

function usage(message) {
  throw Object.assign(new Error(message), { exitCode: 64 });
}

export function parseRepairLegacySchemaArgs(args) {
  const options = { tables: [], apply: false, confirm: null, json: false, help: false };
  if (args.length === 1 && args[0] === '--help') return { ...options, help: true };

  const seen = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag !== '--table' && seen.has(flag)) usage(`Repeated option ${flag}`);
    seen.add(flag);
    switch (flag) {
      case '--table': {
        const table = args[++i];
        if (!TARGETS.includes(table)) usage('--table requires memory_feedback or tasks');
        if (options.tables.includes(table)) usage(`Repeated table ${table}`);
        options.tables.push(table);
        break;
      }
      case '--confirm': {
        const token = args[++i];
        if (!token || token.startsWith('-')) usage('--confirm requires a plan ID');
        options.confirm = token;
        break;
      }
      case '--apply': options.apply = true; break;
      case '--json': options.json = true; break;
      case '--dry-run': break;
      default: usage(`Unexpected argument ${flag}`);
    }
  }
  if (options.tables.length === 0) usage('Select at least one --table');
  if (options.apply && seen.has('--dry-run')) usage('--apply and --dry-run are incompatible');
  if (options.apply && !options.confirm) usage('--apply requires --confirm');
  if (!options.apply && options.confirm) usage('--confirm requires --apply');
  return options;
}

function refusal(reason, message, verdicts = {}, cause) {
  const error = new Error(message, { cause });
  error.report = { status: 'refused', phase: 'preflight', reason, ...verdicts };
  throw error;
}

function resolveLegacySchemaStore(dbPath) {
  let resolved;
  let stat;
  try {
    const root = realpathSync.native(path.dirname(dbPath));
    resolved = path.join(root, path.basename(dbPath));
    stat = lstatSync(resolved, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      refusal('store_missing', 'The existing database file was not found.', undefined, error);
    }
    refusal('store_resolution_failed', 'Could not inspect the database file.', undefined, error);
  }
  if (!stat.isFile()) refusal('store_not_regular', 'The database leaf must be a regular file, without a symbolic link.');
  if (stat.nlink !== 1n) refusal('store_link_count', 'The database file must have exactly one hard link.');
  return { path: resolved, dev: stat.dev, ino: stat.ino };
}

function tableSql(db, name) {
  return db.prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ? AND tbl_name = ?")
    .get(name, name)?.sql;
}

function tableLayout(db, name) {
  return {
    table: db.prepare("SELECT type, ncol, wr, strict FROM pragma_table_list(?) WHERE schema = 'main' AND name = ?")
      .get(name, name),
    columns: db.prepare("SELECT * FROM pragma_table_xinfo(?, 'main') ORDER BY cid").all(name)
  };
}

function readVersion(db, reference) {
  for (const name of METADATA) {
    const liveSql = tableSql(db, name);
    const shippedSql = tableSql(reference, name);
    if (!liveSql || !shippedSql || normalizeSchemaSql(liveSql) !== normalizeSchemaSql(shippedSql)
      || !isDeepStrictEqual(tableLayout(db, name), tableLayout(reference, name))) {
      refusal(`metadata_${name}`, `${name} is missing or differs from the shipped metadata table.`);
    }
  }
  const statement = db.prepare('SELECT version, typeof(applied_at) AS applied_type FROM main.schema_meta LIMIT 2');
  statement.setReadBigInts(true);
  const rows = statement.all();
  if (rows.length !== 1 || typeof rows[0].version !== 'bigint' || rows[0].applied_type !== 'integer') {
    refusal('invalid_schema_meta', 'schema_meta must contain one row with an integer version and applied_at.');
  }
  return rows[0].version;
}

function hasValidMigrationLedger(db) {
  const entries = db.prepare(`
    SELECT to_version = 24 AND typeof(to_version) = 'integer'
      AND from_version = 23 AND typeof(from_version) = 'integer'
      AND typeof(applied_at) = 'integer' AND typeof(description) = 'text'
      AND applied_by IN ('ccmem-cli', 'manual', 'upgrade-script') AS valid
    FROM main.schema_migrations
    WHERE to_version >= 24 OR from_version > 24
      OR typeof(to_version) <> 'integer' OR typeof(from_version) <> 'integer'
    LIMIT 2
  `).all();
  return entries.length === 1 && entries[0].valid === 1;
}

function tableIndexes(db, name) {
  return db.prepare(`
    SELECT i.name, i."unique", i.origin, i.partial, s.type, s.tbl_name, s.sql
    FROM pragma_index_list(?, 'main') AS i
    LEFT JOIN main.sqlite_schema AS s ON s.name = i.name AND s.type = 'index'
    ORDER BY i.name COLLATE BINARY
  `).all(name);
}

function normalizedIndexes(indexes) {
  return indexes.map((index) => ({ ...index, sql: index.sql == null ? index.sql : normalizeSchemaSql(index.sql) }));
}

function inspectViewsAndTriggers(db, verdicts) {
  const objects = db.prepare(`
    SELECT type, name, tbl_name, sql FROM main.sqlite_schema
    WHERE type IN ('view', 'trigger') ORDER BY type, name COLLATE BINARY
  `).all();
  for (const object of objects) {
    if (object.type === 'view') refusal('unexpected_view', 'A stored view blocks repair.', verdicts);
    if (object.tbl_name !== 'memories' || !Object.hasOwn(FTS_TRIGGER_SQL, object.name) || !object.sql
      || normalizeSchemaSql(object.sql) !== normalizeSchemaSql(FTS_TRIGGER_SQL[object.name])) {
      refusal('unexpected_trigger', 'A stored trigger differs from the fixed v24 FTS allowlist.', verdicts);
    }
  }
  return objects.map((object) => ({ ...object, sql: normalizeSchemaSql(object.sql) }));
}

function inspectForeignKeys(db, tables, verdicts) {
  const keys = db.prepare(`
    SELECT s.name AS owner, fk.*,
      (s.name = 'memory_feedback' COLLATE NOCASE OR fk."table" = 'memory_feedback' COLLATE NOCASE) AS memory_feedback,
      (s.name = 'tasks' COLLATE NOCASE OR fk."table" = 'tasks' COLLATE NOCASE) AS tasks
    FROM main.sqlite_schema AS s JOIN pragma_foreign_key_list(s.name, 'main') AS fk
    WHERE s.type = 'table'
    ORDER BY s.name COLLATE BINARY, fk.id, fk.seq
  `).all();
  for (const name of tables) {
    if (keys.some((key) => key[name])) {
      refusal(`foreign_keys_${name}`, `An inbound or outbound foreign key involves ${name}.`, verdicts);
    }
  }
  return keys.map(({ memory_feedback, tasks, ...key }) => key);
}

function readTableSize(db, name, verdicts) {
  // The caller admits only fixed TARGETS before constructing this query.
  const count = db.prepare(`SELECT count(*) AS rows, max(id) AS maxId FROM main.${name}`);
  count.setReadBigInts(true);
  const { rows, maxId } = count.get();
  const sequence = db.prepare(`
    SELECT name, seq FROM main.sqlite_sequence WHERE name = ? COLLATE NOCASE LIMIT 2
  `);
  sequence.setReadBigInts(true);
  const entries = sequence.all(name);
  const entry = entries[0];
  if (entries.length > 1 || (!entry && rows !== 0n)
    || (entry && (entry.name !== name || typeof entry.seq !== 'bigint' || entry.seq < 0n || (maxId !== null && entry.seq < maxId)))) {
    refusal(`sequence_${name}`, `${name} has missing, invalid or ambiguous sqlite_sequence state.`, verdicts);
  }
  return { rows: rows.toString(), sequence: entry?.seq.toString() ?? null };
}

// The caller supplies a transaction on the target and owns both connections.
function buildLegacySchemaRepairPlan(db, reference, store, tables) {
  const recorded = readVersion(db, reference);
  const expectedVersion = latestMigrationVersion();
  if (expectedVersion !== REPAIR_VERSION) refusal('unsupported_repair_version', 'This repair supports shipped version 24 only.');
  if (recorded < BigInt(REPAIR_VERSION)) refusal('pending_migration', 'The store has a pending migration.');
  if (recorded > BigInt(REPAIR_VERSION)) refusal('newer_store', 'The store is newer than the supported repair version.');
  const version = Number(recorded);
  const validLedger = hasValidMigrationLedger(db);
  // With exact metadata tables and version 24, both shape verdicts are usable even in a ledger refusal.
  const verdicts = describeMigrationSchemas(db, reference);
  if (!validLedger) {
    refusal('invalid_migration_ledger', 'Expected one valid 23→24 migration entry and no later or ambiguous entry.', verdicts);
  }
  for (const name of TARGETS) {
    const verdict = verdicts[`${name}_schema`];
    if (verdict.status !== 'match' && verdict.status !== 'known_legacy') {
      refusal(`shape_${name}`, verdict.message, verdicts);
    }
  }

  const triggers = inspectViewsAndTriggers(db, verdicts);
  const foreignKeys = inspectForeignKeys(db, tables, verdicts);
  const selected = [];
  const rebuild = [];
  const definitions = [];
  for (const name of tables) {
    const before = tableSql(db, name);
    const sql = tableSql(reference, name);
    const layout = tableLayout(reference, name);
    if (!isDeepStrictEqual(tableLayout(db, name), layout)) {
      refusal(`layout_${name}`, `${name} does not have the shipped writable column layout.`, verdicts);
    }
    // The exact shape matcher already established the INTEGER PRIMARY KEY AUTOINCREMENT definition.
    const indexes = tableIndexes(reference, name);
    const checkedIndexes = normalizedIndexes(tableIndexes(db, name));
    if (!isDeepStrictEqual(checkedIndexes, normalizedIndexes(indexes))) {
      refusal(`indexes_${name}`, `${name} does not have the shipped index definitions and flags.`, verdicts);
    }
    const size = readTableSize(db, name, verdicts);
    const requiresRebuild = verdicts[`${name}_schema`].status === 'known_legacy';
    if (requiresRebuild) {
      rebuild.push({ name, sql, columns: layout.columns.map((column) => column.name), indexes: indexes.map(({ name, sql }) => ({ name, sql })) });
    }
    selected.push({
      name, action: requiresRebuild ? 'rebuild' : 'already_current', ...size,
      changes: requiresRebuild ? [...CHECK_CHANGES[name]] : [],
      dependencies: {
        indexes: checkedIndexes.map(({ name, unique, origin, partial }) => ({ name, unique, origin, partial })),
        triggers: triggers.map(({ name }) => name), views: [], foreignKeys: []
      }
    });
    definitions.push({ name, before: normalizeSchemaSql(before), after: normalizeSchemaSql(sql), indexes: checkedIndexes, ...size });
  }
  // SQL orders variable inventories by binary names and the caller sorts the explicit selection.
  const contract = {
    revision: PLAN_REVISION, path: store.path, dev: store.dev.toString(), ino: store.ino.toString(),
    version, expectedVersion, verdicts: TARGETS.map((name) => verdicts[`${name}_schema`].status),
    definitions, triggers, foreignKeys
  };
  const digest = createHash('sha256').update(JSON.stringify(contract)).digest('hex');
  return {
    report: {
      status: 'preview', planId: `${PLAN_REVISION}:${digest}`, path: store.path, version, expectedVersion,
      ...verdicts, tables: selected,
      backup: { naming: `${store.path}.bak.<epoch>` },
      recovery: [
        'Keep all database clients and automatic restarts stopped during offline readback.',
        'Preserve the current database with its matching WAL, SHM or rollback journal as a frozen set. Check a disposable copy before making a recovery decision.',
        'Verify a standalone backup against its reported SHA-256, integrity, foreign keys, schema, counts and sequences before any restore.',
        'Restore only by explicit operator decision. Stage the verified backup on the same filesystem with appropriate ownership and mode, then fsync it.',
        'Install it by atomic rename into the vacated database path, without old sidecars. Fsync the parent directory and verify the restored file before resuming clients.'
      ]
    },
    rebuild
  };
}

export function previewLegacySchemaRepair({ dbPath, tables }) {
  if (!Array.isArray(tables) || tables.length === 0 || new Set(tables).size !== tables.length
    || tables.some((name) => !TARGETS.includes(name))) usage('Select one or both repair tables exactly once');
  const store = resolveLegacySchemaStore(dbPath);
  let db;
  let reference;
  try {
    db = new DatabaseSync(store.path, { readOnly: true });
    db.exec('BEGIN');
    reference = buildMigrationSchemaReference();
    return buildLegacySchemaRepairPlan(db, reference, store, [...tables].sort()).report;
  } catch (error) {
    if (error.report) throw error;
    refusal('store_read_failed', 'Could not read the repair plan from the database snapshot.', undefined, error);
  } finally {
    try {
      reference?.close();
    } finally {
      db?.close();
    }
  }
}
