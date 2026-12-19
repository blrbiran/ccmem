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
