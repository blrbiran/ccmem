import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #507 criterion 3: "which table is the database's size in" needed hand-written SQL (README's troubleshooting row).
// `ccmem admin db-stats` answers it -- rows and bytes per table, file and WAL size, the top audit actions -- and must
// never write: it is what a person runs on a store that is already in trouble. Own temp store.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-db-stats-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb, getDbPath } = await import('../../scripts/lib/db.mjs');
const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot };
const run = (...args) => spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', 'db-stats', ...args], { cwd: dataRoot, env, encoding: 'utf8' });
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const db = openDb();
const insertAudit = db.prepare("INSERT INTO audit_log (action, details, ts) VALUES (?, ?, ?)");
for (let i = 0; i < 300; i += 1) insertAudit.run(i < 200 ? 'noisy_action' : 'quiet_action', 'x'.repeat(400), Date.now());
// tasks, named after audit_log, holds about twice the bytes: "biggest first" must put it ahead of audit_log.
const insertTask = db.prepare("INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('noop', ?, ?, ?, 'done')");
for (let i = 0; i < 600; i += 1) insertTask.run('y'.repeat(400), Date.now(), Date.now());
db.close();

test('db-stats reports rows and bytes per table, biggest first, the WAL, and the top audit actions (#507)', () => {
  const result = run('--json');
  assert.equal(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout);
  assert.equal(stats.path, getDbPath());
  assert.equal(stats.dbstat, true);
  const audit = stats.tables.find((row) => row.name === 'audit_log');
  // mutation: count rows from sqlite_master instead of the table -> 0, red
  assert.equal(audit.rows, 300);
  // 300 rows of 400+ bytes cannot fit under 100 KB.
  assert.ok(audit.bytes > 100_000, String(audit.bytes));
  // mutation: drop the sort -> tables come back by name, audit_log ahead of the bigger tasks, red
  assert.deepEqual(stats.tables.slice(0, 2).map((row) => row.name), ['tasks', 'audit_log']);
  assert.equal(stats.file_bytes, statSync(getDbPath()).size);
  assert.equal(typeof stats.wal_bytes === 'number' || stats.wal_bytes === null, true);
  assert.deepEqual(stats.audit_top_actions, [{ action: 'noisy_action', rows: 200 }, { action: 'quiet_action', rows: 100 }]);
  assert.match(run().stdout, /^audit_log top actions: noisy_action 200, quiet_action 100$/m);
});

test('db-stats writes nothing: the database and its WAL read the same after it ran (#507)', () => {
  const files = [getDbPath(), `${getDbPath()}-wal`];
  const before = files.map((file) => { try { return digest(file); } catch { return null; } });
  // mutation: open through openDb() (journal-mode write, schema reconcile) instead of a read-only connection -> may differ;
  // the strong guard is the connection itself: SQLite refuses any write on it.
  assert.equal(run().status, 0);
  assert.deepEqual(files.map((file) => { try { return digest(file); } catch { return null; } }), before);
});

test('db-stats --help prints the usage and runs nothing; an unknown argument is a usage error (#507)', () => {
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: ccmem admin db-stats \[--json\]\n\nrows and size per table/);
  assert.doesNotMatch(help.stdout, /^database /m, 'the report did not run');
  const bad = run('--bogus');
  // mutation: accept an undeclared option in parseIntent -> the report runs, exit 0, red
  assert.equal(bad.status, 64);
  assert.match(bad.stderr, /Unknown option '--bogus'/);
});
