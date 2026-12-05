import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// `admin daemon stop`/`restart` send SIGTERM as soon as the lock row is there.
// A daemon that holds the lock before it handles SIGTERM dies by the default
// action and leaves its lock row, so stop waits out its whole budget and
// reports stop_timeout (seen on 2026-10-21 in the lifecycle test: the second
// daemon of a restart had taken the lock but not yet installed its handler).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MAIN = path.join(ROOT, 'scripts/daemon/main.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function lockRow(dbPath) {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare('SELECT holder_pid FROM daemon_lock WHERE id = 1').get() ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

test('a daemon SIGTERMed the moment its lock appears still releases the lock', async () => {
  const runs = 10;
  let leftover = 0;

  for (let i = 0; i < runs; i += 1) {
    const root = mkdtempSync(path.join(tmpdir(), 'ccmem-sigterm-'));
    writeFileSync(path.join(root, 'config.json'), '{}');
    const env = { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: root };
    delete env.CCMEM_CONFIG_PATH;
    const child = spawn(process.execPath, ['--no-warnings', '--experimental-sqlite', MAIN], { env, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    const dbPath = path.join(root, 'global.db');

    // Tester #461: on a loaded machine the lock wait below ran out, the assert threw, and the daemon
    // it had spawned lived on holding its temp store (16 minutes, until killed by hand). Whatever
    // this iteration ends with, its daemon does not outlive it.
    try {
      let row = null;
      for (let t = 0; t < 2000 && !row; t += 1) {
        row = lockRow(dbPath);
        if (!row) await sleep(2);
      }
      assert.equal(row?.holder_pid, child.pid, 'the daemon took the lock (the condition under test was reached)');

      child.kill('SIGTERM');
      await exited;
      if (lockRow(dbPath)) leftover += 1;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  }

  assert.equal(leftover, 0, `${leftover}/${runs} daemons died holding the lock`);
});

test('pre-acquisition SIGTERM exits without attempting to release a same-PID lock', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-early-sigterm-'));
  const config = path.join(root, 'config.json');
  writeFileSync(config, '{}', { mode: 0o600 });
  const script = `
    import { openDb } from ${JSON.stringify(path.join(ROOT, 'scripts/lib/db.mjs'))};
    import { acquireDaemonLock } from ${JSON.stringify(path.join(ROOT, 'scripts/daemon/lock.mjs'))};
    const db = openDb();
    const { epoch } = acquireDaemonLock(db);
    db.close();
    process.stdout.write(epoch + '\\n');
    const on = process.on;
    process.on = function (event, listener) {
      if (event === 'SIGTERM') listener();
      return on.call(this, event, listener);
    };
    await import(${JSON.stringify(MAIN)});
  `;
  const child = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], {
    env: { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: root, CCMEM_CONFIG_PATH: config },
    encoding: 'utf8',
    timeout: 10_000
  });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.doesNotMatch(child.stderr, /lock not released/);
  const db = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT holder_pid FROM daemon_lock WHERE id = 1').get()?.holder_pid, child.pid);
    assert.equal(db.prepare("SELECT value FROM config_kv WHERE key = 'daemon_owner_epoch'").get()?.value, child.stdout.trim());
  } finally {
    db.close();
  }
});

test('the daemon installs its SIGTERM handler before it takes the lock', () => {
  // The behavioural test above samples a window; this pins the order itself.
  const source = readFileSync(MAIN, 'utf8');
  const handler = source.indexOf("process.on('SIGTERM'");
  const acquire = source.indexOf('acquireDaemonLock(db)');
  assert.ok(handler >= 0 && acquire >= 0);
  assert.ok(handler < acquire, 'no moment may exist where the lock is held and SIGTERM still has its default action');
});
