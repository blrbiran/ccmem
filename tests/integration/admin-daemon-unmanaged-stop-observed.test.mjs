import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = mkdtempSync(path.join(os.tmpdir(), 'ccmem-unmanaged-stop-'));
const fakeBin = path.join(root, 'bin');
mkdirSync(fakeBin, { mode: 0o700 });
writeFileSync(path.join(fakeBin, 'ps'), '#!/bin/sh\nprintf "%s\\n" "node scripts/daemon/main.mjs"\n', { mode: 0o700 });
writeFileSync(path.join(fakeBin, 'launchctl'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
process.env.PATH = `${fakeBin}:${process.env.PATH}`;
process.env.CCMEM_LAUNCHCTL_BIN = path.join(fakeBin, 'launchctl');
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = root;
process.env.CCMEM_LAUNCHAGENT_DIR = path.join(root, 'LaunchAgents');

const { getDbPath, openDb } = await import('../../scripts/lib/db.mjs');
const { acquireDaemonLock } = await import('../../scripts/daemon/lock.mjs');
const { cmdAdminDaemon } = await import('../../scripts/lib/admin/daemon.mjs');

function seedOwner(db, epoch, { stale = false } = {}) {
  db.exec("DELETE FROM daemon_lock; DELETE FROM config_kv WHERE key = 'daemon_owner_epoch';");
  const beat = Date.now() - (stale ? 65_000 : 100);
  db.prepare(`INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
              VALUES (1, ?, ?, ?, ?, 1)`).run(process.pid, os.hostname(), beat - 5_000, beat);
  if (epoch !== null) {
    db.prepare('INSERT INTO config_kv VALUES (?, ?, ?)').run('daemon_owner_epoch', epoch, beat);
  }
}

function snapshot(db) {
  return {
    lock: db.prepare('SELECT * FROM daemon_lock WHERE id = 1').get(),
    epoch: db.prepare("SELECT * FROM config_kv WHERE key = 'daemon_owner_epoch'").get()
  };
}

function processError(code) {
  return Object.assign(new Error(code), { code });
}

for (const verb of ['stop', 'restart']) {
  test(`${verb} refuses when a successor reuses the observed PID at SIGTERM`, async (t) => {
    const db = openDb();
    const successor = new DatabaseSync(getDbPath());
    t.after(() => { successor.close(); db.close(); });
    seedOwner(db, 'epoch-a', { stale: true });
    let acquired;
    const kill = t.mock.method(process, 'kill', (pid, signal) => {
      assert.equal(pid, process.pid);
      if (signal === 0) return true;
      assert.equal(signal, 'SIGTERM');
      acquireDaemonLock(successor);
      acquired = snapshot(successor);
      throw processError('ESRCH');
    });

    const result = await cmdAdminDaemon(db, { verb });
    assert.ok(acquired, 'SIGTERM must have reached the synthetic boundary');
    assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[process.pid, 0], [process.pid, 'SIGTERM']]);
    assert.deepEqual(snapshot(db), acquired, 'the complete successor row and epoch must survive');
    assert.equal(result.status, 'refused');
    assert.match(result.reason, /ownership changed/);
    if (verb === 'restart') assert.equal(result.phase, 'stop');
  });
}

for (const epoch of ['epoch-a', null]) {
  test(`confirmed absence removes the ${epoch ? 'current epoch and lock' : 'legacy lock'} without a signal`, async (t) => {
    const db = openDb();
    t.after(() => db.close());
    seedOwner(db, epoch);
    const kill = t.mock.method(process, 'kill', () => { throw processError('ESRCH'); });

    const result = await cmdAdminDaemon(db, { verb: 'stop' });
    assert.equal(result.status, 'stopped');
    assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[process.pid, 0]]);
    assert.deepEqual(snapshot(db), { lock: undefined, epoch: undefined });
  });
}

test('an unavailable PID probe refuses cleanup and sends no signal', async (t) => {
  const db = openDb();
  t.after(() => db.close());
  seedOwner(db, 'epoch-a');
  const before = snapshot(db);
  const kill = t.mock.method(process, 'kill', () => { throw processError('EPERM'); });

  const result = await cmdAdminDaemon(db, { verb: 'stop' });
  assert.equal(result.status, 'refused');
  assert.match(result.reason, /EPERM/);
  assert.deepEqual(kill.mock.calls.map(({ arguments: args }) => args), [[process.pid, 0]]);
  assert.deepEqual(snapshot(db), before);
});

test('an already-removed owner reports stopped and preserves an orphan epoch', async (t) => {
  const db = openDb();
  t.after(() => db.close());
  seedOwner(db, 'epoch-a');
  const before = snapshot(db);
  t.mock.method(process, 'kill', () => {
    db.exec('DELETE FROM daemon_lock');
    throw processError('ESRCH');
  });

  assert.equal((await cmdAdminDaemon(db, { verb: 'stop' })).status, 'stopped');
  assert.deepEqual(snapshot(db), { lock: undefined, epoch: before.epoch });
});

test('no observed lock returns not_running without probing', async (t) => {
  const db = openDb();
  t.after(() => db.close());
  db.exec("DELETE FROM daemon_lock; DELETE FROM config_kv WHERE key = 'daemon_owner_epoch';");
  const kill = t.mock.method(process, 'kill', () => { throw new Error('unexpected probe'); });

  assert.equal((await cmdAdminDaemon(db, { verb: 'stop' })).status, 'not_running');
  assert.equal(kill.mock.callCount(), 0);
});
