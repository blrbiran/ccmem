import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acquireDaemonLock, currentOwnerEpoch } from '../../scripts/daemon/lock.mjs';
import { runSummarizePending } from '../../scripts/daemon/tasks/summarize-pending.mjs';
import { buildMigrationSchemaReference, describeMigrationSchemas } from '../../scripts/lib/admin/feedback-schema.mjs';
import { createMigrationBackup, ensureSchema, latestMigrationVersion, listMigrationBackups } from '../../scripts/lib/db.mjs';

// The repair follows the shipped schema version; the cases are stated relative to it, so a new migration needs no edit.
const V = latestMigrationVersion();
import * as repair from '../../scripts/lib/admin/repair-legacy-schema.mjs';
import { parseIntent } from '../../scripts/lib/cli-intent.mjs';
import { findCommand } from '../../scripts/lib/cli/registry.mjs';

const { previewLegacySchemaRepair } = repair;
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const REPAIR_MODULE = new URL('../../scripts/lib/admin/repair-legacy-schema.mjs', import.meta.url).href;

const LEGACY_FEEDBACK = `CREATE TABLE memory_feedback (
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
  CHECK (outcome IN ('unknown', 'helpful', 'helpful_implicit', 'unhelpful', 'unhelpful_partial', 'unhelpful_unattributed'))
)`;
const LEGACY_TASKS = `CREATE TABLE tasks (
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
const TASK_INDEX = 'uniq_tasks_summarize_session_queued';
const ADD_TASK = "INSERT INTO tasks (type, payload, scheduled_for, enqueued_at) VALUES ('test', 'fixture-private-payload', 1, 1)";
const COUNT_TASKS = 'SELECT count(*) AS n FROM tasks';

function tempRoot(t, close = () => {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ccmem-repair-')));
  t.after(() => {
    try {
      close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return root;
}

function fixture(t, { journal = 'DELETE', special = false, legacy = true } = {}) {
  let db;
  const root = tempRoot(t, () => db?.close());
  const dir = special ? path.join(root, 'store with spaces #?') : root;
  if (special) mkdirSync(dir, { mode: 0o700 });
  const dbPath = path.join(dir, 'global.db');
  writeFileSync(dbPath, '', { flag: 'wx', mode: 0o600 });
  db = new DatabaseSync(dbPath);
  ensureSchema(db);
  if (legacy) {
    const index = db.prepare('SELECT sql FROM main.sqlite_schema WHERE name = ?').get(TASK_INDEX).sql;
    db.exec('DROP TABLE memory_feedback; DROP TABLE tasks');
    db.exec(LEGACY_FEEDBACK);
    db.exec(LEGACY_TASKS);
    db.exec(index);
  }
  assert.equal(db.prepare(`PRAGMA journal_mode = ${journal}`).get().journal_mode, journal.toLowerCase());
  const verdicts = describeMigrationSchemas(db);
  for (const field of ['memory_feedback_schema', 'tasks_schema']) {
    assert.equal(verdicts[field].status, legacy ? 'known_legacy' : 'match', field);
  }
  return { root, dir, dbPath, db };
}

function preview({ dbPath }, tables = ['tasks']) {
  return previewLegacySchemaRepair({ dbPath, tables });
}

function assertRefusal(store, reason, { tables, feedback, tasks } = {}) {
  assert.throws(() => preview(store, tables), (error) => {
    assert.equal(error.report?.status, 'refused');
    assert.equal(error.report.phase, 'preflight');
    assert.equal(error.report.reason, reason);
    assert.equal(Object.hasOwn(error.report, 'planId'), false);
    assert.equal(error.report.memory_feedback_schema?.status, feedback);
    assert.equal(error.report.tasks_schema?.status, tasks);
    return true;
  });
  if (store.dir) assertNoRepairFiles(store.dir);
}

function assertNoRepairFiles(dir) {
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('global.db.bak.') || name.startsWith('.global.db.')), []);
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function counts(db) {
  const rows = db.prepare(COUNT_TASKS).get().n;
  const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'tasks'").get()?.seq ?? null;
  return { rows, sequence };
}

// Delegate the actual read first so a real SQLite snapshot is already established.
function afterMetadataRead(t, dbPath, callback) {
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const statement = prepare.call(this, sql);
    if (/^\s*SELECT\b[\s\S]*\bFROM\s+main\.schema_meta\b/i.test(sql)
      && prepare.call(this, 'PRAGMA database_list').all().find(({ name }) => name === 'main')?.file === dbPath) {
      const all = statement.all.bind(statement);
      const get = statement.get.bind(statement);
      for (const [method, run] of [['all', all], ['get', get]]) {
        statement[method] = (...args) => {
          const rows = run(...args);
          callback(this);
          return rows;
        };
      }
    }
    return statement;
  });
}

test('preview_keeps_committed_bytes_and_uses_one_snapshot', async (t) => {
  for (const journal of ['DELETE', 'WAL']) {
    await t.test(`${journal} leaves committed bytes and filenames alone`, (t) => {
      const f = fixture(t, { journal });
      f.db.exec(ADD_TASK);
      const files = [f.dbPath];
      // Keep the fixture's writable connection open so its committed frames remain in the WAL.
      if (journal === 'WAL') {
        assert.ok(readFileSync(`${f.dbPath}-wal`).length > 32, 'expected committed WAL frames');
        files.push(`${f.dbPath}-wal`);
      }
      const before = files.map(sha256);
      const report = preview(f);
      assert.equal(report.status, 'preview');
      assert.equal(report.tasks_schema.status, 'known_legacy');
      assert.deepEqual(report.tables.map(({ name, action, rows, sequence }) => ({ name, action, rows, sequence })), [
        { name: 'tasks', action: 'rebuild', rows: '1', sequence: '1' }
      ]);
      assert.doesNotMatch(JSON.stringify(report), /fixture-private-payload/);
      assert.deepEqual(files.map(sha256), before);
      assertNoRepairFiles(f.dir);
    });
  }

  await t.test('SQLite refuses writes on the preview connection', (t) => {
    const f = fixture(t);
    let probe;
    afterMetadataRead(t, f.dbPath, (reader) => {
      if (probe) return;
      try {
        reader.exec('PRAGMA main.user_version = 91');
        probe = 'write succeeded';
      } catch (error) {
        probe = error.errcode;
      }
    });
    preview(f);
    assert.equal(probe, 8, 'expected SQLite SQLITE_READONLY from the actual preview handle');
    assert.equal(f.db.prepare('PRAGMA main.user_version').get().user_version, 0);
  });

  await t.test('a commit between metadata and counts cannot mix snapshots', (t) => {
    const f = fixture(t, { journal: 'WAL' });
    f.db.exec(ADD_TASK);
    let committed = false;
    afterMetadataRead(t, f.dbPath, () => {
      if (committed) return;
      f.db.exec(`BEGIN IMMEDIATE; ${ADD_TASK}; COMMIT`);
      committed = true;
    });
    const { rows, sequence } = preview(f).tables[0];
    assert.equal(committed, true, 'the second SQLite connection must actually commit during preview');
    assert.deepEqual({ rows, sequence }, { rows: '1', sequence: '1' });
    const later = new DatabaseSync(f.dbPath, { readOnly: true });
    try {
      assert.deepEqual(counts(later), { rows: 2, sequence: 2 });
    } finally {
      later.close();
    }
  });
});

test('plan_binds_identity_scope_and_dependencies', (t) => {
  const f = fixture(t);
  f.db.exec(ADD_TASK);
  const first = preview(f, ['tasks', 'memory_feedback']);
  assert.deepEqual(first.tables.map(({ name }) => name), ['memory_feedback', 'tasks']);
  assert.match(first.planId, /^v\d+:[a-f0-9]{64}$/);
  assert.equal(first.planId, preview(f, ['memory_feedback', 'tasks']).planId);
  assert.notEqual(first.planId, preview(f, ['tasks']).planId);

  const one = preview(f);
  f.db.exec('DELETE FROM tasks'); // Keep the sequence fixed so only count changes.
  const empty = preview(f);
  assert.equal(empty.tables[0].sequence, '1');
  assert.notEqual(one.planId, empty.planId);
  f.db.exec("UPDATE sqlite_sequence SET seq = 9007199254740993 WHERE name = 'tasks'");
  const high = preview(f);
  assert.equal(high.tables[0].sequence, '9007199254740993');
  assert.notEqual(empty.planId, high.planId);
  f.db.exec("UPDATE sqlite_sequence SET seq = 0 WHERE name = 'tasks'");
  const zero = preview(f);
  assert.equal(zero.tables[0].sequence, '0');
  f.db.exec("DELETE FROM sqlite_sequence WHERE name = 'tasks'");
  const absent = preview(f);
  assert.equal(absent.tables[0].sequence, null);
  assert.notEqual(zero.planId, absent.planId);

  f.db.exec("INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at) VALUES (1, 9, 'fixture', 0, 0)");
  assert.equal(absent.planId, preview(f).planId);
  f.db.exec('DELETE FROM daemon_lock');

  // Copy while the DELETE connection is idle. Both files retain identical bytes but have distinct inodes.
  const copy = path.join(f.dir, 'replacement.db');
  copyFileSync(f.dbPath, copy);
  renameSync(f.dbPath, path.join(f.dir, 'original.db'));
  renameSync(copy, f.dbPath);
  assert.notEqual(absent.planId, preview(f).planId);
});

test('diagnosis uses a supplied reference and leaves its connection open', (t) => {
  const f = fixture(t);
  const reference = buildMigrationSchemaReference();
  t.after(() => reference.close());
  reference.exec('DROP TABLE tasks');
  reference.exec(LEGACY_TASKS);
  assert.equal(describeMigrationSchemas(f.db, reference).tasks_schema.status, 'match');
  assert.equal(reference.prepare(COUNT_TASKS).get().n, 0);
});

test('help_and_usage_are_pure', () => {
  const entry = findCommand(['admin', 'repair-legacy-schema']);
  const read = (args) => {
    const intent = parseIntent(entry, args);
    entry.check(intent);
    return intent;
  };
  assert.deepEqual(read(['--table', 'tasks']), { table: ['tasks'] });
  assert.deepEqual(read(['--table', 'tasks', '--table', 'memory_feedback', '--dry-run', '--json']), {
    table: ['tasks', 'memory_feedback'], 'dry-run': true, json: true
  });
  assert.deepEqual(read(['--table', 'tasks', '--apply', '--confirm', 'token']), { table: ['tasks'], apply: true, confirm: 'token' });
  for (const args of [
    [], ['--table'], ['--table', '--json'],
    ...[
      ['--table', 'tasks'], ['--unknown'], ['positional'], ['--json', '--json'], ['--dry-run', '--dry-run'],
      ['--apply'], ['--apply', '--confirm'], ['--apply', '--confirm', '--json'], ['--confirm', 'token'],
      ['--apply', '--apply', '--confirm', 'token'], ['--apply', '--confirm', 'token', '--confirm', 'other'],
      ['--apply', '--dry-run', '--confirm', 'token']
    ].map((extra) => ['--table', 'tasks', ...extra])
  ]) {
    assert.throws(() => read(args), (error) => error.exitCode === 64, JSON.stringify(args));
  }
  // Rev5 R5.1 (person's approval of 2026-12-26 to rewrite criteria): the names come from the shipped schema, so the
  // command itself refuses an unknown one, before it looks for a store.
  for (const table of ['other', 'schema_meta', 'memories_fts', 'sqlite_sequence']) {
    assert.throws(() => previewLegacySchemaRepair({ dbPath: '/nonexistent/global.db', tables: [table] }), (error) => error.exitCode === 64, table);
  }
});

test('refuses ambiguous metadata, unreviewed DDL and unsafe dependencies', async (t) => {
  const legacy = { feedback: 'known_legacy', tasks: 'known_legacy' };
  const cases = [
    ['pending version', 'pending_migration', `UPDATE schema_meta SET version = ${V - 1}`],
    ['future version', 'newer_store', `UPDATE schema_meta SET version = ${V + 1}`],
    ['missing schema_meta', 'metadata_schema_meta', 'DROP TABLE schema_meta'],
    ['schema_meta replaced by a view', 'metadata_schema_meta', `DROP TABLE schema_meta; CREATE VIEW schema_meta AS SELECT ${V} AS version, 0 AS applied_at`],
    ['weak schema_meta', 'metadata_schema_meta', 'DROP TABLE schema_meta; CREATE TABLE schema_meta (version INTEGER, applied_at INTEGER NOT NULL); INSERT INTO schema_meta VALUES (25, 0)'],
    ['missing daemon_lock', 'metadata_daemon_lock', 'DROP TABLE daemon_lock'],
    ['daemon_lock replaced by a view', 'metadata_daemon_lock', 'DROP TABLE daemon_lock; CREATE VIEW daemon_lock AS SELECT 1 AS id WHERE 0'],
    ['weak daemon_lock', 'metadata_daemon_lock', 'DROP TABLE daemon_lock; CREATE TABLE daemon_lock (id INTEGER PRIMARY KEY, holder_pid INTEGER NOT NULL, hostname TEXT NOT NULL, acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, alive INTEGER NOT NULL DEFAULT 1)'],
    ['missing config_kv', 'metadata_config_kv', 'DROP TABLE config_kv'],
    ['missing schema_migrations', 'metadata_schema_migrations', 'DROP TABLE schema_migrations'],
    ['empty schema_meta', 'invalid_schema_meta', 'DELETE FROM schema_meta'],
    ['duplicate schema_meta rows', 'invalid_schema_meta', 'INSERT INTO schema_meta VALUES (24, 0)'],
    ['noninteger schema_meta timestamp', 'invalid_schema_meta', "UPDATE schema_meta SET applied_at = 'bad'"],
    [`missing v${V} entry`, 'invalid_migration_ledger', `DELETE FROM schema_migrations WHERE to_version = ${V}`, legacy],
    [`duplicate v${V} entry`, 'invalid_migration_ledger', `INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) SELECT from_version, to_version, description, applied_at, applied_by FROM schema_migrations WHERE to_version = ${V}`, legacy],
    [`malformed v${V} entry`, 'invalid_migration_ledger', `UPDATE schema_migrations SET applied_at = 'bad' WHERE to_version = ${V}`, legacy],
    [`wrong v${V} source`, 'invalid_migration_ledger', `UPDATE schema_migrations SET from_version = ${V - 2} WHERE to_version = ${V}`, legacy],
    ['future ledger destination', 'invalid_migration_ledger', `INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) VALUES (${V}, ${V + 1}, 'future', 0, 'manual')`, legacy],
    ['future ledger source with historical destination', 'invalid_migration_ledger', `INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) VALUES (${V + 1}, ${V - 1}, 'future source', 0, 'manual')`, legacy],
    ['noninteger ledger source with historical destination', 'invalid_migration_ledger', `INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) VALUES (${V - 1.5}, ${V - 1}, 'invalid source', 0, 'manual')`, legacy],
    // Rev5 R5.6: missing, a table refuses its own repair and no other's (auto-schema-repair.test.mjs).
    ['missing feedback', 'shape_memory_feedback', 'DROP TABLE memory_feedback', { ...legacy, feedback: 'mismatch', tables: ['memory_feedback'] }],
    ['missing tasks', 'shape_tasks', 'DROP TABLE tasks', { ...legacy, tasks: 'mismatch' }],
    // Rev4 R4.4/R4.10: an unselected target's shape no longer refuses another table's repair; selected, it does.
    ['no-agent feedback', 'shape_memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace(/  agent .+\n/, '')}`, { ...legacy, feedback: 'mismatch', tables: ['memory_feedback'] }],
    ['NBSP in a feedback column name', 'shape_memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace('evidence TEXT', 'evidence TEXT')}`, { ...legacy, feedback: 'mismatch', tables: ['memory_feedback'] }],
    // Rev3 R3.12: a nullable attempts column now converges (auto-schema-repair.test.mjs T6/T7); a retyped or reordered
    // column is still refused by the layout gate (T9).
    ['retyped attempts', 'shape_tasks', `DROP TABLE tasks; ${LEGACY_TASKS.replace('attempts INTEGER NOT NULL', 'attempts TEXT NOT NULL')}`, { ...legacy, tasks: 'mismatch' }],
    ['reordered tasks columns', 'shape_tasks', `DROP TABLE tasks; ${LEGACY_TASKS.replace('  attempts INTEGER NOT NULL DEFAULT 0,\n', '').replace('  error_excerpt TEXT,', '  error_excerpt TEXT,\n  attempts INTEGER NOT NULL DEFAULT 0,')}`, { ...legacy, tasks: 'mismatch' }],
    // Rev4 R4.1/R4.10: only a missing or changed shipped unique index refuses; an extra index converges (T14).
    ['missing index', 'unique_index_tasks', `DROP INDEX ${TASK_INDEX}`, legacy],
    ['changed expression index predicate', 'unique_index_tasks', `DROP INDEX ${TASK_INDEX}; CREATE UNIQUE INDEX ${TASK_INDEX} ON tasks(json_extract(payload, '$.session_id')) WHERE type = 'summarize_pending' AND status IN ('queued', 'running')`, legacy],
    ['same index name on wrong table', 'unique_index_tasks', `DROP INDEX ${TASK_INDEX}; CREATE UNIQUE INDEX ${TASK_INDEX} ON memories(id)`, legacy],
    ['target trigger', 'unexpected_trigger', 'CREATE TRIGGER tasks_trigger AFTER UPDATE ON tasks BEGIN SELECT 1; END', legacy],
    ['other-table trigger', 'unexpected_trigger', 'CREATE TRIGGER bridge AFTER UPDATE ON config_kv BEGIN UPDATE tasks SET status = status; END', legacy],
    ['view referencing tasks', 'unexpected_view', 'CREATE VIEW task_view AS SELECT id FROM tasks', legacy],
    ['duplicate sequence', 'sequence_tasks', "INSERT INTO sqlite_sequence VALUES ('tasks', 0), ('tasks', 0)", legacy],
    ['case-variant sequence', 'sequence_tasks', "INSERT INTO sqlite_sequence VALUES ('TASKS', 0)", legacy],
    ['noninteger sequence', 'sequence_tasks', "INSERT INTO sqlite_sequence VALUES ('tasks', '7')", legacy],
    ['negative sequence', 'sequence_tasks', "INSERT INTO sqlite_sequence VALUES ('tasks', -1)", legacy],
    ['missing sequence for a populated table', 'sequence_tasks', `${ADD_TASK}; DELETE FROM sqlite_sequence WHERE name = 'tasks'`, legacy],
    ['sequence below the maximum ID', 'sequence_tasks', `${ADD_TASK}; UPDATE sqlite_sequence SET seq = 0 WHERE name = 'tasks'`, legacy]
  ];
  for (const [name, reason, sql, verdicts] of cases) {
    await t.test(name, (t) => {
      const f = fixture(t);
      f.db.exec(sql);
      const before = sha256(f.dbPath);
      assertRefusal(f, reason, verdicts);
      assert.equal(sha256(f.dbPath), before);
    });
  }

  await t.test('populated ASCII case-variant inbound FK refuses without cascading', (t) => {
    const f = fixture(t);
    f.db.exec(`${ADD_TASK}; CREATE TABLE child (task_id REFERENCES "TASKS"(id) ON DELETE CASCADE); INSERT INTO child VALUES (1)`);
    assertRefusal(f, 'foreign_keys_tasks', legacy);
    assert.equal(f.db.prepare(COUNT_TASKS).get().n, 1);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM child').get().n, 1);
  });
});

test('store resolution requires a regular single-link leaf and resolves only the parent', async (t) => {
  await t.test('missing leaf stays absent', (t) => {
    const dir = tempRoot(t);
    assertRefusal({ dbPath: path.join(dir, 'global.db'), dir }, 'store_missing');
    assert.deepEqual(readdirSync(dir), []);
  });
  await t.test('symlink leaf is refused', (t) => {
    const f = fixture(t);
    const alias = path.join(f.dir, 'linked.db');
    symlinkSync(f.dbPath, alias);
    assertRefusal({ ...f, dbPath: alias }, 'store_not_regular');
  });
  await t.test('a second hard link blocks opening the original path', (t) => {
    const f = fixture(t);
    linkSync(f.dbPath, path.join(f.dir, 'linked.db'));
    assertRefusal(f, 'store_link_count');
  });
  await t.test('aliased parent with spaces, # and ? opens the existing file', (t) => {
    const f = fixture(t, { special: true, legacy: false });
    const alias = path.join(f.root, 'alias');
    symlinkSync(f.dir, alias);
    const report = preview({ dbPath: path.join(alias, 'global.db') }, ['tasks', 'memory_feedback']);
    assert.equal(report.path, f.dbPath);
    assert.equal(report.version, V);
    assert.equal(report.expectedVersion, V);
    assert.deepEqual(report.tables.map(({ action, rows, sequence }) => [action, rows, sequence]), [
      ['already_current', '0', null], ['already_current', '0', null]
    ]);
    assert.equal(report.planId, preview(f, ['tasks', 'memory_feedback']).planId);
    assertNoRepairFiles(f.dir);
  });
});

test('fixed FTS allowlist is independent of the environment and binds accepted dependencies', (t) => {
  const previous = process.env.CCMEM_DISABLE_FTS5;
  t.after(() => {
    if (previous === undefined) delete process.env.CCMEM_DISABLE_FTS5;
    else process.env.CCMEM_DISABLE_FTS5 = previous;
  });
  delete process.env.CCMEM_DISABLE_FTS5;
  const probe = new DatabaseSync(':memory:');
  try {
    try {
      probe.exec("CREATE VIRTUAL TABLE temp.fts_probe USING fts5(content, tokenize='trigram')");
    } catch (error) {
      if (!/no such module: fts5|no such tokenizer: trigram/i.test(error.message)) throw error;
      t.skip(`SQLite FTS5 trigram capability unavailable (${error.message})`);
      return;
    }
  } finally {
    probe.close();
  }
  const canonical = fixture(t);
  const changed = fixture(t);
  const legacy = { feedback: 'known_legacy', tasks: 'known_legacy' };
  assert.deepEqual(canonical.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all().map(({ name }) => name),
    ['memories_ad', 'memories_ai', 'memories_au']);
  changed.db.exec(`DROP TRIGGER memories_ai;
    CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN ${ADD_TASK}; END`);
  const enabled = preview(canonical);
  assertRefusal(changed, 'unexpected_trigger', legacy);
  process.env.CCMEM_DISABLE_FTS5 = '1';
  assert.equal(preview(canonical).planId, enabled.planId);
  assertRefusal(changed, 'unexpected_trigger', legacy);
  const before = triggerDefinitions(canonical.db);
  assertApplied(apply(canonical, ['tasks'], { confirm: enabled.planId }));
  assert.deepEqual(triggerDefinitions(canonical.db), before);
  for (const disabled of ['0', '1']) {
    process.env.CCMEM_DISABLE_FTS5 = disabled;
    assertApplyRefusal(changed, ['tasks'], enabled.planId, 'unexpected_trigger');
  }
  const repaired = preview(canonical);
  canonical.db.exec('DROP TRIGGER memories_ai');
  assert.notEqual(preview(canonical).planId, repaired.planId);
});

const BOTH = ['memory_feedback', 'tasks'];
const LOCK_ROW = "INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at) VALUES (1, 9, 'synthetic', 0, 0)";
const EXCERPT = 'fixture-private-excerpt é\0尾';
const TARGET_ROWS = {
  tasks: `SELECT id, type, typeof(payload) AS payload_type, hex(payload) AS payload_bytes,
    scheduled_for, enqueued_at, started_at, finished_at, status, attempts,
    typeof(error_excerpt) AS excerpt_type, hex(error_excerpt) AS excerpt_bytes, duration_ms, reclaimed_ms, outcome FROM tasks ORDER BY id`,
  memory_feedback: `SELECT id, session_id, injection_source, injected_ids, outcome, outcome_locked,
    typeof(evidence) AS evidence_type, hex(evidence) AS evidence_bytes, recorded_at, agent FROM memory_feedback ORDER BY id`
};

function allIntegersExact(db, sql) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement.all();
}

function triggerDefinitions(db) {
  return db.prepare("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
}

function readback(dbPath, run) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return run(db); }
  finally { db.close(); }
}

function retainedState(db) {
  return {
    feedback: allIntegersExact(db, TARGET_ROWS.memory_feedback), tasks: allIntegersExact(db, TARGET_ROWS.tasks),
    metadata: allIntegersExact(db, 'SELECT * FROM schema_meta'),
    ledger: allIntegersExact(db, 'SELECT * FROM schema_migrations ORDER BY id'),
    sequence: allIntegersExact(db, 'SELECT * FROM sqlite_sequence ORDER BY name, seq'),
    config: allIntegersExact(db, 'SELECT * FROM config_kv ORDER BY key'),
    owners: allIntegersExact(db, 'SELECT * FROM daemon_lock ORDER BY id')
  };
}

function fullState(db) {
  return {
    ...retainedState(db),
    schema: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all(),
    stats: db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()
      ? allIntegersExact(db, 'SELECT * FROM sqlite_stat1 ORDER BY tbl, idx, stat') : []
  };
}

function seedBoth(db, firstTaskId = 9007199254740993n) {
  db.exec(`
    INSERT INTO memory_feedback (id, session_id, injection_source, injected_ids, evidence, recorded_at, agent)
      VALUES (5, 'synthetic', 'session_start', '[]', x'0080FF', 17, NULL),
             (6, 'synthetic', 'user_prompt_submit', '[]', NULL, 18, 'pi');
    INSERT INTO tasks (id, type, payload, scheduled_for, enqueued_at, status)
      VALUES (${firstTaskId}, 'synthetic', CAST(x'C3A900E5B0BE' AS TEXT), 11, 12, 'failed'),
             (${firstTaskId + 1n}, 'synthetic', x'00FFC0', 11, 12, 'superseded'),
             (${firstTaskId + 5n}, 'synthetic', NULL, 11, 12, 'success');
    DELETE FROM tasks WHERE id = ${firstTaskId + 5n};
    INSERT INTO config_kv VALUES ('daemon_owner_epoch', 'synthetic-isolated-epoch', 1);
  `);
  db.prepare('UPDATE tasks SET error_excerpt = ? WHERE id = ?').run(EXCERPT, firstTaskId);
}

function cli(dir, ...args) {
  const result = spawnSync(process.execPath, ['--no-warnings', CLI, 'admin', ...args], {
    cwd: path.dirname(dir), env: { ...process.env, CCMEM_DATA_ROOT: dir }, encoding: 'utf8', timeout: 20_000
  });
  assert.ifError(result.error);
  return result;
}

function repairCli(dir, ...args) {
  return cli(dir, 'repair-legacy-schema', ...args);
}

function commandTables(tables) {
  return tables.flatMap((table) => ['--table', table]);
}

function apply(f, tables = BOTH, { confirm = preview(f, tables).planId, onVerifiedBackup } = {}, operations) {
  assert.equal(typeof repair.applyLegacySchemaRepair, 'function', 'the repair module must expose verified apply');
  return repair.applyLegacySchemaRepair({ dbPath: f.dbPath, tables, confirm, onVerifiedBackup }, operations);
}

function assertApplied(result) {
  assert.equal(result.exitCode, 0, JSON.stringify(result.report));
  assert.equal(result.report.status, 'applied');
  assert.equal(result.report.transaction, 'committed');
  assertVerifiedBackup(result.report.backup);
  return result.report;
}

function assertVerifiedBackup(backup) {
  assert.equal(backup.state, 'verified');
  assert.match(path.basename(backup.path), /^global\.db\.bak\.\d+$/);
  assert.equal(sha256(backup.path), backup.sha256);
  assert.equal(lstatSync(backup.path).mode & 0o777, 0o600);
  assert.equal(lstatSync(backup.path).nlink, 1);
}

function assertApplyRefusal(f, tables, confirm, reason) {
  const { exitCode, report } = apply(f, tables, { confirm });
  assert.equal(exitCode, 1);
  assert.equal(report.status, 'refused', JSON.stringify(report));
  assert.equal(report.reason, reason);
  assert.equal(report.transaction, 'not_applied');
  assert.equal(report.backup.state, 'none');
  assert.equal(report.planId, undefined, 'an apply refusal must send the operator back to preview');
  assertNoRepairFiles(f.dir);
}

// All operations delegate to a real node:sqlite connection unless the test names a fault.
function observeWriter(observe, configure = () => {}) {
  return (uri) => {
    const db = new DatabaseSync(uri);
    configure(db);
    return {
      exec: (sql) => observe(db, sql, () => db.exec(sql), uri),
      // Rev3: the rebuild's INSERT binds fill values, so it is a prepared statement; observe its run like an exec.
      prepare: (sql) => {
        const statement = db.prepare(sql);
        if (!/^INSERT INTO main\./.test(sql)) return statement;
        return { run: (...args) => observe(db, sql, () => statement.run(...args), uri) };
      },
      close: db.close.bind(db)
    };
  };
}

function isLive(uri, f) {
  return fileURLToPath(uri) === f.dbPath;
}

function statRows(db, table) {
  return db.prepare('SELECT * FROM sqlite_stat1 WHERE tbl = ? ORDER BY idx, stat').all(table);
}

test('cli_requires_explicit_confirmation', (t) => {
  const dir = path.join(tempRoot(t), 'absent #?');
  const help = repairCli(dir, '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /repair-legacy-schema.*--table/);
  for (const args of [[], ['--table', 'tasks', '--apply', '--json'], ['--table', 'tasks', '--confirm', 'preview'], ['--table', 'tasks', '--dry-run', '--apply', '--confirm', 'preview']]) {
    const invalid = repairCli(dir, ...args);
    assert.equal(invalid.status, 64, invalid.stderr || invalid.stdout);
    assert.doesNotMatch(invalid.stderr, /database file|SQLITE/);
  }
  assert.equal(existsSync(dir), false);
  mkdirSync(dir, { mode: 0o700 });
  const missing = repairCli(dir, '--table', 'tasks', '--apply', '--confirm', 'preview', '--json');
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).reason, 'store_missing');
  assert.deepEqual(readdirSync(dir), []);
});

test('safe_apply_preserves_rows_and_dependency_semantics', async (t) => {
  for (const tables of [['memory_feedback'], ['tasks'], ['tasks', 'memory_feedback']]) {
    await t.test(tables.join(' + '), (t) => {
      const f = fixture(t, { special: true });
      // The existing diagnosis CLI reads MAX(tasks.id) as a Number. The separate
      // repaired-copy case below checks lossless repair of IDs outside that range.
      seedBoth(f.db, 93n);
      f.db.exec(`${LOCK_ROW};
        CREATE TABLE another (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);
        CREATE INDEX another_v ON another(v);
        INSERT INTO another(v) VALUES ('same'), ('same');
        INSERT INTO tasks (type, payload, scheduled_for, enqueued_at)
          VALUES ('summarize_pending', '{"session_id":"session","last_message_seq":7}', 1, 1);
        ANALYZE main.tasks; ANALYZE main.another;
        INSERT INTO sqlite_stat1 SELECT tbl, idx, stat FROM sqlite_stat1 WHERE tbl = 'another';
        UPDATE sqlite_stat1 SET stat = '99 19 8 1' WHERE tbl = 'tasks';
      `);
      const flags = commandTables(tables);
      const baseline = repairCli(f.dir, ...flags, '--json');
      assert.equal(baseline.status, 0, baseline.stderr);
      const plan = JSON.parse(baseline.stdout);
      assert.equal(plan.path, f.dbPath);
      assert.equal(plan.status, 'preview');
      assert.doesNotMatch(baseline.stdout + baseline.stderr, /fixture-private|synthetic-isolated-epoch/);
      assert.deepEqual(JSON.parse(repairCli(f.dir, ...flags, '--dry-run', '--json').stdout), plan);
      assertNoRepairFiles(f.dir);

      // The confirmation binds scope and structure. It must accept a newer value and a drained owner table.
      f.db.exec("UPDATE tasks SET error_excerpt = error_excerpt || ' revised' WHERE id = 93; DELETE FROM daemon_lock");
      const before = fullState(f.db);
      const result = repairCli(f.dir, ...flags, '--apply', '--confirm', plan.planId, '--json');
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout);
      assertApplied({ exitCode: result.status, report });
      const notices = result.stderr.trim().split('\n');
      assert.equal(notices.length, 1);
      assert.ok(notices[0].includes(report.backup.path));
      assert.ok(notices[0].includes(report.backup.sha256));
      assert.doesNotMatch(result.stdout + result.stderr, /fixture-private|synthetic-isolated-epoch/);
      assert.deepEqual(readback(report.backup.path, fullState), before);
      assert.deepEqual(readback(f.dbPath, retainedState), retainedStateFrom(before));
      assert.deepEqual(f.db.prepare('SELECT * FROM another ORDER BY id').all().map(({ v }) => v), ['same', 'same']);
      assert.equal(statRows(f.db, 'another').length, 2);
      assert.deepEqual(statRows(f.db, 'another'), readback(report.backup.path, (db) => statRows(db, 'another')));
      assert.equal(statRows(f.db, 'tasks')[0].stat === '99 19 8 1', !tables.includes('tasks'));
      const unselected = before.schema.filter(({ tbl_name }) => !tables.includes(tbl_name));
      assert.deepEqual(fullState(f.db).schema.filter(({ tbl_name }) => !tables.includes(tbl_name)), unselected);
      const diagnosis = cli(f.dir, 'diagnose', '--migrations', '--json');
      assert.equal(diagnosis.status, tables.length === 2 ? 0 : 1, diagnosis.stderr || diagnosis.stdout);
      assert.ok(diagnosis.stdout, diagnosis.stderr);
      const diagnoses = JSON.parse(diagnosis.stdout);
      for (const table of BOTH) assert.equal(diagnoses[`${table}_schema`].status, tables.includes(table) ? 'match' : 'known_legacy');
      assert.equal(currentOwnerEpoch(f.db), 'synthetic-isolated-epoch');
      const replayed = repairCli(f.dir, ...flags, '--apply', '--confirm', plan.planId, '--json');
      assert.equal(replayed.status, 1);
      assert.equal(JSON.parse(replayed.stdout).reason, 'stale_plan');
      const again = JSON.parse(repairCli(f.dir, ...flags, '--json').stdout);
      const noChange = repairCli(f.dir, ...flags, '--apply', '--confirm', again.planId, '--json');
      assert.equal(noChange.status, 0, noChange.stderr);
      assert.equal(JSON.parse(noChange.stdout).status, 'no_change');
      assert.equal(JSON.parse(noChange.stdout).backup.state, 'none');
      assert.equal(noChange.stderr, '');
      assert.equal(listMigrationBackups(f.dbPath).length, 1);
      assert.deepEqual(readdirSync(f.dir).filter((name) => name.startsWith('.global.db.')), []);
    });
  }
  await t.test('a selected current table keeps its existing planner statistics', (t) => {
    const f = fixture(t);
    seedBoth(f.db);
    assertApplied(apply(f, ['memory_feedback']));
    f.db.exec(`ANALYZE main.memory_feedback; ANALYZE main.tasks;
      UPDATE sqlite_stat1 SET stat = '93' WHERE tbl = 'memory_feedback'`);
    const feedbackStats = statRows(f.db, 'memory_feedback');
    assert.equal(feedbackStats[0].stat, '93');
    assert.deepEqual(assertApplied(apply(f)).rebuiltTables, ['tasks']);
    assert.deepEqual(readback(f.dbPath, (db) => statRows(db, 'memory_feedback')), feedbackStats);
  });
});

function retainedStateFrom({ schema, stats, ...rows }) {
  return rows;
}

test('apply_rechecks_confirmation_and_admission_before_backup', async (t) => {
  const cases = [
    ['selection', 'stale_plan', () => {}, BOTH],
    ['inode', 'stale_plan', (f) => {
      const replacement = path.join(f.dir, 'replacement');
      copyFileSync(f.dbPath, replacement);
      renameSync(f.dbPath, path.join(f.dir, 'original'));
      renameSync(replacement, f.dbPath);
    }],
    ['count alone', 'stale_plan', (f) => f.db.exec('DELETE FROM tasks')],
    ['sequence alone', 'stale_plan', (f) => f.db.exec("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'tasks'")],
    ['ASCII inbound FK', 'foreign_keys_tasks', (f) => f.db.exec('CREATE TABLE child (id REFERENCES "TASKS"(id) ON DELETE CASCADE); INSERT INTO child VALUES (1)')],
    ['hard link', 'store_link_count', (f) => linkSync(f.dbPath, path.join(f.dir, 'linked.db'))],
    ['symlink leaf', 'store_not_regular', (f) => {
      const original = path.join(f.dir, 'original.db');
      renameSync(f.dbPath, original);
      symlinkSync(original, f.dbPath);
    }],
    ['weak owner table', 'metadata_daemon_lock', (f) => f.db.exec('DROP TABLE daemon_lock; CREATE TABLE daemon_lock (id INTEGER)')]
  ];
  for (const [name, reason, change, tables = ['tasks']] of cases) {
    await t.test(name, (t) => {
      const f = fixture(t);
      f.db.exec(ADD_TASK);
      const token = preview(f).planId;
      change(f);
      const before = fullState(f.db);
      assertApplyRefusal(f, tables, token, reason);
      assert.deepEqual(fullState(f.db), before);
      if (name === 'ASCII inbound FK') assert.equal(f.db.prepare('SELECT count(*) AS n FROM child').get().n, 1);
    });
  }
  // Rev4 R4.4/R4.10: a memory_feedback of unknown shape (unselected) no longer blocks a tasks repair.
  await t.test('an unselected table of unknown shape does not block the selected repair', (t) => {
    const f = fixture(t);
    f.db.exec(ADD_TASK);
    f.db.exec('ALTER TABLE memory_feedback ADD COLUMN drift TEXT');
    const token = preview(f).planId;
    const { exitCode, report } = apply(f, ['tasks'], { confirm: token });
    assert.equal(exitCode, 0, JSON.stringify(report));
    assert.equal(report.status, 'applied');
    assert.deepEqual(report.rebuiltTables, ['tasks']);
  });
  await t.test('mode=rw refuses disappearance after lstat without creating the missing file', (t) => {
    const f = fixture(t, { special: true });
    const token = preview(f).planId;
    let tried = false;
    const result = apply(f, ['tasks'], { confirm: token }, {
      openExistingWriter(uri) {
        tried = true;
        assert.equal(new URL(uri).searchParams.get('mode'), 'rw');
        assert.equal(fileURLToPath(uri), f.dbPath);
        renameSync(f.dbPath, path.join(f.dir, 'moved.db'));
        return new DatabaseSync(uri);
      }
    });
    assert.equal(tried, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.transaction, 'not_applied');
    assert.equal(result.report.backup.state, 'none');
    assert.equal(existsSync(f.dbPath), false);
    assertNoRepairFiles(f.dir);
  });
  await t.test('unsupported journal is refused without changing the mode', (t) => {
    const f = fixture(t);
    const token = preview(f).planId;
    // TRUNCATE is connection-local like PERSIST, so force it only at the boundary on the real repair handle.
    let writer;
    const result = apply(f, ['tasks'], { confirm: token }, {
      openExistingWriter: observeWriter((_db, _sql, run) => run(), (db) => {
        writer = db;
        assert.equal(db.prepare('PRAGMA journal_mode = TRUNCATE').get().journal_mode, 'truncate');
      })
    });
    assert.ok(writer);
    assert.equal(result.report.reason, 'unsupported_journal_mode');
    assert.equal(result.report.backup.state, 'none');
    assertNoRepairFiles(f.dir);
  });
});

// Spec 2026-12-19-daemon-schema-repair-design.md (#635/#661/#693): a definition no one registered, with the shipped
// columns and indexes, is constraint-only drift -- planned and applied like a known legacy shape. The tester's `tasks`
// carried a status CHECK variant not in KNOWN_LEGACY_SHAPES and was refused `shape_tasks` with no way out.
test('constraint_only_drift_is_planned_and_applied', async (t) => {
  const variants = [
    ['tasks', `DROP TABLE tasks; ${LEGACY_TASKS.replace("'superseded'))", "'superseded', 'cancelled'))")}`, (db) => {
      db.prepare("INSERT INTO tasks(type, payload, scheduled_for, enqueued_at, status) VALUES ('t', 'p', 1, 1, 'skipped')").run();
    }],
    ['memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace('CHECK (injection_source', "CHECK (session_id <> ''), CHECK (injection_source")}`, (db) => {
      db.prepare("INSERT INTO memory_feedback(session_id, injection_source, injected_ids, recorded_at) VALUES ('s', 'summarize_pending', '[]', 1)").run();
    }],
    ['memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace("'pi'", "'PI'")}`, null]
  ];
  for (const [table, sql, write] of variants) {
    await t.test(`${table}: ${sql.slice(0, 60)}`, (t) => {
      const f = fixture(t);
      const index = f.db.prepare('SELECT sql FROM main.sqlite_schema WHERE name = ?').get(TASK_INDEX).sql;
      f.db.exec(sql);
      if (table === 'tasks') f.db.exec(index);
      assert.equal(describeMigrationSchemas(f.db)[`${table}_schema`].status, 'mismatch');
      // mutation: refuse `mismatch` again (the pre-spec gate) -> preview throws shape_*, red
      const planned = preview(f, [table]);
      assert.equal(planned.tables[0].action, 'rebuild');
      assertApplied(apply(f, [table], { confirm: planned.planId }));
      assert.equal(describeMigrationSchemas(f.db)[`${table}_schema`].status, 'match');
      if (write) write(f.db);
    });
  }
});

test('repaired_copies_accept_future_writes_and_preserve_empty_sequences', async (t) => {
  const f = fixture(t);
  seedBoth(f.db);
  const before = retainedState(f.db);
  assertApplied(apply(f));
  assert.deepEqual(readback(f.dbPath, retainedState), before);
  const copy = path.join(f.dir, 'repaired-copy.db');
  copyFileSync(f.dbPath, copy);
  const db = new DatabaseSync(copy);
  t.after(() => db.close());
  const insert = db.prepare("INSERT INTO tasks(type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, 1, 1, ?)");
  insert.setReadBigInts(true);
  const payload = JSON.stringify({ session_id: 'key', last_message_seq: 22 });
  assert.equal(insert.run(payload, 'skipped').lastInsertRowid, 9007199254740999n);
  insert.run(payload, 'queued');
  // Migration 025: one queued row per session; a running row beside it is how a Stop during a run queues the next.
  assert.throws(() => insert.run(payload, 'queued'), (error) => error.errcode === 2067);
  insert.run(payload, 'running');
  insert.run(payload, 'success');
  assert.equal(db.prepare("SELECT count(*) AS n FROM tasks WHERE type = 'summarize_pending'").get().n, 4);

  const config = path.join(f.dir, 'config.json');
  writeFileSync(config, JSON.stringify({
    embedding: { enabled: false },
    summarize: { min_transcript_after_clean: 1, quality_gate: { enabled: false }, content_refiner: { enabled: false } }
  }), { mode: 0o600, flag: 'wx' });
  for (const [name, value] of Object.entries({ CCMEM_DATA_ROOT: f.dir, CCMEM_CONFIG_PATH: config, CCMEM_TEST_MODE: '1', CCMEM_CLAUDE_P_COMMAND: '/usr/bin/false' })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const sessionId = 'repair-judgment';
  const now = Date.now();
  const memId = Number(db.prepare(`INSERT INTO memories (scope, type, content, source, trust_score, status, decay_status,
    pinned, last_touched_at, created_at, updated_at, tags)
    VALUES ('global', 'rule', 'fixture injected memory', 'auto_inferred', 0.5, 'active', 'active', 0, ?, ?, ?, '[]')`).run(now, now, now).lastInsertRowid);
  db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent)
    VALUES (?, 1, 'user_prompt_submit', ?, ?, 'codex')`).run(sessionId, JSON.stringify([memId]), now - 1000);
  const transcript = path.join(f.dir, `${sessionId}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Keep verification runs unfiltered. '.repeat(10) }] } })}\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'acknowledged' } })}\n`, { mode: 0o600, flag: 'wx' });
  const judgment = JSON.stringify({ synthesized: [{ content: 'A synthetic rule for the repair acceptance test', type: 'rule', scope: 'project', tags: [], learned: 'x' }], used_memory_ids: [memId] });
  const { modelAnswering, seedSummarizeTask } = await import('../helpers/summarize-task.mjs');
  const task = seedSummarizeTask(db, { sessionId, transcriptPath: transcript, agent: 'codex', parser: 'claude-code', projectKey: 'synthetic/project', updatedAt: now, id: 100 });
  await runSummarizePending(db, task, { callModel: modelAnswering(judgment) });
  assert.deepEqual(db.prepare(`SELECT outcome, injected_ids, agent FROM memory_feedback
    WHERE session_id = ? AND injection_source = 'summarize_pending' ORDER BY outcome`).all(sessionId).map((row) => ({ ...row })), [
    { outcome: 'judged_by_extraction', injected_ids: JSON.stringify([memId]), agent: 'codex' },
    { outcome: 'used_by_extraction', injected_ids: JSON.stringify([memId]), agent: 'codex' }
  ]);

  for (const high of [null, 0, 41]) {
    await t.test(`empty sequence ${high}`, (t) => {
      const empty = fixture(t);
      if (high !== null) empty.db.prepare("INSERT INTO sqlite_sequence VALUES ('tasks', ?)").run(BigInt(high));
      assertApplied(apply(empty, ['tasks']));
      assert.equal(readback(empty.dbPath, (db) => counts(db).sequence), high);
      empty.db.exec(ADD_TASK);
      assert.equal(empty.db.prepare('SELECT id FROM tasks').get().id, (high ?? 0) + 1);
    });
  }
});

test('reservation_blocks_owner_and_writer', async (t) => {
  for (const owner of ['stale', 'credentialed', 'noncanonical id']) {
    await t.test(owner, (t) => {
      const f = fixture(t);
      const token = preview(f).planId;
      if (owner === 'stale') f.db.exec(LOCK_ROW);
      if (owner === 'credentialed') assert.ok(acquireDaemonLock(f.db).credential.epoch);
      if (owner === 'noncanonical id') f.db.exec(`PRAGMA ignore_check_constraints = ON; ${LOCK_ROW.replace('VALUES (1,', 'VALUES (2,')}; PRAGMA ignore_check_constraints = OFF`);
      const before = fullState(f.db);
      assertApplyRefusal(f, ['tasks'], token, 'daemon_lock_present');
      assert.deepEqual(readback(f.dbPath, fullState), before);
    });
  }
  const f = fixture(t, { journal: 'WAL' });
  f.db.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE)');
  const mainHash = sha256(f.dbPath);
  f.db.exec(`${ADD_TASK}; INSERT INTO config_kv VALUES ('daemon_owner_epoch', 'isolated-wal', 1)`);
  assert.equal(sha256(f.dbPath), mainHash);
  assert.ok(readFileSync(`${f.dbPath}-wal`).length > 32);
  const other = new DatabaseSync(f.dbPath);
  t.after(() => other.close());
  other.exec('PRAGMA busy_timeout = 5');
  const barriers = [];
  function contend(stage) {
    barriers.push(stage);
    assert.throws(() => other.exec(ADD_TASK), (error) => error.errcode === 5);
    assert.throws(() => acquireDaemonLock(other), (error) => error.errcode === 5);
    assert.equal(other.prepare(COUNT_TASKS).get().n, 1);
    assert.equal(other.prepare('SELECT count(*) AS n FROM daemon_lock').get().n, 0);
  }
  const report = assertApplied(apply(f, ['tasks'], {}, {
    createBackup(...args) {
      contend('before publication');
      return createMigrationBackup(...args);
    },
    openExistingWriter: observeWriter((_db, sql, run, uri) => {
      if (!isLive(uri, f) && /DROP TABLE main\.tasks/i.test(sql)) contend('during rehearsal');
      return run();
    })
  }));
  assert.deepEqual(barriers, ['before publication', 'during rehearsal']);
  assert.equal(readback(report.backup.path, currentOwnerEpoch), 'isolated-wal');
  assert.equal(readback(f.dbPath, currentOwnerEpoch), 'isolated-wal');
  assert.equal(readback(report.backup.path, (db) => db.prepare('SELECT payload FROM tasks').get().payload), 'fixture-private-payload');
  const token = preview(f).planId;
  other.exec('BEGIN IMMEDIATE');
  try {
    const interrupted = apply(f, ['tasks'], { confirm: token }, {
      openExistingWriter: observeWriter((db, sql, run) => {
        if (sql === 'BEGIN IMMEDIATE') db.exec('PRAGMA busy_timeout = 5');
        return run();
      })
    });
    assert.equal(interrupted.exitCode, 1);
    assert.equal(interrupted.report.phase, 'reservation');
    assert.equal(interrupted.report.errcode, 5);
    assert.equal(interrupted.report.backup.state, 'none');
  } finally { other.exec('ROLLBACK'); }
});

test('fsync_failure_after_link_is_not_applied', async (t) => {
  for (const stage of ['before link', 'after link', 'changed snapshot', 'during rehearsal', 'link added during publication']) {
    await t.test(stage, (t) => {
      const f = fixture(t);
      seedBoth(f.db);
      const previous = createMigrationBackup(f.dbPath, null, { prune: false });
      const before = fullState(f.db);
      let linked;
      let notices = 0;
      let liveDdl = 0;
      const result = apply(f, BOTH, { onVerifiedBackup() { notices++; } }, {
        createBackup(dbPath, sourceDb, options) {
          if (stage === 'before link') throw new Error('before link fault');
          const file = createMigrationBackup(dbPath, sourceDb, {
            ...options,
            onLinked(file) {
              linked = file;
              options.onLinked(file);
              if (stage === 'link added during publication') linkSync(f.dbPath, path.join(f.dir, 'live-alias'));
            },
            ...(stage === 'after link' && { syncDirectory() { throw new Error('after link fsync fault'); } })
          });
          if (stage === 'changed snapshot') {
            const backup = new DatabaseSync(file);
            try { backup.exec("UPDATE tasks SET error_excerpt = 'changed fixture snapshot'"); }
            finally { backup.close(); }
          }
          return file;
        },
        openExistingWriter: observeWriter((_db, sql, run, uri) => {
          if (/DROP TABLE main\./i.test(sql)) {
            if (isLive(uri, f)) liveDdl++;
            else if (stage === 'during rehearsal') throw new Error('rehearsal fault');
          }
          return run();
        })
      });
      const { report } = result;
      assert.equal(result.exitCode, 1, JSON.stringify(report));
      assert.equal(report.phase, stage === 'during rehearsal' ? 'rehearsal' : 'backup');
      assert.equal(report.transaction, 'not_applied');
      const states = { 'before link': 'none', 'during rehearsal': 'verified' };
      assert.equal(report.backup.state, states[stage] ?? 'unverified');
      assert.equal(report.backup.path, linked ?? null);
      assert.equal(notices, stage === 'during rehearsal' ? 1 : 0);
      assert.equal(liveDdl, 0);
      assert.ok(existsSync(previous));
      if (linked) assert.ok(existsSync(linked));
      assert.deepEqual(readback(f.dbPath, fullState), before);
    });
  }
});

test('invalidated_backup_loses_verified_state_and_hash', async (t) => {
  for (const phase of ['rehearsal', 'commit']) {
    await t.test(phase, (t) => {
      const f = fixture(t);
      seedBoth(f.db);
      const before = fullState(f.db);
      const moved = path.join(f.dir, 'moved-backup.db');
      let verified;
      let liveDrops = 0;
      let liveCommits = 0;
      let rollbacks = 0;
      const result = apply(f, BOTH, {
        onVerifiedBackup(backup) {
          verified = backup;
          assertVerifiedBackup({ state: 'verified', ...backup });
          if (phase === 'rehearsal') {
            renameSync(backup.path, moved);
            copyFileSync(moved, backup.path);
            assert.notEqual(lstatSync(backup.path).ino, lstatSync(moved).ino);
          }
        }
      }, {
        openExistingWriter: observeWriter((_db, sql, run, uri) => {
          const value = run();
          if (isLive(uri, f)) {
            if (/DROP TABLE main\./i.test(sql)) liveDrops++;
            if (phase === 'commit' && sql.startsWith('INSERT INTO main.tasks ')) renameSync(verified.path, moved);
            if (sql === 'COMMIT') liveCommits++;
            if (sql === 'ROLLBACK') rollbacks++;
          }
          return value;
        })
      });
      const { report } = result;
      assert.equal(result.exitCode, 1, JSON.stringify(report));
      assert.equal(report.status, 'failed');
      assert.equal(report.phase, phase);
      assert.equal(report.transaction, phase === 'rehearsal' ? 'not_applied' : 'rolled_back');
      assert.equal(liveDrops, phase === 'rehearsal' ? 0 : 2);
      assert.equal(liveCommits, 0);
      assert.equal(rollbacks, 1);
      assert.deepEqual(readback(f.dbPath, fullState), before);
      assert.equal(sha256(moved), verified.sha256);
      assert.equal(existsSync(verified.path), phase === 'rehearsal');
      assert.deepEqual(report.backup, { state: 'unverified', path: verified.path, sha256: null });
    });
  }
});

test('second_table_failure_rolls_back_both', async (t) => {
  for (const journal of ['DELETE', 'WAL']) {
    for (const failure of ['second table', 'before commit', 'identity before commit']) {
      await t.test(`${journal}: ${failure}`, (t) => {
        const f = fixture(t, { journal });
        seedBoth(f.db);
        const before = fullState(f.db);
        let rolledBack = 0;
        let commits = 0;
        const result = apply(f, BOTH, {}, {
          openExistingWriter: observeWriter((db, sql, run, uri) => {
            if (isLive(uri, f)) {
              if (/DROP TABLE main\.tasks/i.test(sql) && failure === 'second table') {
                assert.equal(describeMigrationSchemas(db).memory_feedback_schema.status, 'match');
                throw new Error('second table fault');
              }
              if (sql === 'COMMIT') {
                commits++;
                if (failure === 'before commit') throw new Error('precommit fault');
              }
              if (/DROP TABLE main\.tasks/i.test(sql) && failure === 'identity before commit') {
                linkSync(f.dbPath, path.join(f.dir, 'linked-during-rebuild'));
              }
              if (sql === 'ROLLBACK') {
                run();
                rolledBack++;
                return;
              }
            }
            return run();
          })
        });
        assert.equal(result.exitCode, 1, JSON.stringify(result.report));
        assert.equal(result.report.transaction, 'rolled_back');
        assert.equal(rolledBack, 1);
        assert.equal(commits, failure === 'before commit' ? 1 : 0);
        assertVerifiedBackup(result.report.backup);
        assert.deepEqual(readback(f.dbPath, fullState), before);
        assert.deepEqual(readback(result.report.backup.path, fullState), before);
      });
    }
  }
});

test('live_verification_detects_changed_bytes_after_an_embedded_nul', (t) => {
  const f = fixture(t);
  seedBoth(f.db);
  const before = fullState(f.db);
  let changed = false;
  const result = apply(f, BOTH, {}, {
    openExistingWriter: observeWriter((db, sql, run, uri) => {
      const value = run();
      if (isLive(uri, f) && sql.startsWith('INSERT INTO main.tasks ')) {
        const update = db.prepare('UPDATE tasks SET error_excerpt = ? WHERE id = 9007199254740993');
        changed = update.run(EXCERPT.replace('尾', '末')).changes === 1;
      }
      return value;
    })
  });
  assert.ok(changed);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.phase, 'verification');
  assert.equal(result.report.transaction, 'rolled_back');
  assert.match(result.report.error, /Rows in tasks differ/);
  assertVerifiedBackup(result.report.backup);
  assert.deepEqual(readback(f.dbPath, fullState), before);
});

test('delete_reader_blocks_real_commit', (t) => {
  const f = fixture(t);
  seedBoth(f.db);
  const before = fullState(f.db);
  const reader = new DatabaseSync(f.dbPath);
  t.after(() => reader.close());
  let commits = 0;
  let rollbacks = 0;
  let sqliteCode;
  let readerStarted = false;
  let result;
  try {
    result = apply(f, BOTH, {}, {
      openExistingWriter: observeWriter((db, sql, run, uri) => {
        if (!isLive(uri, f)) return run();
        if (sql === 'COMMIT') {
          commits++;
          assert.equal(describeMigrationSchemas(db).tasks_schema.status, 'match');
          db.exec('PRAGMA busy_timeout = 5');
          reader.exec('BEGIN');
          readerStarted = true;
          assert.deepEqual(fullState(reader), before);
          try { return run(); }
          catch (error) { sqliteCode = error.errcode; throw error; }
        }
        if (sql === 'ROLLBACK') {
          run();
          rollbacks++;
          return;
        }
        return run();
      }, (db) => db.exec('PRAGMA cache_spill = OFF'))
    });
    assert.equal(readerStarted, true);
    assert.equal(sqliteCode, 5, 'the real SQLite COMMIT must report SQLITE_BUSY');
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.phase, 'commit');
    assert.equal(result.report.transaction, 'rolled_back');
    assert.equal(result.report.errcode, 5);
    assert.equal(commits, 1);
    assert.equal(rollbacks, 1);
  } finally {
    if (readerStarted) reader.exec('ROLLBACK');
  }
  assertVerifiedBackup(result.report.backup);
  assert.deepEqual(readback(f.dbPath, fullState), before);
});

test('indeterminate_and_cleanup_failures_keep_transaction_evidence', async (t) => {
  await t.test('an unsuccessful explicit rollback leaves the outcome indeterminate', (t) => {
    const f = fixture(t);
    seedBoth(f.db);
    const before = fullState(f.db);
    let rollbackAttempts = 0;
    const result = apply(f, BOTH, {}, {
      openExistingWriter: observeWriter((_db, sql, run, uri) => {
        if (isLive(uri, f) && /DROP TABLE main\.tasks/i.test(sql)) throw new Error('live rebuild fault');
        if (isLive(uri, f) && sql === 'ROLLBACK') {
          rollbackAttempts++;
          throw new Error('rollback unavailable');
        }
        return run();
      })
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.phase, 'rebuild');
    assert.equal(result.report.transaction, 'indeterminate');
    assert.match(result.report.error, /live rebuild fault/);
    assert.match(result.report.rollbackError, /rollback unavailable/);
    assert.equal(rollbackAttempts, 1);
    assertVerifiedBackup(result.report.backup);
    assert.deepEqual(readback(f.dbPath, fullState), before, 'separate readback after close');
  });
  await t.test('cleanup failure preserves a successful commit', (t) => {
    const f = fixture(t);
    seedBoth(f.db);
    let rollbackAttempts = 0;
    let realCommits = 0;
    const result = apply(f, BOTH, {}, {
      openExistingWriter: observeWriter((_db, sql, run, uri) => {
        if (isLive(uri, f) && sql === 'ROLLBACK') rollbackAttempts++;
        const value = run();
        if (isLive(uri, f) && sql === 'COMMIT') realCommits++;
        return value;
      }),
      removeScratch() { throw new Error('scratch cleanup fault'); }
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.status, 'failed');
    assert.equal(result.report.phase, 'cleanup');
    assert.equal(result.report.transaction, 'committed');
    assert.match(result.report.error, /scratch cleanup fault/);
    assert.equal(lstatSync(result.report.scratchPath).mode & 0o777, 0o700);
    assert.equal(realCommits, 1);
    assert.equal(rollbackAttempts, 0);
    assertVerifiedBackup(result.report.backup);
    assert.equal(readback(f.dbPath, (db) => describeMigrationSchemas(db).tasks_schema.status), 'match');
    assert.equal(readback(f.dbPath, (db) => describeMigrationSchemas(db).memory_feedback_schema.status), 'match');
  });
});

const STORE_SUFFIXES = ['', '-wal', '-shm', '-journal'];

function copyStoreSet(from, to) {
  return STORE_SUFFIXES.filter((suffix) => existsSync(from + suffix)).map((suffix) => {
    copyFileSync(from + suffix, to + suffix);
    return suffix;
  });
}

function syncFile(file) {
  const fd = openSync(file, 'r');
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function checkedOfflineState(file) {
  // An offline disposable copy must be writable so SQLite can replay a hot journal.
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    return { state: fullState(db), verdicts: describeMigrationSchemas(db) };
  } finally { db.close(); }
}

test('offline_readback_classifies_killed_repair_and_operator_restore', async (t) => {
  await t.test('freeze and replay a rollback journal after SIGKILL before commit', (t) => {
    const f = fixture(t);
    seedBoth(f.db);
    f.db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 32)
      INSERT INTO tasks (type, payload, scheduled_for, enqueued_at)
      SELECT 'synthetic', zeroblob(4096), 1, 1 FROM n`);
    const mainHash = sha256(f.dbPath);
    const before = fullState(f.db);
    const confirm = preview(f, BOTH).planId;
    const child = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      import { fileURLToPath } from 'node:url';
      import { writeSync } from 'node:fs';
      import { applyLegacySchemaRepair } from ${JSON.stringify(REPAIR_MODULE)};
      const [dbPath, confirm] = process.argv.slice(1);
      const result = applyLegacySchemaRepair({ dbPath, confirm, tables: ['tasks', 'memory_feedback'] }, {
        openExistingWriter(uri) {
          const db = new DatabaseSync(uri);
          if (fileURLToPath(uri) === dbPath) db.exec('PRAGMA cache_size = 2; PRAGMA cache_spill = ON');
          return { prepare: db.prepare.bind(db), close: db.close.bind(db), exec(sql) {
            const result = db.exec(sql);
            if (fileURLToPath(uri) === dbPath && /DROP TABLE main\\.tasks/i.test(sql)) {
              writeSync(1, 'live DDL executed\\n');
              process.kill(process.pid, 'SIGKILL');
            }
            return result;
          } };
        }
      });
      writeSync(2, JSON.stringify(result));
    `, f.dbPath, confirm], { cwd: f.dir, env: { ...process.env, CCMEM_DATA_ROOT: f.dir }, encoding: 'utf8', timeout: 20_000 });
    assert.ifError(child.error);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(child.stdout, 'live DDL executed\n');
    assert.notEqual(sha256(f.dbPath), mainHash, 'uncommitted pages reached the main file');
    assert.equal(readFileSync(`${f.dbPath}-journal`).subarray(0, 8).toString('hex'), 'd9d505f920a163d7');
    const frozen = path.join(f.dir, 'frozen');
    const disposable = path.join(f.dir, 'readback');
    mkdirSync(frozen, { mode: 0o700 });
    mkdirSync(disposable, { mode: 0o700 });
    const frozenDb = path.join(frozen, 'global.db');
    const disposableDb = path.join(disposable, 'global.db');
    assert.ok(copyStoreSet(f.dbPath, frozenDb).includes('-journal'));
    copyStoreSet(frozenDb, disposableDb);
    const read = checkedOfflineState(disposableDb);
    assert.deepEqual(read.state, before);
    assert.equal(read.verdicts.tasks_schema.status, 'known_legacy');
    assert.equal(read.verdicts.memory_feedback_schema.status, 'known_legacy');
  });

  await t.test('preserve a committed WAL set before restoring a verified standalone backup', (t) => {
    const f = fixture(t, { journal: 'WAL' });
    f.db.exec('PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE)');
    const mainHash = sha256(f.dbPath);
    seedBoth(f.db);
    assert.equal(sha256(f.dbPath), mainHash, 'seed rows exist only in the committed WAL');
    const before = fullState(f.db);
    const { backup } = assertApplied(apply(f));
    const offline = path.join(f.dir, 'offline');
    const preserved = path.join(f.dir, 'preserved');
    const disposable = path.join(f.dir, 'readback');
    for (const dir of [offline, preserved, disposable]) mkdirSync(dir, { mode: 0o700 });
    const offlineDb = path.join(offline, 'global.db');
    const savedDb = path.join(preserved, 'global.db');
    const disposableDb = path.join(disposable, 'global.db');
    const suffixes = copyStoreSet(f.dbPath, offlineDb);
    assert.ok(suffixes.includes('-wal'));
    copyStoreSet(offlineDb, disposableDb);
    const committed = checkedOfflineState(disposableDb);
    assert.equal(committed.verdicts.tasks_schema.status, 'match');
    assert.equal(committed.verdicts.memory_feedback_schema.status, 'match');
    assert.deepEqual(retainedStateFrom(committed.state), retainedStateFrom(before));

    const staged = path.join(offline, 'staged.db');
    copyFileSync(backup.path, staged);
    chmodSync(staged, 0o600);
    assert.equal(sha256(staged), backup.sha256);
    assert.deepEqual(checkedOfflineState(staged).state, before);
    assert.throws(() => {
      const legacy = new DatabaseSync(staged);
      try { legacy.exec("INSERT INTO tasks (type, scheduled_for, enqueued_at, status) VALUES ('synthetic', 1, 1, 'skipped')"); }
      finally { legacy.close(); }
    }, (error) => error.errcode === 275);
    syncFile(staged);
    const preservedHashes = suffixes.map((suffix) => sha256(offlineDb + suffix));
    for (const suffix of suffixes) renameSync(offlineDb + suffix, savedDb + suffix);
    assert.deepEqual(readdirSync(offline), ['staged.db']);
    renameSync(staged, offlineDb);
    syncFile(offline);
    assert.deepEqual(checkedOfflineState(offlineDb).state, before);
    assert.deepEqual(suffixes.map((suffix) => sha256(savedDb + suffix)), preservedHashes);
    assertVerifiedBackup(backup);
  });
});
