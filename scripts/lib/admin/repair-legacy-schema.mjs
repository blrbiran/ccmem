import { createHash } from 'node:crypto';
import { constants, chmodSync, copyFileSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createMigrationBackup, DB_BUSY_TIMEOUT_MS, fileHash, FTS_TRIGGER_SQL, latestMigrationVersion } from '../db.mjs';
import {
  buildMigrationSchemaReference, convergibleLayout, describeMigrationSchemas, indexBlocker, indexDifference, indexDifferenceIsEmpty,
  normalizedIndexes, normalizeSchemaSql, tableIndexes, tableLayout
} from './feedback-schema.mjs';
import { matchesDaemonCredential, readDaemonLock } from '../../daemon/lock.mjs';

// The shipped schema version: the repair rebuilds the two tables from the shipped migrations' own reference schema, so it
// follows the latest migration instead of a constant every new migration had to bump (it refused every repair until then).
const REPAIR_VERSION = latestMigrationVersion();
const PLAN_REVISION = 'v2';
const TARGETS = ['memory_feedback', 'tasks'];
const METADATA = ['schema_meta', 'daemon_lock', 'config_kv', 'schema_migrations'];
// Spec 2026-12-19-daemon-schema-repair-design.md rev3 R3.4: what a rebuild changes is derived from the two definitions.
const DEFINITION_CHANGE = 'Replace the table definition with the shipped one (same columns; its constraints differ).';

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

// Rev3 R3.7: a default is filled only when it is a constant literal; anything else (CURRENT_TIMESTAMP, an expression)
// could evaluate differently in the INSERT and in the verification.
const LITERAL_DEFAULT = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|'(?:[^']|'')*'|NULL)$/i;

// node:sqlite binds a JS number as REAL; an integer default must be bound as a BigInt to be stored and compared as INTEGER.
function fillValue({ value, type }) {
  return type === 'integer' ? BigInt(value) : value;
}

function describeColumnChanges(live, shipped) {
  const changes = [];
  shipped.columns.forEach((column, index) => {
    const observed = live.columns[index];
    if (observed.notnull !== column.notnull) changes.push(`Make ${column.name} ${column.notnull ? 'NOT NULL' : 'nullable'}.`);
    if (observed.dflt_value !== column.dflt_value) {
      changes.push(`Set ${column.name}'s default to ${column.dflt_value ?? 'none'} (was ${observed.dflt_value ?? 'none'}).`);
    }
  });
  return changes;
}

// Rev3 R3.2/R3.7: for each column the shipped schema makes NOT NULL while the live one is nullable, count the live NULLs.
// They take the shipped default, evaluated once on the reference as a bound value, or the plan refuses before any backup.
function planFills(db, reference, name, live, shipped, verdicts) {
  const fills = [];
  shipped.columns.forEach((column, index) => {
    if (!column.notnull || live.columns[index].notnull) return;
    const quoted = `"${column.name.replaceAll('"', '""')}"`;
    const count = db.prepare(`SELECT count(*) AS rows FROM main.${name} WHERE ${quoted} IS NULL`);
    count.setReadBigInts(true);
    const rows = count.get().rows;
    if (rows === 0n) return;
    if (column.dflt_value == null) {
      refusal(`null_${name}_${column.name}`, `${name}.${column.name} has NULL rows and the shipped column is NOT NULL without a default.`, verdicts);
    }
    if (!LITERAL_DEFAULT.test(column.dflt_value)) {
      refusal(`fill_${name}_${column.name}`, `The shipped default of ${name}.${column.name} is not a constant literal.`, verdicts);
    }
    const value = reference.prepare(`SELECT ${column.dflt_value} AS value, typeof(${column.dflt_value}) AS type,
      typeof(CAST(${column.dflt_value} AS ${column.type || 'BLOB'})) AS stored`).get();
    if (value.value === null || value.type !== value.stored) {
      refusal(`fill_${name}_${column.name}`, `The shipped default of ${name}.${column.name} is not stored as its own type.`, verdicts);
    }
    fills.push({ column: column.name, rows: rows.toString(), value: value.value, type: value.type });
  });
  return fills;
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
    SELECT to_version = ${REPAIR_VERSION} AND typeof(to_version) = 'integer'
      AND from_version = ${REPAIR_VERSION - 1} AND typeof(from_version) = 'integer'
      AND typeof(applied_at) = 'integer' AND typeof(description) = 'text'
      AND applied_by IN ('ccmem-cli', 'manual', 'upgrade-script') AS valid
    FROM main.schema_migrations
    WHERE to_version >= ${REPAIR_VERSION} OR from_version > ${REPAIR_VERSION}
      OR typeof(to_version) <> 'integer' OR typeof(from_version) <> 'integer'
    LIMIT 2
  `).all();
  return entries.length === 1 && entries[0].valid === 1;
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
      refusal('unexpected_trigger', `A stored trigger differs from the fixed v${REPAIR_VERSION} FTS allowlist.`, verdicts);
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
  const expectedVersion = REPAIR_VERSION;
  if (recorded < BigInt(REPAIR_VERSION)) refusal('pending_migration', 'The store has a pending migration.');
  if (recorded > BigInt(REPAIR_VERSION)) refusal('newer_store', 'The store is newer than the supported repair version.');
  const version = Number(recorded);
  const validLedger = hasValidMigrationLedger(db);
  // With exact metadata tables and version REPAIR_VERSION, both shape verdicts are usable even in a ledger refusal.
  const verdicts = describeMigrationSchemas(db, reference);
  if (!validLedger) {
    refusal('invalid_migration_ledger', `Expected one valid ${REPAIR_VERSION - 1}→${REPAIR_VERSION} migration entry and no later or ambiguous entry.`, verdicts);
  }
  // Spec §2.1 / rev2 R2.4 / rev4 R4.4: an unregistered definition with the shipped column layout is constraint-only drift,
  // repairable when the index rule below holds; a selected target of any other shape is refused by name. An unselected
  // target is refused only when it is missing (a store without it is not a ccmem store); its other problems belong to its
  // own repair, so one table never blocks the other's.
  for (const name of TARGETS) {
    const verdict = verdicts[`${name}_schema`];
    const present = Boolean(tableSql(db, name));
    const constraintsOnly = verdict.status === 'mismatch' && present
      && convergibleLayout(tableLayout(db, name), tableLayout(reference, name));
    if (!tables.includes(name) ? !present : verdict.status !== 'match' && verdict.status !== 'known_legacy' && !constraintsOnly) {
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
    const liveLayout = tableLayout(db, name);
    if (!convergibleLayout(liveLayout, layout)) {
      refusal(`layout_${name}`, `${name} does not have the shipped column names, order, types and table kind.`, verdicts);
    }
    // The layout gate cannot see column COLLATE, conflict clauses or AUTOINCREMENT; the rebuild converges them to the
    // shipped definition, and the rows and sqlite_sequence are verified against the snapshot (rev2 R2.4). Rev4 R4.1: the
    // rebuild also converges the indexes (the old ones go with the old table, the shipped ones are created), refused only
    // by the shared index rule.
    const indexes = tableIndexes(reference, name);
    const checkedIndexes = normalizedIndexes(tableIndexes(db, name));
    const blocker = indexBlocker(db, reference, name);
    if (blocker) refusal(blocker.reason, blocker.message, verdicts);
    const indexChanges = indexDifference(checkedIndexes, indexes);
    const size = readTableSize(db, name, verdicts);
    const status = verdicts[`${name}_schema`].status;
    const requiresRebuild = status !== 'match';
    const fills = requiresRebuild ? planFills(db, reference, name, liveLayout, layout, verdicts) : [];
    if (requiresRebuild) {
      rebuild.push({ name, sql, columns: layout.columns.map((column) => column.name), indexes: indexes.map(({ name, sql }) => ({ name, sql })), fills });
    }
    selected.push({
      name, action: requiresRebuild ? 'rebuild' : 'already_current', ...size, fills,
      changes: !requiresRebuild ? [] : [DEFINITION_CHANGE, ...describeColumnChanges(liveLayout, layout),
        ...fills.map(({ column, rows, value }) => `Fill ${rows} NULL ${column} rows with the shipped default ${JSON.stringify(value)}.`),
        ...indexChanges.extra.map((index) => `Drop index ${index} (not in the shipped schema).`),
        ...indexChanges.missing.map((index) => `Create index ${index}.`),
        ...indexChanges.changed.map((index) => `Replace index ${index} with the shipped definition.`)],
      dependencies: {
        indexes: checkedIndexes.map(({ name, unique, origin, partial }) => ({ name, unique, origin, partial })),
        triggers: triggers.map(({ name }) => name), views: [], foreignKeys: []
      }
    });
    definitions.push({ name, before: normalizeSchemaSql(before), after: normalizeSchemaSql(sql), indexes: checkedIndexes, ...size, fills });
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

function selectedTables(tables) {
  if (!Array.isArray(tables) || tables.length === 0 || new Set(tables).size !== tables.length
    || tables.some((name) => !TARGETS.includes(name))) usage('Select one or both repair tables exactly once');
  return [...tables].sort();
}

export function previewLegacySchemaRepair({ dbPath, tables, reference: shared }) {
  const selection = selectedTables(tables);
  const store = resolveLegacySchemaStore(dbPath);
  let db;
  let reference;
  try {
    db = new DatabaseSync(store.path, { readOnly: true });
    db.exec('BEGIN');
    reference = shared ?? buildMigrationSchemaReference();
    return buildLegacySchemaRepairPlan(db, reference, store, selection).report;
  } catch (error) {
    if (error.report) throw error;
    refusal('store_read_failed', 'Could not read the repair plan from the database snapshot.', undefined, error);
  } finally {
    try {
      if (reference !== shared) reference?.close();
    } finally {
      db?.close();
    }
  }
}

function fileUri(file, mode) {
  const url = pathToFileURL(file);
  url.searchParams.set('mode', mode);
  return url.href;
}

function attachSnapshot(db, file) {
  db.prepare('ATTACH DATABASE ? AS repair_source').run(fileUri(file, 'ro'));
}

function checkStoreIdentity(store) {
  if (!isDeepStrictEqual(resolveLegacySchemaStore(store.path), store)) {
    refusal('store_identity_changed', 'Database identity changed during repair. Run a fresh preview.');
  }
}

function snapshotIdentity(file) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o777n) !== 0o600n
    || ['-wal', '-shm', '-journal'].some((suffix) => lstatSync(file + suffix, { throwIfNoEntry: false }))) {
    throw new Error('The backup must be a private, standalone regular file with exactly one link.');
  }
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
}

function checkSnapshotIdentity(file, identity) {
  if (!isDeepStrictEqual(snapshotIdentity(file), identity)) throw new Error('The backup changed during repair.');
}

function beginWriter(db) {
  db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON; PRAGMA main.synchronous = FULL`);
  const { journal_mode } = db.prepare('PRAGMA main.journal_mode').get();
  if (journal_mode !== 'wal' && journal_mode !== 'delete') {
    refusal('unsupported_journal_mode', 'Repair requires WAL or DELETE journal mode.');
  }
  db.exec('BEGIN IMMEDIATE');
}

function quoteIdentifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

// Compare values inside SQLite. A BLOB cast preserves the full bytes of text, including NULs.
function exactValue(column) {
  return `CASE WHEN typeof(${column}) IN ('text', 'blob') THEN CAST(${column} AS BLOB) ELSE ${column} END`;
}

// Rev3 R3.3/R3.6: after a rebuild a planned fill column is expected to read coalesce(snapshot value, the bound default);
// every other column, and every column before the rebuild, is compared byte-exact.
function checkSelectedRows(db, { name, columns }, fills = []) {
  const params = {};
  const different = columns.map((name) => {
    const column = quoteIdentifier(name);
    const fill = fills.findIndex((entry) => entry.column === name);
    let expected = `b.${column}`;
    if (fill !== -1) {
      params[`fill${fill}`] = fillValue(fills[fill]);
      expected = `coalesce(b.${column}, $fill${fill})`;
    }
    return `typeof(a.${column}) <> typeof(${expected}) OR ${exactValue(`a.${column}`)} IS NOT ${exactValue(expected)}`;
  }).join(' OR ');
  if (db.prepare(`
    SELECT 1 FROM main.${name} AS a LEFT JOIN repair_source.${name} AS b ON b.id = a.id
    WHERE b.id IS NULL OR ${different}
    UNION ALL
    SELECT 1 FROM repair_source.${name} AS b WHERE NOT EXISTS (SELECT 1 FROM main.${name} AS a WHERE a.id = b.id)
    LIMIT 1
  `).get(params)) throw new Error(`Rows in ${name} differ from the starting snapshot.`);
}

function sqliteSchema(db, schema) {
  return db.prepare(`SELECT type, name, tbl_name, sql FROM ${schema}.sqlite_schema ORDER BY type, name COLLATE BINARY`).all();
}

// SQLite can instantiate one of these internal tables during a scoped ANALYZE.
const PLANNER_STATS = {
  sqlite_stat1: ['tbl', 'idx', 'stat'],
  sqlite_stat4: ['tbl', 'idx', 'neq', 'nlt', 'ndlt', 'sample']
};

function checkMultiset(db, name, columns, { where = '', missing = [] } = {}) {
  const fields = columns.flatMap((name) => {
    const column = quoteIdentifier(name);
    return [`typeof(${column})`, exactValue(column)];
  });
  const group = fields.map((_, index) => index + 1).join(', ');
  const select = (schema) => missing.includes(schema)
    ? `SELECT ${fields.map(() => 'NULL').join(', ')}, 0 WHERE 0`
    : `SELECT ${fields.join(', ')}, count(*) FROM ${schema}.${name} ${where} GROUP BY ${group}`;
  const main = select('main');
  const snapshot = select('repair_source');
  if (db.prepare(`
    WITH live AS (${main}), saved AS (${snapshot}),
    added AS (SELECT * FROM live EXCEPT SELECT * FROM saved),
    lost AS (SELECT * FROM saved EXCEPT SELECT * FROM live)
    SELECT 1 FROM added UNION ALL SELECT 1 FROM lost LIMIT 1
  `).get()) throw new Error(`Preserved rows in ${name} differ from the starting snapshot.`);
}

function checkInventory(db, reference, selected, rebuilt = []) {
  const main = sqliteSchema(db, 'main');
  const saved = sqliteSchema(db, 'repair_source');
  const names = rebuilt.map(({ name }) => name);
  const isPreserved = ({ tbl_name }) => !names.includes(tbl_name);
  const mainNames = new Set(main.map(({ name }) => name));
  const savedNames = new Set(saved.map(({ name }) => name));
  const statsCreated = ({ type, name, tbl_name, sql }) => names.length > 0
    && !savedNames.has(name) && Object.hasOwn(PLANNER_STATS, name) && type === 'table' && tbl_name === name
    && normalizeSchemaSql(sql) === normalizeSchemaSql(`CREATE TABLE ${name}(${PLANNER_STATS[name].join(',')})`);
  if (!isDeepStrictEqual(main.filter(isPreserved).filter((object) => !statsCreated(object)), saved.filter(isPreserved))) {
    throw new Error('Preserved schema definitions differ from the starting snapshot.');
  }
  for (const entry of selected) checkSelectedRows(db, entry, rebuilt.find(({ name }) => name === entry.name)?.fills);
  checkMultiset(db, 'sqlite_sequence', ['name', 'seq']);
  for (const name of METADATA) {
    checkMultiset(db, name, tableLayout(reference, name).columns.map((column) => column.name));
  }
  for (const [name, columns] of Object.entries(PLANNER_STATS)) {
    if (!mainNames.has(name) && !savedNames.has(name)) continue;
    const missing = [!mainNames.has(name) && 'main', !savedNames.has(name) && 'repair_source'];
    const where = names.length ? `WHERE NOT coalesce(tbl COLLATE NOCASE IN (${names.map((name) => `'${name}'`).join(', ')}), 0)` : '';
    checkMultiset(db, name, columns, { where, missing });
  }
}

function checkIntegrity(db, schema) {
  const results = db.prepare(`PRAGMA ${schema}.integrity_check`).all();
  if (results.length !== 1 || results[0].integrity_check !== 'ok') throw new Error(`${schema} failed integrity_check.`);
  if (db.prepare(`PRAGMA ${schema}.foreign_key_check`).all().length) throw new Error(`${schema} failed foreign_key_check.`);
}

function rebuildTables(db, rebuild) {
  const stats = sqliteSchema(db, 'repair_source');
  for (const { name, sql, columns, indexes, fills = [] } of rebuild) {
    const columnList = columns.map(quoteIdentifier).join(', ');
    const params = {};
    const selectList = columns.map((column) => {
      const fill = fills.findIndex((entry) => entry.column === column);
      if (fill === -1) return quoteIdentifier(column);
      params[`fill${fill}`] = fillValue(fills[fill]);
      return `coalesce(${quoteIdentifier(column)}, $fill${fill})`;
    }).join(', ');
    db.exec(`DROP TABLE main.${name}`);
    db.exec(sql);
    db.prepare(`INSERT INTO main.${name} (${columnList}) SELECT ${selectList} FROM repair_source.${name}`).run(params);
    // Rev4 R4.7: a table constraint's index (no SQL) comes with the table definition.
    for (const index of indexes) if (index.sql != null) db.exec(index.sql);
    db.prepare('DELETE FROM main.sqlite_sequence WHERE name = ?').run(name);
    db.prepare('INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM repair_source.sqlite_sequence WHERE name = ?').run(name);
    if (Object.keys(PLANNER_STATS).some((table) => stats.some((object) => object.name === table)
      && db.prepare(`SELECT 1 FROM repair_source.${table} WHERE tbl = ? COLLATE NOCASE LIMIT 1`).get(name))) {
      db.exec(`ANALYZE main.${name}`);
    }
  }
}

function verifyRebuild(db, reference, store, selected, plan) {
  const { report, rebuild } = buildLegacySchemaRepairPlan(db, reference, store, selected.map(({ name }) => name));
  if (rebuild.length) throw new Error('A selected table still has a legacy schema.');
  // Rev4 R4.6: the re-plan sees `match`, so the index rule is checked here: a rebuilt table has exactly the shipped indexes.
  for (const { name } of plan.rebuild) {
    if (!indexDifferenceIsEmpty(indexDifference(tableIndexes(db, name), tableIndexes(reference, name)))) {
      throw new Error(`${name}'s indexes differ from the shipped ones after the rebuild.`);
    }
  }
  checkInventory(db, reference, selected, plan.rebuild);
  checkIntegrity(db, 'main');
  return Object.fromEntries(TARGETS.map((name) => [`${name}_schema`, report[`${name}_schema`]]));
}

function removeOwnedScratch(dir) {
  rmSync(dir, { recursive: true });
}

// `owner` (the daemon's credential, rev2 R2.1) admits exactly that daemon_lock row; `rehearse: false` (the daemon path,
// R2.3) skips the scratch-copy rehearsal, the live transaction being verified before COMMIT either way; `prune` passes to
// the backup (R2.5).
export function applyLegacySchemaRepair({ dbPath, tables, confirm, onVerifiedBackup, owner, rehearse = true, prune = false }, {
  openExistingWriter = (uri) => new DatabaseSync(uri),
  createBackup = createMigrationBackup,
  removeScratch = removeOwnedScratch
} = {}) {
  let phase = 'preflight';
  let transaction = 'not_applied';
  let backup = { state: 'none', path: null, sha256: null };
  let status;
  let report;
  let reference;
  let writer;
  let reserved = false;
  let scratchDir;
  let retainedScratch;
  let scratch;
  let error;
  let rollbackError;
  let cleanupError;
  try {
    const selection = selectedTables(tables);
    if (!confirm) usage('Apply requires a plan ID');
    const store = resolveLegacySchemaStore(dbPath);
    phase = 'reservation';
    writer = openExistingWriter(fileUri(store.path, 'rw'));
    beginWriter(writer);
    reserved = true;
    phase = 'preflight';
    checkStoreIdentity(store);
    reference = buildMigrationSchemaReference();
    const plan = buildLegacySchemaRepairPlan(writer, reference, store, selection);
    report = plan.report;
    if (writer.prepare('SELECT 1 FROM main.daemon_lock LIMIT 1').get()
      && !(owner !== undefined && matchesDaemonCredential(readDaemonLock(writer), owner))) {
      refusal('daemon_lock_present', 'A daemon_lock row blocks repair. Keep clients stopped and drain daemon ownership.');
    }
    if (confirm !== report.planId) refusal('stale_plan', 'The confirmation no longer matches the store or selection. Run a fresh preview.');
    if (!plan.rebuild.length) {
      status = 'no_change';
      phase = 'cleanup';
      reserved = false;
      writer.exec('ROLLBACK');
    } else {
      const selected = selection.map((name) => ({ name, columns: tableLayout(reference, name).columns.map((column) => column.name) }));
      phase = 'backup';
      checkStoreIdentity(store);
      const file = createBackup(store.path, null, {
        prune,
        fresh: true,
        onLinked(linked) { backup = { state: 'unverified', path: linked, sha256: null }; }
      });
      if (!file || file !== backup.path) throw new Error('Backup publication did not confirm a linked path.');
      checkStoreIdentity(store);
      const identity = snapshotIdentity(file);
      const recheckBackup = () => {
        try { checkSnapshotIdentity(file, identity); }
        catch (failure) {
          backup = { state: 'unverified', path: file, sha256: null };
          throw failure;
        }
      };
      attachSnapshot(writer, file);
      checkIntegrity(writer, 'repair_source');
      checkInventory(writer, reference, selected);
      const sha256 = fileHash(file);
      recheckBackup();
      backup = { state: 'verified', path: file, sha256 };
      onVerifiedBackup?.({ path: file, sha256 });

      if (rehearse) {
      phase = 'rehearsal';
      scratchDir = mkdtempSync(path.join(path.dirname(store.path), '.global.db.repair-'));
      chmodSync(scratchDir, 0o700);
      const copy = path.join(scratchDir, 'global.db');
      copyFileSync(file, copy, constants.COPYFILE_EXCL);
      chmodSync(copy, 0o600);
      if (fileHash(copy) !== sha256) throw new Error('The rehearsal copy differs from the verified backup.');
      scratch = openExistingWriter(fileUri(copy, 'rw'));
      beginWriter(scratch);
      attachSnapshot(scratch, file);
      rebuildTables(scratch, plan.rebuild);
      verifyRebuild(scratch, reference, store, selected, plan);
      scratch.exec('COMMIT');
      scratch.close();
      scratch = null;
      scratch = new DatabaseSync(copy, { readOnly: true });
      scratch.exec('BEGIN');
      attachSnapshot(scratch, file);
      verifyRebuild(scratch, reference, store, selected, plan);
      scratch.close();
      scratch = null;
      }
      recheckBackup();
      checkStoreIdentity(store);

      phase = 'rebuild';
      transaction = 'indeterminate';
      rebuildTables(writer, plan.rebuild);
      phase = 'verification';
      const verdicts = verifyRebuild(writer, reference, store, selected, plan);
      phase = 'commit';
      recheckBackup();
      checkStoreIdentity(store);
      writer.exec('COMMIT');
      transaction = 'committed';
      reserved = false;
      status = 'applied';
      Object.assign(report, verdicts, { rebuiltTables: plan.rebuild.map(({ name }) => name) });
    }
  } catch (failure) {
    error = failure;
    if (reserved) {
      try {
        writer.exec('ROLLBACK');
        if (transaction === 'indeterminate') transaction = 'rolled_back';
      } catch (failure) { rollbackError = failure; }
    }
  } finally {
    for (const db of [writer, scratch, reference]) {
      try { db?.close(); } catch (failure) { cleanupError ??= failure; }
    }
    if (scratchDir) {
      try { removeScratch(scratchDir); }
      catch (failure) {
        cleanupError ??= failure;
        retainedScratch = scratchDir;
      }
    }
  }
  if (!error && cleanupError) {
    phase = 'cleanup';
    error = cleanupError;
    cleanupError = undefined;
  }
  if (error) {
    const { planId: _planId, ...details } = report ?? {};
    const { phase: _preflight, ...refusalReport } = error.report ?? {};
    const errcode = error.errcode ?? error.cause?.errcode;
    return {
      exitCode: error.exitCode ?? 1,
      report: {
        ...details, status: 'failed', ...refusalReport, phase, transaction, backup,
        error: error.message,
        ...(errcode !== undefined && { errcode }),
        ...(rollbackError && { rollbackError: rollbackError.message }),
        ...(cleanupError && { cleanupError: cleanupError.message }),
        ...(retainedScratch && { scratchPath: retainedScratch })
      }
    };
  }
  return { exitCode: 0, report: { ...report, status, phase: status === 'no_change' ? 'preflight' : phase, transaction, backup } };
}
