import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Spec docs/superpowers/specs/2026-12-20-daemon-applies-migrations-design.md rev3, criteria C1 C3 C5 C8 (C2 is in
// tests/unit/code-restart-decision.test.mjs, C4 in tests/unit/migration-marker.test.mjs).
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
const MAIN = path.join(scripts, 'daemon', 'main.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-daemon-migrates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1',
    CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'),
    CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl')
  };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false }, hook_service: { enabled: false } }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'cli.mjs'), ...args], { encoding: 'utf8', env, timeout: 20_000 });
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const dbPath = path.join(root, 'global.db');
  // One version back: 026 undone, a sentinel row that must survive.
  const db = new DatabaseSync(dbPath);
  db.exec(`
    DROP INDEX idx_tasks_dispatch;
    DROP INDEX idx_feedback_session;
    DELETE FROM schema_migrations WHERE to_version = 26;
    UPDATE schema_meta SET version = 25;
    CREATE TABLE migration_sentinel (value TEXT);
    INSERT INTO migration_sentinel VALUES ('preserve me');
  `);
  db.close();
  const read = (fn, file = 'global.db') => {
    const ro = new DatabaseSync(path.join(root, file), { readOnly: true });
    try { return fn(ro); } finally { ro.close(); }
  };
  const version = (file) => read((ro) => ro.prepare('SELECT version FROM schema_meta').get().version, file);
  const backups = () => readdirSync(root).filter((file) => /^global\.db\.bak\.\d+$/.test(file)).sort();
  const markerPath = path.join(root, 'daemon-migration.json');
  const marker = () => (existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, 'utf8')) : null);
  const runOnce = () => spawnSync(process.execPath, ['--no-warnings', MAIN], { encoding: 'utf8', env, timeout: 30_000 });
  async function runUntilLocked() {
    const child = spawn(process.execPath, ['--no-warnings', MAIN], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      for (let i = 0; i < 1500; i += 1) {
        const holder = read((ro) => {
          try { return ro.prepare('SELECT holder_pid FROM daemon_lock WHERE id = 1').get()?.holder_pid ?? null; } catch { return null; }
        });
        if (holder === child.pid) break;
        if (child.exitCode !== null) break;
        await sleep(20);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    }
    return { stderr, code: child.exitCode };
  }
  return { root, dbPath, env, cli, read, version, backups, marker, markerPath, runOnce, runUntilLocked };
}

test('C1: a daemon starting on code one migration ahead applies it, backs up first and records it', async (t) => {
  const f = fixture(t);
  assert.equal(f.version(), 25);
  // mutation: keep the MigrationRequiredError exit in main.mjs -> the daemon exits 1 at schema 25, red
  const { stderr } = await f.runUntilLocked();
  assert.equal(f.version(), 26, stderr);
  assert.equal(f.read((ro) => ro.prepare('SELECT value FROM migration_sentinel').get().value), 'preserve me');
  const backups = f.backups();
  assert.equal(backups.length, 1, stderr);
  assert.equal(f.version(backups[0]), 25, 'the backup is the pre-migration store');
  const audit = f.read((ro) => ro.prepare("SELECT details FROM audit_log WHERE action = 'schema_migrated'").all()).map((row) => JSON.parse(row.details));
  // mutation: write the audit row outside the migration transaction or drop it -> missing, red
  assert.deepEqual(audit, [{ from: 25, to: 26, backup: path.join(f.root, backups[0]), by: 'daemon' }]);
  assert.match(stderr, /ccmem: schema migrated 25 → 26 \(backup /);
  assert.equal(f.marker(), null, 'a successful migration leaves no marker');
});

test('C3: a migration that fails inside its transaction is recorded and not retried for the same code', (t) => {
  const f = fixture(t);
  // A table holding the index's name: CREATE INDEX fails after the backup, inside the transaction.
  const db = new DatabaseSync(f.dbPath);
  db.exec('CREATE TABLE idx_tasks_dispatch (x)');
  db.close();
  const first = f.runOnce();
  assert.equal(first.status, 1, first.stderr);
  assert.equal(f.version(), 25, 'rolled back');
  const marker = f.marker();
  assert.equal(marker?.state, 'failed', first.stderr);
  assert.deepEqual([marker.from, marker.to], [25, 26]);
  assert.match(marker.error, /already a table named idx_tasks_dispatch/);
  const afterFirst = f.backups();
  assert.equal(afterFirst.length, 1);
  // A changed store: a retry would publish a new backup (the dedupe only reuses a byte-identical one).
  const write = new DatabaseSync(f.dbPath);
  write.exec("INSERT INTO migration_sentinel VALUES ('changed')");
  write.close();
  const second = f.runOnce();
  assert.equal(second.status, 1);
  // mutation: ignore the failed marker at start -> a second store-sized backup, red
  assert.deepEqual(f.backups(), afterFirst, second.stderr);
  assert.match(second.stderr, /migration 25 → 26 failed earlier.*already a table named idx_tasks_dispatch/);
  // Other code (a fix pulled) retries.
  writeFileSync(f.markerPath, JSON.stringify({ ...f.marker(), code: { root: '/elsewhere', mtime_ms: 1, size: 1, files: 1 } }));
  const third = f.runOnce();
  assert.equal(third.status, 1);
  assert.equal(f.backups().length, 2, third.stderr);
  assert.equal(f.cli('admin', 'migrate').status, 1, 'admin migrate meets the same SQL failure');
  assert.equal(f.marker()?.state, 'failed', 'a failed admin migrate leaves the daemon marker alone');
});

test('C3: a refusal before the transaction (another daemon alive) writes no marker and no backup', (t) => {
  const f = fixture(t);
  const db = new DatabaseSync(f.dbPath);
  db.prepare(`INSERT OR REPLACE INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
              VALUES (1, ?, ?, ?, ?, 1)`).run(process.pid, hostname(), Date.now(), Date.now());
  db.close();
  const run = f.runOnce();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /stop the running daemon/);
  assert.equal(f.version(), 25);
  assert.deepEqual(f.backups(), []);
  // mutation: write `failed` for every error -> a live daemon would block retries until a person acts, red
  assert.equal(f.marker(), null);
});

test('C5: a stale lock row (old heartbeat) does not hold the migration back, even when its pid is alive', async (t) => {
  const f = fixture(t);
  const db = new DatabaseSync(f.dbPath);
  db.prepare(`INSERT OR REPLACE INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
              VALUES (1, ?, ?, ?, ?, 1)`).run(process.pid, hostname(), 1, 1);
  db.close();
  // mutation: drop the heartbeat clause from assertDaemonStopped -> "stop the running daemon", schema stays 25, red
  const { stderr } = await f.runUntilLocked();
  assert.equal(f.version(), 26, stderr);
});

test('C8: after 026 the dispatch and per-session feedback reads use their indexes', (t) => {
  const f = fixture(t);
  assert.equal(f.cli('admin', 'migrate').status, 0);
  const plans = f.read((ro) => [
    ro.prepare("EXPLAIN QUERY PLAN SELECT * FROM tasks WHERE status = 'queued' AND scheduled_for <= ? ORDER BY scheduled_for ASC").all(1),
    ro.prepare("EXPLAIN QUERY PLAN SELECT id, injected_ids FROM memory_feedback WHERE session_id = ? AND outcome = 'unknown' ORDER BY recorded_at DESC LIMIT 1").all('s')
  ].map((rows) => rows.map((row) => row.detail).join(' | ')));
  assert.match(plans[0], /USING INDEX idx_tasks_dispatch/);
  assert.match(plans[1], /USING INDEX idx_feedback_session/);
});
