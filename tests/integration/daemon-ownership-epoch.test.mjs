import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

process.env.CCMEM_TEST_MODE = '1';
const DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-ownership-'));
process.env.CCMEM_DATA_ROOT = DATA_ROOT;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
const { getDbPath, openDb } = await import('../../scripts/lib/db.mjs');
const {
  acquireDaemonLock,
  daemonLockCredential,
  readDaemonLock,
  refreshHeartbeat,
  releaseDaemonLock,
  releaseObservedDaemonLock,
  currentOwnerEpoch
} = await import('../../scripts/daemon/lock.mjs');
const { consumeOwnedWrite } = await import('../../scripts/daemon/owned-write.mjs');

// #656 slice 1: one acquisition owns exactly one epoch, and every write made on that
// ownership is refused once the epoch is no longer the stored one. Until that holds,
// nothing may be admitted into a durable inbox: two daemons that each believe they own
// the store would consume the same accepted request twice.
const LOCK_STALE_MS = 60_000;

function foreignLock(db, { pid = process.pid + 1, ageMs = LOCK_STALE_MS + 5_000 } = {}) {
  const beat = Date.now() - ageMs;
  db.prepare(`DELETE FROM daemon_lock`).run();
  db.prepare(
    `INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
     VALUES (1, ?, ?, ?, ?, 1)`
  ).run(pid, 'previous-owner-host', beat, beat);
}

// A concurrent pair, started together. spawnSync would run them one after the other,
// which is not a race at all — so the children are async and share one start instant.
const ACQUIRER = `
import { openDb } from ${JSON.stringify(path.resolve(HERE, '../../scripts/lib/db.mjs'))};
import { acquireDaemonLock } from ${JSON.stringify(path.resolve(HERE, '../../scripts/daemon/lock.mjs'))};
const db = openDb();
const waitUntil = Number(process.argv[1]);
while (Date.now() < waitUntil) {}
try {
  const r = acquireDaemonLock(db);
  process.stdout.write(JSON.stringify({ won: true, pid: process.pid, ...r }) + '\\n');
} catch (error) {
  process.stdout.write(JSON.stringify({ won: false, pid: process.pid, message: error.message }) + '\\n');
} finally {
  db.close();
}
`;

async function runAcquirers(count = 2) {
  const waitUntil = Date.now() + 1_500;
  const children = Array.from({ length: count }, () =>
    execFileAsync(process.execPath, ['--input-type=module', '-e', ACQUIRER, String(waitUntil)], {
      cwd: HERE,
      env: { ...process.env, CCMEM_DATA_ROOT: DATA_ROOT },
      encoding: 'utf8',
      timeout: 30_000
    })
  );
  const settled = await Promise.allSettled(children);
  return settled.map((outcome) => {
    assert.equal(outcome.status, 'fulfilled', `acquirer child failed: ${outcome.reason?.stderr ?? outcome.reason}`);
    const line = outcome.value.stdout.trim().split('\n').filter(Boolean).at(-1);
    assert.ok(line, `acquirer child printed nothing: ${outcome.value.stderr}`);
    return JSON.parse(line);
  });
}

test('two concurrent acquirers: exactly one wins the lock', async () => {
  const db = openDb();
  foreignLock(db);
  db.close();

  const results = await runAcquirers();
  const winners = results.filter((r) => r.won);

  assert.equal(winners.length, 1, `exactly one acquirer may own the store, got ${JSON.stringify(results)}`);
  assert.match(results.find((r) => !r.won).message, /daemon already running/);
  assert.ok(winners[0].epoch, 'the winner must be told which epoch it owns');
  assert.equal(winners[0].forced, true, 'a stale row is a takeover, not a fresh insert');

  const check = new DatabaseSync(getDbPath());
  try {
    const row = check.prepare('SELECT holder_pid FROM daemon_lock WHERE id = 1').get();
    assert.equal(row.holder_pid, winners[0].pid, 'the row must name the acquirer that reported winning');
  } finally {
    check.close();
  }
});

// The acquisition is a read followed by a write. Both must sit inside one write
// transaction, or two acquirers can each read the same stale row and each take over.
// This pins that shape on one connection, where it is deterministic, so the invariant
// keeps a criterion even if the two-process race stops overlapping on a loaded machine.
function recordingDb(db) {
  const log = [];
  let inTx = false;
  return {
    log,
    prepare(sql) {
      const stmt = db.prepare(sql);
      const mark = (verb) => log.push(`${inTx ? 'tx' : 'outside'} ${verb} ${sql.replace(/\s+/g, ' ').trim()}`);
      return {
        get: (...args) => {
          mark('get');
          return stmt.get(...args);
        },
        all: (...args) => stmt.all(...args),
        run: (...args) => {
          mark('run');
          return stmt.run(...args);
        }
      };
    },
    exec(sql) {
      const flat = sql.replace(/\s+/g, ' ').trim();
      log.push(`exec ${flat}`);
      if (/^BEGIN/i.test(flat)) inTx = true;
      const out = db.exec(sql);
      if (/^(COMMIT|ROLLBACK)/i.test(flat)) inTx = false;
      return out;
    },
    close: () => db.close()
  };
}

function assertFencedDecision(rec, writeVerb) {
  const begin = rec.log.indexOf('exec BEGIN IMMEDIATE');
  const read = rec.log.findIndex((entry) => /get SELECT .*daemon_lock/.test(entry));
  const write = rec.log.findIndex((entry) => entry.startsWith(`${writeVerb} `) && /daemon_lock/.test(entry));
  const commit = rec.log.indexOf('exec COMMIT');
  assert.ok(begin >= 0, `no write transaction was opened: ${JSON.stringify(rec.log)}`);
  assert.ok(read > begin, `the lock row must be read inside the transaction: ${JSON.stringify(rec.log)}`);
  assert.ok(write > read, `the ${writeVerb} must follow the in-transaction read: ${JSON.stringify(rec.log)}`);
  assert.ok(commit > write, `the ${writeVerb} must be committed by that transaction: ${JSON.stringify(rec.log)}`);
  assert.equal(rec.log.filter((entry) => entry === 'exec BEGIN IMMEDIATE').length, 1);
}

test('the lock decision is read and written inside one immediate transaction', () => {
  const db = openDb();
  foreignLock(db);
  const rec = recordingDb(db);

  const held = acquireDaemonLock(rec);
  assert.ok(held.epoch);
  assertFencedDecision(rec, 'tx run UPDATE');
  db.close();
});

// Ruling: Orca session `4d9a89f2` approved passing the issued credential. The
// renewal and release still have to carry the epoch in each SQL write.
test('renewal and release carry the epoch in the write itself', () => {
  const db = openDb();
  foreignLock(db);
  const held = acquireDaemonLock(db);

  const renew = recordingDb(db);
  refreshHeartbeat(renew, held.credential);
  const renewWrite = renew.log.filter((entry) => entry.includes('run UPDATE daemon_lock'));
  assert.equal(renewWrite.length, 1, 'renewal must be one conditional statement');
  assert.match(renewWrite[0], /daemon_owner_epoch/, 'the renewal must be conditioned on the stored epoch');

  const release = recordingDb(db);
  releaseDaemonLock(release, held.credential);
  const releaseWrite = release.log.filter((entry) => entry.includes('run DELETE FROM daemon_lock'));
  assert.equal(releaseWrite.length, 1, 'release must be one conditional statement');
  assert.match(releaseWrite[0], /daemon_owner_epoch/, 'the release must be conditioned on the stored epoch');
  db.close();
});

test('a stale row is a new epoch even when the pid is our own (pid reuse)', () => {
  const db = openDb();
  foreignLock(db);
  const first = acquireDaemonLock(db);
  assert.ok(first.epoch, 'an acquisition without an epoch cannot be fenced');
  assert.equal(currentOwnerEpoch(db), first.epoch);

  // Our own pid, but a heartbeat old enough to be taken over: a restarted daemon can
  // reuse a pid, so pid equality alone must never be read as "still mine".
  db.prepare('UPDATE daemon_lock SET heartbeat_at = ? WHERE id = 1').run(Date.now() - LOCK_STALE_MS - 5_000);
  const second = acquireDaemonLock(db);
  assert.equal(second.forced, true);
  assert.notEqual(second.epoch, first.epoch, 'a takeover must not reuse the displaced epoch');
  assert.equal(second.reentry, undefined);
  db.close();
});

// Ruling: Orca session `4d9a89f2` authorized revising this criterion. The retained intent —
// a legitimate re-entry must keep the acquisition it already owns rather than mint a second
// epoch — is unchanged; only the proof changed from pid equality to the issued credential.
test('re-entry on a still-held lock keeps the epoch it already owns', () => {
  const db = openDb();
  foreignLock(db);
  const first = acquireDaemonLock(db);
  db.prepare('UPDATE daemon_lock SET heartbeat_at = ? WHERE id = 1').run(Date.now());

  const again = acquireDaemonLock(db, first.credential);
  assert.equal(again.reentry, true);
  assert.equal(again.epoch, first.epoch, 're-entry must keep the epoch, not silently mint a second one');
  db.close();
});

// Ruling: Orca session `4d9a89f2` approved passing the displaced acquisition
// credential. The criterion still requires both writes to refuse after takeover.
test('after a takeover the old epoch can neither renew nor release the lock', () => {
  const db = openDb();
  foreignLock(db);
  const lost = acquireDaemonLock(db);

  // The takeover: a different pid finds our heartbeat stale. The calls below are made
  // by the *same* pid as `lost`, so a holder_pid-only guard would happily accept them.
  foreignLock(db, { pid: process.pid + 7 });
  const winner = acquireDaemonLock(db);
  assert.notEqual(winner.epoch, lost.epoch);
  const taken = db.prepare('SELECT * FROM daemon_lock WHERE id = 1').get();

  assert.throws(
    () => refreshHeartbeat(db, lost.credential),
    /epoch|credential/,
    'a displaced owner must be told it no longer owns the lock'
  );
  const afterRenew = db.prepare('SELECT * FROM daemon_lock WHERE id = 1').get();
  assert.equal(afterRenew.holder_pid, taken.holder_pid, 'the old epoch must not move the holder');
  assert.equal(afterRenew.heartbeat_at, taken.heartbeat_at, 'the old epoch must not refresh the new owner heartbeat');

  assert.throws(
    () => releaseDaemonLock(db, lost.credential),
    /epoch|credential/,
    'a displaced owner must not release a lock it no longer holds'
  );
  const afterRelease = db.prepare('SELECT * FROM daemon_lock WHERE id = 1').get();
  assert.ok(afterRelease, 'the new owner row must survive a release by the old epoch');
  assert.equal(afterRelease.holder_pid, taken.holder_pid);
  assert.equal(afterRelease.acquired_at, taken.acquired_at);
  assert.equal(currentOwnerEpoch(db), winner.epoch, 'the stored epoch must still be the new owner’s');
  db.close();
});

// Ruling: Orca session `4d9a89f2` approved passing the issued acquisition
// credential. The consumer criteria still pin stale-owner and wrong-root
// refusal, a committed SQL effect, and rollback on failure.
function businessTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS ownership_probe (id INTEGER PRIMARY KEY, note TEXT NOT NULL)');
}

function probeWrite(db, credential, note, root = DATA_ROOT) {
  return consumeOwnedWrite(db, { root, credential }, (conn) => {
    businessTable(conn);
    conn.prepare('INSERT INTO ownership_probe (note) VALUES (?)').run(note);
    return { note };
  });
}

test('a stale-epoch consumer business write is refused and leaves no row', () => {
  const db = openDb();
  businessTable(db);
  db.prepare('DELETE FROM ownership_probe').run();
  foreignLock(db);
  const lost = acquireDaemonLock(db);
  const rowsBefore = db.prepare('SELECT COUNT(*) AS n FROM ownership_probe').get().n;

  // Takeover by another pid while our connection still believes it owns the store.
  foreignLock(db, { pid: process.pid + 9 });
  acquireDaemonLock(db);

  assert.throws(() => probeWrite(db, lost.credential, 'stale-epoch-write'), /epoch|credential/);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM ownership_probe').get().n,
    rowsBefore,
    'a refused consumption must leave no business row behind'
  );
  db.close();
});

test('a consumer pointed at another data root writes nothing, even holding the live epoch', () => {
  const db = openDb();
  businessTable(db);
  db.prepare('DELETE FROM ownership_probe').run();
  foreignLock(db);
  const held = acquireDaemonLock(db);
  const rowsBefore = db.prepare('SELECT COUNT(*) AS n FROM ownership_probe').get().n;
  const otherRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-ownership-other-'));

  try {
    assert.throws(() => probeWrite(db, held.credential, 'wrong-root-write', otherRoot), /data root/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ownership_probe').get().n, rowsBefore);
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
  db.close();
});

test('the current epoch commits the business write, and a failed batch rolls back', () => {
  const db = openDb();
  businessTable(db);
  db.prepare('DELETE FROM ownership_probe').run();
  foreignLock(db);
  const held = acquireDaemonLock(db);

  const result = probeWrite(db, held.credential, 'current-epoch-write');
  assert.equal(result.epoch, held.epoch);
  assert.deepEqual(result.result, { note: 'current-epoch-write' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ownership_probe').get().n, 1);

  assert.throws(() =>
    consumeOwnedWrite(db, { root: DATA_ROOT, credential: held.credential }, (conn) => {
      conn.prepare('INSERT INTO ownership_probe (note) VALUES (?)').run('rolled-back-write');
      throw new Error('batch failed after its first row');
    })
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ownership_probe').get().n, 1);
  assert.equal(db.prepare(`SELECT 1 FROM ownership_probe WHERE note = 'rolled-back-write'`).get(), undefined);
  db.close();
});

test('the read-only lock view the hooks and CLI use needs no ownership', async () => {
  const { isDaemonAlive } = await import('../../scripts/daemon/lock.mjs');
  const db = openDb();
  foreignLock(db, { ageMs: 0 });
  assert.equal(isDaemonAlive(db), true);
  db.close();
});

// #656 Correction (Orca session `4d9a89f2`): an epoch alone is not an identity. The
// credential the acquisition issues is the immutable (pid, host, acquired_at, epoch)
// tuple read from one row, and every write that assumes ownership must prove it still
// matches that tuple — not just the epoch value, and never pid equality alone.

test('a same-pid fresh row cannot hand back a credential without presenting the acquisition', () => {
  const db = openDb();
  foreignLock(db);
  const held = acquireDaemonLock(db);

  assert.ok(held.credential, 'an acquisition must return the credential it owns');
  assert.equal(held.credential.pid, process.pid);
  assert.equal(held.credential.epoch, held.epoch);
  assert.equal(held.credential.hostname, os.hostname());

  // A foreign process that reuses our pid on a still-fresh row: the historical pid-equality
  // path handed it the stored epoch. Without the original credential it is a takeover, not a
  // re-entry, and the row may not be adopted.
  db.prepare('UPDATE daemon_lock SET heartbeat_at = ? WHERE id = 1').run(Date.now());
  assert.throws(
    () => acquireDaemonLock(db),
    /already running/,
    'pid equality on a live row must not be enough to recover an acquisition'
  );

  // Explicit re-entry is allowed only while the original credential is still current.
  const again = acquireDaemonLock(db, held.credential);
  assert.equal(again.reentry, true);
  assert.equal(again.epoch, held.epoch);
  assert.deepEqual(again.credential, held.credential);

  db.close();
});

test('a non-matching credential must not re-enter or adopt the row', () => {
  const db = openDb();
  foreignLock(db);
  const held = acquireDaemonLock(db);

  for (const forged of [
    { ...held.credential, epoch: 'forged-epoch' },
    { ...held.credential, acquired_at: held.credential.acquired_at - 1 },
    { ...held.credential, hostname: 'elsewhere' },
    { ...held.credential, pid: held.credential.pid + 1 }
  ]) {
    assert.throws(() => acquireDaemonLock(db, forged), /credential|already running/);
    const row = db.prepare('SELECT holder_pid FROM daemon_lock WHERE id = 1').get();
    assert.equal(row.holder_pid, process.pid, 'a refused re-entry may not move the holder');
    assert.equal(currentOwnerEpoch(db), held.epoch, 'a refused re-entry may not mint a new epoch');
  }

  db.close();
});

test('a legacy NULL-epoch row is not a credential', () => {
  const db = openDb();
  foreignLock(db);
  db.prepare('DELETE FROM config_kv WHERE key = ?').run('daemon_owner_epoch');
  const row = db.prepare('SELECT * FROM daemon_lock WHERE id = 1').get();

  assert.throws(
    () => acquireDaemonLock(db, { pid: row.holder_pid, hostname: row.hostname, acquired_at: row.acquired_at, epoch: null }),
    /credential/,
    'a row with no epoch cannot certify ownership'
  );
  db.close();
});

test('renewal and release refuse changed identity even when the epoch is unchanged', (t) => {
  const db = openDb();
  t.after(() => db.close());
  foreignLock(db);
  const { credential } = acquireDaemonLock(db);
  db.prepare('UPDATE daemon_lock SET acquired_at = acquired_at + 1 WHERE id = 1').run();
  const successor = readDaemonLock(db);

  assert.throws(() => refreshHeartbeat(db, credential), /credential lost/);
  assert.throws(() => releaseDaemonLock(db, credential), /credential lost/);
  assert.deepEqual(readDaemonLock(db), successor);
});

test('an orphan epoch does not authorize a consumer write', (t) => {
  const db = openDb();
  t.after(() => db.close());
  businessTable(db);
  foreignLock(db);
  const { credential } = acquireDaemonLock(db);
  db.exec('DELETE FROM daemon_lock');

  assert.throws(() => probeWrite(db, credential, 'orphan-write'), /credential lost/);
  assert.equal(db.prepare("SELECT 1 FROM ownership_probe WHERE note = 'orphan-write'").get(), undefined);
  assert.equal(currentOwnerEpoch(db), credential.epoch);
});

for (const { name, update, error } of [
  { name: 'changed identity', update: 'acquired_at = acquired_at + 1', error: /credential lost/ },
  { name: 'inactive row', update: 'alive = 0', error: /inactive/ },
  { name: 'heartbeat at the 60-second boundary', update: 'heartbeat_at = heartbeat_at - 60000', error: /stale/ }
]) {
  test(`the consumer refuses ${name} with an unchanged epoch`, (t) => {
    const db = openDb();
    t.after(() => db.close());
    businessTable(db);
    foreignLock(db);
    t.mock.method(Date, 'now', () => 2_000_000_000_000);
    // Seed stale relative to the deterministic clock, then acquire at that clock.
    db.exec('UPDATE daemon_lock SET heartbeat_at = 0 WHERE id = 1');
    const { credential } = acquireDaemonLock(db);
    db.exec(`UPDATE daemon_lock SET ${update} WHERE id = 1`);

    assert.throws(() => probeWrite(db, credential, name), error);
    assert.equal(db.prepare('SELECT 1 FROM ownership_probe WHERE note = ?').get(name), undefined);
  });
}

test('an explicit re-entry must still have a fresh lease', (t) => {
  const db = openDb();
  t.after(() => db.close());
  t.mock.method(Date, 'now', () => 2_000_000_000_000);
  foreignLock(db);
  const { credential } = acquireDaemonLock(db);
  db.prepare('UPDATE daemon_lock SET heartbeat_at = ? WHERE id = 1').run(Date.now() - LOCK_STALE_MS);
  assert.throws(() => acquireDaemonLock(db, credential), /credential refused/);
});

test('a legacy observation refuses a new epoch on the same lock identity', (t) => {
  const db = openDb();
  t.after(() => db.close());
  foreignLock(db);
  db.prepare('DELETE FROM config_kv WHERE key = ?').run('daemon_owner_epoch');
  const observed = daemonLockCredential(readDaemonLock(db));
  db.prepare('INSERT INTO config_kv VALUES (?, ?, ?)').run('daemon_owner_epoch', 'successor', Date.now());

  assert.equal(releaseObservedDaemonLock(db, observed), 'changed');
  assert.equal(readDaemonLock(db).epoch, 'successor');
});

test('releasing the lock rolls back when epoch deletion fails', (t) => {
  const db = openDb();
  t.after(() => db.close());
  foreignLock(db);
  const { credential } = acquireDaemonLock(db);
  const before = readDaemonLock(db);
  db.exec(`CREATE TEMP TRIGGER refuse_epoch_delete BEFORE DELETE ON config_kv
           WHEN OLD.key = 'daemon_owner_epoch'
           BEGIN SELECT RAISE(ABORT, 'epoch deletion failed'); END;`);

  assert.throws(() => releaseDaemonLock(db, credential), /epoch deletion failed/);
  assert.deepEqual(readDaemonLock(db), before);
});

test.after(() => rmSync(DATA_ROOT, { recursive: true, force: true }));
