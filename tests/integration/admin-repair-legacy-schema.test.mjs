import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildMigrationSchemaReference, describeMigrationSchemas } from '../../scripts/lib/admin/feedback-schema.mjs';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { parseRepairLegacySchemaArgs, previewLegacySchemaRepair } from '../../scripts/lib/admin/repair-legacy-schema.mjs';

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
  CHECK (status IN ('queued', 'running', 'success', 'failed', 'superseded'))
)`;
const TASK_INDEX = 'uniq_tasks_summarize_session_seq';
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
  assert.deepEqual(parseRepairLegacySchemaArgs(['--table', 'tasks']), {
    tables: ['tasks'], apply: false, confirm: null, json: false, help: false
  });
  assert.deepEqual(parseRepairLegacySchemaArgs(['--table', 'tasks', '--dry-run', '--json']), {
    tables: ['tasks'], apply: false, confirm: null, json: true, help: false
  });
  assert.deepEqual(parseRepairLegacySchemaArgs(['--table', 'tasks', '--apply', '--confirm', 'token']), {
    tables: ['tasks'], apply: true, confirm: 'token', json: false, help: false
  });
  assert.equal(parseRepairLegacySchemaArgs(['--help']).help, true);
  for (const args of [
    [], ['--table'], ['--table', '--json'], ['--table', 'other'], ['--help', '--json'], ['--help', '--help'],
    ...[
      ['--table', 'tasks'], ['--unknown'], ['positional'], ['--json', '--json'], ['--dry-run', '--dry-run'],
      ['--apply'], ['--apply', '--confirm'], ['--apply', '--confirm', '--json'], ['--confirm', 'token'],
      ['--apply', '--apply', '--confirm', 'token'], ['--apply', '--confirm', 'token', '--confirm', 'other'],
      ['--apply', '--dry-run', '--confirm', 'token']
    ].map((extra) => ['--table', 'tasks', ...extra])
  ]) {
    assert.throws(() => parseRepairLegacySchemaArgs(args), (error) => error.exitCode === 64, JSON.stringify(args));
  }
});

test('refuses ambiguous metadata, unreviewed DDL and unsafe dependencies', async (t) => {
  const legacy = { feedback: 'known_legacy', tasks: 'known_legacy' };
  const cases = [
    ['pending version', 'pending_migration', 'UPDATE schema_meta SET version = 23'],
    ['future version', 'newer_store', 'UPDATE schema_meta SET version = 25'],
    ['missing schema_meta', 'metadata_schema_meta', 'DROP TABLE schema_meta'],
    ['schema_meta replaced by a view', 'metadata_schema_meta', 'DROP TABLE schema_meta; CREATE VIEW schema_meta AS SELECT 24 AS version, 0 AS applied_at'],
    ['weak schema_meta', 'metadata_schema_meta', 'DROP TABLE schema_meta; CREATE TABLE schema_meta (version INTEGER, applied_at INTEGER NOT NULL); INSERT INTO schema_meta VALUES (24, 0)'],
    ['missing daemon_lock', 'metadata_daemon_lock', 'DROP TABLE daemon_lock'],
    ['daemon_lock replaced by a view', 'metadata_daemon_lock', 'DROP TABLE daemon_lock; CREATE VIEW daemon_lock AS SELECT 1 AS id WHERE 0'],
    ['weak daemon_lock', 'metadata_daemon_lock', 'DROP TABLE daemon_lock; CREATE TABLE daemon_lock (id INTEGER PRIMARY KEY, holder_pid INTEGER NOT NULL, hostname TEXT NOT NULL, acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, alive INTEGER NOT NULL DEFAULT 1)'],
    ['missing config_kv', 'metadata_config_kv', 'DROP TABLE config_kv'],
    ['missing schema_migrations', 'metadata_schema_migrations', 'DROP TABLE schema_migrations'],
    ['empty schema_meta', 'invalid_schema_meta', 'DELETE FROM schema_meta'],
    ['duplicate schema_meta rows', 'invalid_schema_meta', 'INSERT INTO schema_meta VALUES (23, 0)'],
    ['noninteger schema_meta timestamp', 'invalid_schema_meta', "UPDATE schema_meta SET applied_at = 'bad'"],
    ['missing v24 entry', 'invalid_migration_ledger', 'DELETE FROM schema_migrations WHERE to_version = 24', legacy],
    ['duplicate v24 entry', 'invalid_migration_ledger', 'INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) SELECT from_version, to_version, description, applied_at, applied_by FROM schema_migrations WHERE to_version = 24', legacy],
    ['malformed v24 entry', 'invalid_migration_ledger', "UPDATE schema_migrations SET applied_at = 'bad' WHERE to_version = 24", legacy],
    ['wrong v24 source', 'invalid_migration_ledger', 'UPDATE schema_migrations SET from_version = 22 WHERE to_version = 24', legacy],
    ['future ledger destination', 'invalid_migration_ledger', "INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) VALUES (24, 25, 'future', 0, 'manual')", legacy],
    ['future ledger source with historical destination', 'invalid_migration_ledger', "INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) VALUES (25, 23, 'future source', 0, 'manual')", legacy],
    ['noninteger ledger source with historical destination', 'invalid_migration_ledger', "INSERT INTO schema_migrations (from_version, to_version, description, applied_at, applied_by) VALUES (22.5, 23, 'invalid source', 0, 'manual')", legacy],
    ['missing unselected feedback', 'shape_memory_feedback', 'DROP TABLE memory_feedback', { ...legacy, feedback: 'mismatch' }],
    ['missing tasks', 'shape_tasks', 'DROP TABLE tasks', { ...legacy, tasks: 'mismatch' }],
    ['no-agent feedback', 'shape_memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace(/  agent .+\n/, '')}`, { ...legacy, feedback: 'mismatch' }],
    ['extra feedback CHECK', 'shape_memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace('CHECK (injection_source', "CHECK (session_id <> ''), CHECK (injection_source")}`, { ...legacy, feedback: 'mismatch' }],
    ['NBSP in a feedback column name', 'shape_memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace('evidence TEXT', 'evidence TEXT')}`, { ...legacy, feedback: 'mismatch' }],
    ['feedback literal case', 'shape_memory_feedback', `DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace("'pi'", "'PI'")}`, { ...legacy, feedback: 'mismatch' }],
    ['nullable attempts', 'shape_tasks', `DROP TABLE tasks; ${LEGACY_TASKS.replace('attempts INTEGER NOT NULL', 'attempts INTEGER')}`, { ...legacy, tasks: 'mismatch' }],
    ['missing index', 'indexes_tasks', `DROP INDEX ${TASK_INDEX}`, legacy],
    ['extra index', 'indexes_tasks', 'CREATE INDEX tasks_extra ON tasks(status)', legacy],
    ['changed expression index predicate', 'indexes_tasks', `DROP INDEX ${TASK_INDEX}; CREATE UNIQUE INDEX ${TASK_INDEX} ON tasks(type, json_extract(payload, '$.session_id'), json_extract(payload, '$.last_message_seq')) WHERE type = 'summarize_pending' AND status = 'queued'`, legacy],
    ['same index name on wrong table', 'indexes_tasks', `DROP INDEX ${TASK_INDEX}; CREATE UNIQUE INDEX ${TASK_INDEX} ON memories(id)`, legacy],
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
    assert.equal(report.version, 24);
    assert.equal(report.expectedVersion, 24);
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
  canonical.db.exec('DROP TRIGGER memories_ai');
  assert.notEqual(preview(canonical).planId, enabled.planId);
});
