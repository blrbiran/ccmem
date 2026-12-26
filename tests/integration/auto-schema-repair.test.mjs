import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acquireDaemonLock } from '../../scripts/daemon/lock.mjs';
import { describeMigrationSchemas } from '../../scripts/lib/admin/feedback-schema.mjs';
import { autoRepairLegacySchema, REPAIR_MARKER } from '../../scripts/lib/admin/auto-schema-repair.mjs';
import { applyLegacySchemaRepair, previewLegacySchemaRepair } from '../../scripts/lib/admin/repair-legacy-schema.mjs';
import { ensureSchema } from '../../scripts/lib/db.mjs';

// Spec 2026-12-19-daemon-schema-repair-design.md (rev2): the daemon rebuilds constraint-only drift of memory_feedback /
// tasks at start, holding its lock, behind an attempt marker outside the store; a person never runs the repair for it.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MAIN = path.join(ROOT, 'scripts/daemon/main.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  CHECK (session_id <> ''),
  CHECK (injection_source IN ('user_prompt_submit', 'session_start'))
)`;

function store(t, { legacy = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ccmem-auto-repair-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'global.db');
  writeFileSync(dbPath, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(dbPath);
  ensureSchema(db);
  if (legacy) db.exec(`DROP TABLE memory_feedback; ${LEGACY_FEEDBACK}`);
  db.exec("PRAGMA journal_mode = WAL");
  return { root, dbPath, db };
}

const backups = (root) => readdirSync(root).filter((name) => name.startsWith('global.db.bak.'));
const audits = (db) => db.prepare("SELECT details FROM audit_log WHERE action = 'legacy_schema_repair' ORDER BY id").all().map((row) => JSON.parse(row.details));
const insertJudgment = (db) => db.prepare("INSERT INTO memory_feedback(session_id, injection_source, injected_ids, recorded_at) VALUES ('s', 'summarize_pending', '[]', 1)").run();

test('a store whose tables match writes nothing at start', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: run the apply unconditionally -> an audit row (and a no_change report) appears, red
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root }), null);
  assert.deepEqual(audits(f.db), []);
  assert.deepEqual(backups(f.root), []);
  assert.equal(existsSync(path.join(f.root, REPAIR_MARKER)), false);
});

test('constraint-only drift is rebuilt under the daemon lock, with one backup and one audit row', (t) => {
  const f = store(t);
  t.after(() => f.db.close());
  assert.throws(() => insertJudgment(f.db), /CHECK constraint failed/);
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: drop `owner` from the apply -> refused daemon_lock_present, red
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(describeMigrationSchemas(f.db).memory_feedback_schema.status, 'match');
  insertJudgment(f.db);
  assert.equal(backups(f.root).length, 1);
  assert.deepEqual(audits(f.db).map((row) => row.status), ['applied']);
  assert.equal(existsSync(path.join(f.root, REPAIR_MARKER)), false);
});

test('a lock row that is not this daemon\'s still refuses', (t) => {
  const f = store(t);
  t.after(() => f.db.close());
  acquireDaemonLock(f.db);
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner: { pid: 1, hostname: 'x', acquired_at: 1, epoch: 'other' }, dataRoot: f.root });
  assert.equal(result.reason, 'daemon_lock_present');
  assert.equal(describeMigrationSchemas(f.db).memory_feedback_schema.status, 'mismatch');
});

test('a failure after preflight keeps the marker, so the next start makes no second backup', (t) => {
  const f = store(t);
  t.after(() => f.db.close());
  const owner = acquireDaemonLock(f.db).credential;
  let calls = 0;
  const failing = () => { calls += 1; return { exitCode: 1, report: { status: 'failed', phase: 'backup', error: 'injected' } }; };
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root, apply: failing }).status, 'failed');
  // mutation: drop the marker check -> the apply is called again (one more backup per start), red
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root, apply: failing }).status, 'skipped');
  assert.equal(calls, 1);
  rmSync(path.join(f.root, REPAIR_MARKER));
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root }).status, 'applied');
});

test('a throw inside the step is recorded and never escapes', (t) => {
  const f = store(t);
  t.after(() => f.db.close());
  const owner = acquireDaemonLock(f.db).credential;
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root, apply: () => { throw new Error('boom'); } });
  assert.equal(result.status, 'error');
  assert.deepEqual(audits(f.db).map((row) => row.status), ['error']);
});

// T5 (rev2 R2.10): a crashed predecessor left its lock row; the real daemon takes the lock over and repairs.
test('the daemon repairs at start after a crashed predecessor', async (t) => {
  const f = store(t);
  f.db.prepare("INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive) VALUES (1, 999999, 'gone', 1, 1, 1)").run();
  f.db.close();
  writeFileSync(path.join(f.root, 'config.json'), '{}');
  const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: f.root };
  delete env.CCMEM_CONFIG_PATH;
  const child = spawn(process.execPath, ['--no-warnings', '--experimental-sqlite', MAIN], { env, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    let rows = [];
    for (let i = 0; i < 1500 && rows.length === 0; i += 1) {
      await sleep(10);
      try {
        const db = new DatabaseSync(f.dbPath, { readOnly: true });
        try { rows = audits(db); } finally { db.close(); }
      } catch { /* the store may be busy while the repair holds it */ }
    }
    // mutation: skip the call in main.mjs -> no audit row ever appears, red
    assert.deepEqual(rows.map((row) => row.status), ['applied']);
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  assert.equal(describeMigrationSchemas(db).memory_feedback_schema.status, 'match');
});

// Spec rev3 (§8): the tester's tasks table -- the shipped columns, but `attempts` nullable and `duration_ms` nullable with no
// default -- converges; NULLs in a column the shipped schema makes NOT NULL take the shipped default.
function driftTasks(db, edit = (sql) => sql.replace('attempts INTEGER NOT NULL DEFAULT 0', 'attempts INTEGER DEFAULT 0')
  .replace('duration_ms INTEGER NOT NULL DEFAULT 0', 'duration_ms INTEGER')) {
  const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'tasks'").get().sql;
  const indexes = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'tasks' AND sql IS NOT NULL").all();
  const drifted = edit(table);
  assert.notEqual(drifted, table, 'the fixture edit must change the definition');
  db.exec(`DROP TABLE tasks; ${drifted}`);
  for (const { sql } of indexes) db.exec(sql);
}
const addTask = (db, attempts, durationMs) => db.prepare(
  "INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, attempts, duration_ms) VALUES ('t', 'p', 1, 1, 'success', ?, ?)"
).run(attempts, durationMs);
const tasksRows = (db) => db.prepare('SELECT id, type, payload, status, attempts, duration_ms, started_at FROM tasks ORDER BY id').all();

// T6
test('the tester\'s nullable tasks columns converge and their NULLs take the shipped default', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  driftTasks(f.db);
  addTask(f.db, null, null);
  addTask(f.db, 3, 1200);
  addTask(f.db, null, 50);
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: keep comparing notnull/dflt_value in the layout gate -> refused shape_tasks/layout_tasks, red
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(describeMigrationSchemas(f.db).tasks_schema.status, 'match');
  assert.deepEqual(tasksRows(f.db).map(({ attempts, duration_ms: ms }) => [attempts, ms]), [[0, 0], [3, 1200], [0, 50]]);
  assert.deepEqual(f.db.prepare('SELECT DISTINCT typeof(attempts) AS a, typeof(duration_ms) AS d FROM tasks').all().map((row) => ({ ...row })), [{ a: 'integer', d: 'integer' }]);
  assert.deepEqual(result.fills, [
    { table: 'tasks', column: 'attempts', rows: '2', value: 0, type: 'integer' },
    { table: 'tasks', column: 'duration_ms', rows: '1', value: 0, type: 'integer' }
  ]);
  assert.deepEqual(audits(f.db).at(-1).fills, result.fills);
  const notnull = Object.fromEntries(f.db.prepare("SELECT name, \"notnull\" AS n FROM pragma_table_info('tasks')").all().map(({ name, n }) => [name, n]));
  assert.equal(notnull.attempts, 1);
  assert.equal(notnull.duration_ms, 1);
});

// T7
test('the same drift without NULL rows converges with no fills', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  driftTasks(f.db);
  addTask(f.db, 1, 2);
  const preview = previewLegacySchemaRepair({ dbPath: f.dbPath, tables: ['tasks'] });
  // mutation: always fill a tightened column -> fills reports a column with 0 rows, red
  assert.deepEqual(preview.tables[0].fills, []);
  assert.ok(preview.tables[0].changes.some((line) => /Make attempts NOT NULL/.test(line)), JSON.stringify(preview.tables[0].changes));
  const owner = acquireDaemonLock(f.db).credential;
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(result.fills, []);
  assert.deepEqual(tasksRows(f.db).map(({ attempts, duration_ms: ms }) => [attempts, ms]), [[1, 2]]);
});

// T8 (rev3 R3.11): a rebuild that changes a column the plan did not fill is caught by the post-rebuild check.
test('verification rejects a rebuild that fills a column outside the plan', (t) => {
  const f = store(t, { legacy: false });
  driftTasks(f.db);
  addTask(f.db, null, null);
  const before = tasksRows(f.db);
  f.db.close();
  const preview = previewLegacySchemaRepair({ dbPath: f.dbPath, tables: ['tasks'] });
  const result = applyLegacySchemaRepair({ dbPath: f.dbPath, tables: ['tasks'], confirm: preview.planId, rehearse: false }, {
    openExistingWriter: (uri) => {
      const db = new DatabaseSync(uri);
      return {
        exec: (sql) => db.exec(sql),
        prepare: (sql) => db.prepare(/^INSERT INTO main\.tasks /.test(sql) ? sql.replace(/(SELECT .*)"started_at"/, '$1coalesce("started_at", 7)') : sql),
        close: () => db.close()
      };
    }
  });
  // mutation: drop the post-rebuild row check (verifyRebuild without checkSelectedRows) -> applied, red
  assert.equal(result.report.status, 'failed', JSON.stringify(result.report));
  assert.equal(result.report.phase, 'verification');
  assert.equal(result.report.transaction, 'rolled_back');
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(tasksRows(db), before);
});

// T9 is in admin-repair-legacy-schema.test.mjs (retyped / reordered columns still refuse).

// T10 (I7): the diagnosis names the daemon exactly when the layout gate admits the table.
test('the diagnosis says the daemon can rebuild a convergible tasks table, and not a retyped one', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  driftTasks(f.db);
  // mutation: the diagnosis keeps its own column comparison (notnull/default differ) -> "ask a maintainer", red
  assert.match(describeMigrationSchemas(f.db).tasks_schema.message, /daemon can rebuild tasks/);
  const g = store(t, { legacy: false });
  t.after(() => g.db.close());
  driftTasks(g.db, (sql) => sql.replace('attempts INTEGER NOT NULL DEFAULT 0', 'attempts TEXT NOT NULL DEFAULT 0'));
  assert.match(describeMigrationSchemas(g.db).tasks_schema.message, /ask a ccmem maintainer/);
});

// T11 (rev3 R3.2): a shipped NOT NULL column without a default cannot be filled; preflight refuses before any backup.
test('a NULL in a shipped NOT NULL column without a default refuses in preflight', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  driftTasks(f.db, (sql) => sql.replace('type TEXT NOT NULL', 'type TEXT'));
  f.db.prepare("INSERT INTO tasks (type, scheduled_for, enqueued_at) VALUES (NULL, 1, 1)").run();
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: skip the NULL count -> the INSERT fails after the backup (a backup file appears), red
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'refused', JSON.stringify(result));
  assert.equal(result.reason, 'null_tasks_type');
  assert.deepEqual(backups(f.root), []);
  f.db.prepare('DELETE FROM tasks WHERE type IS NULL').run();
  rmSync(path.join(f.root, REPAIR_MARKER), { force: true });
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root }).status, 'applied');
});

// Spec rev4 (§9): a rebuild converges each table's indexes to the shipped ones; the two tables repair independently.
const DESIGN_DOC_INDEXES = {
  memory_feedback: [
    'CREATE INDEX idx_feedback_session ON memory_feedback(session_id, recorded_at)',
    "CREATE INDEX idx_feedback_outcome ON memory_feedback(outcome) WHERE outcome != 'unknown'",
    'CREATE INDEX idx_feedback_unlocked ON memory_feedback(outcome_locked, recorded_at) WHERE outcome_locked = 0'
  ],
  tasks: ['CREATE INDEX idx_tasks_dispatch ON tasks(status, scheduled_for)']
};
const indexNames = (db, table) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? ORDER BY name").all(table).map(({ name }) => name);
const shippedIndexNames = (table) => {
  const reference = new DatabaseSync(':memory:');
  try { ensureSchema(reference); return indexNames(reference, table); } finally { reference.close(); }
};

function testerStore(t) {
  const f = store(t);
  driftTasks(f.db);
  // Migration 026 ships idx_feedback_session and idx_tasks_dispatch with the same definitions, so a current store has them.
  for (const sql of [...DESIGN_DOC_INDEXES.memory_feedback, ...DESIGN_DOC_INDEXES.tasks]) f.db.exec(sql.replace('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS '));
  addTask(f.db, null, null);
  f.db.prepare("INSERT INTO memory_feedback(session_id, injection_source, injected_ids, recorded_at) VALUES ('s', 'session_start', '[]', 1)").run();
  return f;
}

// T12
test('the tester\'s store with design-document indexes converges both tables to the shipped indexes', (t) => {
  const f = testerStore(t);
  t.after(() => f.db.close());
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: restore the deep-equal index gate -> refused indexes_memory_feedback, red
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(result.tables, ['memory_feedback', 'tasks']);
  for (const table of ['memory_feedback', 'tasks']) assert.deepEqual(indexNames(f.db, table), shippedIndexNames(table), table);
  const verdicts = describeMigrationSchemas(f.db);
  assert.equal(verdicts.memory_feedback_schema.status, 'match');
  assert.equal(verdicts.tasks_schema.status, 'match');
  insertJudgment(f.db);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM memory_feedback').get().n, 2);
  assert.deepEqual(result.fills.map(({ table, column }) => `${table}.${column}`), ['tasks.attempts', 'tasks.duration_ms']);
  assert.equal(existsSync(path.join(f.root, REPAIR_MARKER)), false);
});

// T13
test('a missing or changed shipped unique index refuses before any backup', async (t) => {
  for (const [name, sql] of [
    ['missing', 'DROP INDEX uniq_tasks_summarize_session_queued'],
    ['changed predicate', "DROP INDEX uniq_tasks_summarize_session_queued; CREATE UNIQUE INDEX uniq_tasks_summarize_session_queued ON tasks(json_extract(payload, '$.session_id')) WHERE type = 'summarize_pending' AND status IN ('queued', 'running')"],
    ['name on another table', 'DROP INDEX uniq_tasks_summarize_session_queued; CREATE UNIQUE INDEX uniq_tasks_summarize_session_queued ON memories(id)']
  ]) {
    await t.test(name, (t) => {
      const f = store(t, { legacy: false });
      t.after(() => f.db.close());
      driftTasks(f.db);
      f.db.exec(sql);
      const owner = acquireDaemonLock(f.db).credential;
      // mutation: drop the unique check -> the apply fails after a backup (a backup file appears), red
      const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
      assert.equal(result.status, 'refused', JSON.stringify(result));
      assert.equal(result.reason, 'unique_index_tasks');
      assert.deepEqual(backups(f.root), []);
    });
  }
});

// T14
test('extra indexes on a rebuilt table, unique or not, are dropped and the plan says so', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  driftTasks(f.db);
  f.db.exec('CREATE INDEX tasks_extra ON tasks(status); CREATE UNIQUE INDEX tasks_extra_unique ON TASKS(id, type)');
  const preview = previewLegacySchemaRepair({ dbPath: f.dbPath, tables: ['tasks'] });
  for (const name of ['tasks_extra', 'tasks_extra_unique']) {
    assert.ok(preview.tables[0].changes.includes(`Drop index ${name} (not in the shipped schema).`), JSON.stringify(preview.tables[0].changes));
  }
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: rebuildTables keeps the live extra indexes -> verification (R4.6) rolls back / the names survive, red
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root }).status, 'applied');
  assert.deepEqual(indexNames(f.db, 'tasks'), shippedIndexNames('tasks'));
});

// T15
test('the diagnosis names index differences by name only, and names the daemon only when no unique index blocks', (t) => {
  const f = testerStore(t);
  t.after(() => f.db.close());
  const verdicts = describeMigrationSchemas(f.db, undefined, { differences: true });
  assert.deepEqual(verdicts.memory_feedback_schema.indexes,
    { missing: [], extra: ['idx_feedback_outcome', 'idx_feedback_unlocked'], changed: [] });
  assert.deepEqual(verdicts.tasks_schema.indexes, { missing: [], extra: [], changed: [] });
  assert.doesNotMatch(JSON.stringify(verdicts), /CREATE|session_id, recorded_at/);
  for (const verdict of [verdicts.memory_feedback_schema, verdicts.tasks_schema]) assert.match(verdict.message, /daemon can rebuild/);
  const g = store(t, { legacy: false });
  t.after(() => g.db.close());
  driftTasks(g.db);
  g.db.exec('DROP INDEX uniq_tasks_summarize_session_queued');
  const blocked = describeMigrationSchemas(g.db, undefined, { differences: true }).tasks_schema;
  // mutation: the diagnosis keeps its own condition (convergibleLayout only) -> "daemon can rebuild", red
  assert.doesNotMatch(blocked.message, /daemon can rebuild/);
  assert.match(blocked.message, /unique index uniq_tasks_summarize_session_queued/);
  assert.deepEqual(blocked.indexes, { missing: ['uniq_tasks_summarize_session_queued'], extra: [], changed: [] });
});

// T16
test('one table\'s refusal does not stop the other table\'s repair, and is audited once', (t) => {
  const f = store(t);
  t.after(() => f.db.close());
  f.db.exec(`DROP TABLE memory_feedback; ${LEGACY_FEEDBACK.replace('  agent TEXT', '  extra TEXT,\n  agent TEXT')}`);
  driftTasks(f.db);
  const feedbackBefore = f.db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'memory_feedback'").get().sql;
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: preview both tables together -> refused shape_memory_feedback, nothing applied, red
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(result.tables, ['tasks']);
  assert.deepEqual(result.refused, [{ table: 'memory_feedback', reason: 'shape_memory_feedback' }]);
  assert.equal(describeMigrationSchemas(f.db).tasks_schema.status, 'match');
  assert.equal(f.db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'memory_feedback'").get().sql, feedbackBefore);
  // R4.12: the refusal already audited in the applied row is not audited again.
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root }).status, 'skipped');
  assert.deepEqual(audits(f.db).map((row) => row.status), ['applied']);
  assert.equal(backups(f.root).length, 1);
});

// T17 (R4.6): a rebuild that keeps an index the shipped schema does not have fails verification and rolls back.
test('verification rejects a rebuild whose indexes are not the shipped ones', (t) => {
  const f = store(t, { legacy: false });
  driftTasks(f.db);
  f.db.close();
  const preview = previewLegacySchemaRepair({ dbPath: f.dbPath, tables: ['tasks'] });
  const result = applyLegacySchemaRepair({ dbPath: f.dbPath, tables: ['tasks'], confirm: preview.planId, rehearse: false }, {
    openExistingWriter: (uri) => {
      const db = new DatabaseSync(uri);
      return {
        exec: (sql) => { db.exec(sql); if (/^CREATE UNIQUE INDEX uniq_tasks_summarize_session_queued/i.test(sql.trim())) db.exec('CREATE INDEX tasks_kept ON tasks(type)'); },
        prepare: (sql) => db.prepare(sql),
        close: () => db.close()
      };
    }
  });
  // mutation: verifyRebuild without the index check -> applied with tasks_kept, red
  assert.equal(result.report.status, 'failed', JSON.stringify(result.report));
  assert.equal(result.report.phase, 'verification');
  assert.equal(result.report.transaction, 'rolled_back');
});

// T18: an ANALYZEd store whose extra indexes have planner statistics converges through a daemon apply.
test('an analyzed store with statistics for the extra indexes converges', (t) => {
  const f = testerStore(t);
  t.after(() => f.db.close());
  f.db.exec('ANALYZE');
  assert.ok(f.db.prepare("SELECT 1 FROM sqlite_stat1 WHERE idx = 'idx_feedback_outcome'").get());
  const owner = acquireDaemonLock(f.db).credential;
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  // The extra (unshipped) indexes' statistics go with them; the shipped ones (026) are kept by the rebuild.
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM sqlite_stat1 WHERE idx IN ('idx_feedback_outcome', 'idx_feedback_unlocked')").get().n, 0);
});

// T19 (R4.9): a shipped index name held, in another case, by another table's index refuses before any backup.
// Migration 026 ships the non-unique idx_tasks_dispatch, so the shipped reference is used as it is.
test('a shipped index name held by another table refuses index_name, case-insensitively', (t) => {
  const f = store(t, { legacy: false });
  driftTasks(f.db);
  f.db.exec('DROP INDEX idx_tasks_dispatch; CREATE INDEX IDX_TASKS_DISPATCH ON memories(id)');
  f.db.close();
  // mutation: compare names case-sensitively -> plans a rebuild whose CREATE INDEX fails after the backup, red
  assert.throws(() => previewLegacySchemaRepair({ dbPath: f.dbPath, tables: ['tasks'] }),
    (error) => error.report?.reason === 'index_name_tasks');
  // A free name plans the shipped index's creation.
  const g = store(t, { legacy: false });
  driftTasks(g.db);
  g.db.exec('DROP INDEX idx_tasks_dispatch');
  g.db.close();
  const plan = previewLegacySchemaRepair({ dbPath: g.dbPath, tables: ['tasks'] });
  assert.ok(plan.tables[0].changes.includes('Create index idx_tasks_dispatch.'), JSON.stringify(plan.tables[0].changes));
});

// R4.3: the text diagnosis prints index differences by name, without SQL.
test('admin diagnose --migrations prints index differences by name', (t) => {
  const f = testerStore(t);
  f.db.close();
  const out = spawnSync(process.execPath, [path.join(ROOT, 'scripts/cli.mjs'), 'admin', 'diagnose', '--migrations'],
    { env: { ...process.env, CCMEM_DATA_ROOT: f.root, CCMEM_TEST_MODE: '1' }, encoding: 'utf8' });
  assert.match(out.stdout, /ccmem: memory_feedback indexes differ from the shipped ones \(extra: idx_feedback_outcome, idx_feedback_unlocked\)/, out.stdout + out.stderr);
  // 026 ships idx_tasks_dispatch with the design document's definition, so tasks has no index difference left.
  assert.doesNotMatch(out.stdout, /ccmem: tasks indexes differ/);
  assert.doesNotMatch(out.stdout, /CREATE INDEX/);
});

// Rev5: the tester's store came from the design documents, not from the shipped migrations. These are its two other tables
// (docs/ccmem-v0.2-spec.md recent_injections, docs/ccmem-v0.1-spec.md memories), written as their CHECKs on today's columns.
const withChecks = (db, table, checks) => {
  const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
  const dependents = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND type <> 'table' AND sql IS NOT NULL").all(table);
  db.exec(`DROP TABLE ${table}; ${sql.replace(/\)\s*$/, `, ${checks})`)}`);
  for (const dependent of dependents) db.exec(dependent.sql);
};
const OLD_SOURCES = "CHECK (inject_source IN ('user_prompt_submit', 'session_start'))";
const OLD_PARENTS = "CHECK ((type = 'consolidated' AND parent_ids IS NOT NULL) OR (type <> 'consolidated' AND parent_ids IS NULL))";
const addMemory = (db, content, parents = null) => db.prepare(
  "INSERT INTO memories(scope, type, content, source, parent_ids, last_touched_at, created_at, updated_at) VALUES ('global', 'rule', ?, 'user_explicit', ?, 1, 1, 1)"
).run(content, parents);
const search = (db, words) => db.prepare('SELECT rowid AS id FROM memories_fts WHERE memories_fts MATCH ?').all(words).map((row) => row.id);

test('recent_injections and memories from the design documents converge, with rows, triggers and full-text index intact', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  withChecks(f.db, 'recent_injections', OLD_SOURCES);
  withChecks(f.db, 'memories', OLD_PARENTS);
  addMemory(f.db, 'walrus service');
  addMemory(f.db, 'to be deleted');
  addMemory(f.db, 'heron queue');
  f.db.exec("DELETE FROM memories WHERE id = 2; INSERT INTO recent_injections(session_id, prompt_idx, inject_source, mem_ids, created_at) VALUES ('s', 1, 'user_prompt_submit', '[1]', 1)");
  const window = () => f.db.prepare("INSERT INTO recent_injections(session_id, prompt_idx, inject_source, mem_ids, created_at) VALUES ('s', 0, 'window_start', '[]', 1)").run();
  assert.throws(window, /CHECK constraint failed/);
  assert.throws(() => addMemory(f.db, 'derived rule', '[1]'), /CHECK constraint failed/);
  const read = () => ['memories', 'recent_injections'].map((table) => f.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  const triggers = () => f.db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
  const before = [read(), triggers()];
  const owner = acquireDaemonLock(f.db).credential;
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(result.tables, ['memories', 'recent_injections']);
  // mutation: do not put the triggers back -> verification rolls the rebuild back, red above
  assert.deepEqual([read(), triggers()], before);
  window();
  // mutation: create the triggers before the copy -> each word is indexed twice, red
  assert.deepEqual(search(f.db, 'walrus'), [1]);
  addMemory(f.db, 'walrus derived rule', '[1]');
  assert.deepEqual(search(f.db, 'walrus').sort(), [1, 4], 'new rows are indexed and the deleted row\'s id is not reused');
  assert.equal(backups(f.root).length, 1);
});

test('a table whose key is not a rowid converges and keeps its rowids', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  withChecks(f.db, 'injection_cache', "CHECK (scope <> 'project:new')");
  const columns = f.db.prepare('PRAGMA table_info(injection_cache)').all();
  const add = (scope) => f.db.prepare(`INSERT INTO injection_cache(${columns.map(({ name }) => name).join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
    .run(...columns.map(({ name, type }) => name === 'scope' ? scope : type === 'INTEGER' ? 1 : '[]'));
  for (const scope of ['global', 'project:gone', 'project:a']) add(scope);
  f.db.exec("DELETE FROM injection_cache WHERE scope = 'project:gone'");
  assert.throws(() => add('project:new'), /CHECK constraint failed/);
  const read = () => f.db.prepare('SELECT rowid AS r, * FROM injection_cache ORDER BY rowid').all();
  const before = read();
  assert.deepEqual(before.map(({ r }) => r), [1, 3]);
  const owner = acquireDaemonLock(f.db).credential;
  // mutation: copy without the rowid -> the rows are renumbered and the verification refuses, red
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root }).status, 'applied');
  assert.deepEqual(read(), before);
  add('project:new');
});

test('every table the shipped migrations create is checked, except metadata and the full-text index', (t) => {
  const f = store(t, { legacy: false });
  t.after(() => f.db.close());
  const tables = f.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts%'").all().map(({ name }) => name);
  const metadata = ['schema_meta', 'daemon_lock', 'config_kv', 'schema_migrations'];
  // mutation: a list written by hand -> the next migration's table is missing from it, red
  assert.deepEqual(Object.keys(describeMigrationSchemas(f.db)).sort(), tables.filter((name) => !metadata.includes(name)).map((name) => `${name}_schema`).sort());
});

test('one table with a row the shipped CHECK refuses, or one that is missing, does not hold up the others', (t) => {
  const f = store(t);
  t.after(() => f.db.close());
  // Without its shipped similarity CHECK, holding a similarity no shipped store admits.
  const { sql } = f.db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'cross_scope_alerts'").get();
  const loose = sql.replace("CHECK (similarity >= 0.0 AND similarity <= 1.0),", '');
  assert.notEqual(loose, sql);
  f.db.exec(`DROP TABLE cross_scope_alerts; ${loose}`);
  f.db.exec("INSERT INTO cross_scope_alerts(global_mem_id, project_mem_id, project_key, similarity, detected_at) VALUES (1, 2, 'p', 1.0000001, 1)");
  f.db.exec('DROP TABLE context_write_log');
  const owner = acquireDaemonLock(f.db).credential;
  const result = autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root });
  // mutation: copy without asking the shipped CHECK -> the one transaction fails after its backup and repairs nothing, red
  // mutation: refuse a plan when any shipped table is missing -> refused, red
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(result.tables, ['memory_feedback']);
  assert.deepEqual(result.refused, [{ table: 'context_write_log', reason: 'shape_context_write_log' }, { table: 'cross_scope_alerts', reason: 'rows_cross_scope_alerts' }]);
  // The diagnosis asks the same gate, so it does not promise a rebuild.
  assert.match(describeMigrationSchemas(f.db).cross_scope_alerts_schema.message, /rows the shipped CHECK .* does not admit/);
  assert.equal(autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root }).status, 'skipped');
  assert.equal(backups(f.root).length, 1);
});

test('a failed repair is not tried again because a hook wrote a row since; a lost race is', (t) => {
  const f = store(t);
  t.after(() => f.db.close());
  const owner = acquireDaemonLock(f.db).credential;
  const write = () => f.db.exec("INSERT INTO memory_feedback(session_id, injection_source, injected_ids, recorded_at) VALUES ('s', 'session_start', '[]', 1)");
  const failing = () => ({ report: { status: 'failed', phase: 'live', reason: 'repair_failed' } });
  const run = (apply) => autoRepairLegacySchema(f.db, { dbPath: f.dbPath, owner, dataRoot: f.root, apply });
  assert.equal(run(failing).status, 'failed');
  write();
  // mutation: key the marker by plan id -> a second attempt, with a second backup, red
  assert.equal(run(failing).status, 'skipped');
  rmSync(path.join(f.root, REPAIR_MARKER));
  let calls = 0;
  const racing = (options) => { if (calls++ === 0) write(); return applyLegacySchemaRepair(options); };
  // mutation: do not preview again -> refused stale_plan, red
  assert.equal(run(racing).status, 'applied');
  assert.equal(calls, 2);
});
