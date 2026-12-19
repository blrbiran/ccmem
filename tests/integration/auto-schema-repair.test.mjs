import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
