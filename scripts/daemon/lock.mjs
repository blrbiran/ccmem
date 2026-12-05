import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { runInTransaction } from '../lib/db.mjs';

// The epoch and lock row are written in the same transaction and read in one SQL view.
const EPOCH_KEY = 'daemon_owner_epoch';
const LOCK_EPOCH = `(SELECT value FROM config_kv WHERE key = '${EPOCH_KEY}')`;
const ACQUISITION_IS = `holder_pid = ? AND hostname = ? AND acquired_at = ? AND ${LOCK_EPOCH} IS ?`;
const LOCK_STALE_MS = 60_000;

export function readDaemonLock(db) {
  return db.prepare(
    `SELECT holder_pid, hostname, acquired_at, heartbeat_at, alive, ${LOCK_EPOCH} AS epoch
     FROM daemon_lock WHERE id = 1`
  ).get();
}

// An observation can name a legacy row whose epoch is NULL. Only a non-null epoch
// can authorize a daemon write or re-entry.
export function daemonLockCredential(row) {
  return { pid: row.holder_pid, hostname: row.hostname, acquired_at: row.acquired_at, epoch: row.epoch };
}

export function matchesDaemonCredential(row, credential) {
  return Boolean(row && credential?.epoch &&
    row.holder_pid === credential.pid && row.hostname === credential.hostname &&
    row.acquired_at === credential.acquired_at && row.epoch === credential.epoch);
}

/** The stored epoch, which may outlive a lock removed by an older CLI. Read-only. */
export function currentOwnerEpoch(db) {
  return db.prepare(`SELECT value FROM config_kv WHERE key = ?`).get(EPOCH_KEY)?.value ?? null;
}

export function acquireDaemonLock(db, presented) {
  // The immediate transaction makes the stale-owner decision and takeover exclusive.
  return runInTransaction(db, () => {
    const existing = readDaemonLock(db);
    const now = Date.now();
    const fresh = isLockRowAlive(existing, now);

    if (presented !== undefined) {
      if (!fresh || existing.alive !== 1 || existing.holder_pid !== process.pid ||
          existing.hostname !== os.hostname() || !matchesDaemonCredential(existing, presented)) {
        throw new Error('daemon owner credential refused: the presented acquisition is not current');
      }
      return { acquired: true, reentry: true, epoch: existing.epoch, credential: daemonLockCredential(existing) };
    }
    if (fresh) throw new Error('daemon already running');

    const pid = process.pid;
    const hostname = os.hostname();
    const epoch = randomUUID();
    if (existing) {
      const changed = db.prepare(
        `UPDATE daemon_lock
         SET holder_pid = ?, hostname = ?, acquired_at = ?, heartbeat_at = ?, alive = 1
         WHERE id = 1 AND holder_pid = ? AND heartbeat_at = ?`
      ).run(pid, hostname, now, now, existing.holder_pid, existing.heartbeat_at).changes;
      if (Number(changed) !== 1) throw new Error('daemon already running');
    } else {
      db.prepare(
        `INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
         VALUES (1, ?, ?, ?, ?, 1)`
      ).run(pid, hostname, now, now);
    }
    db.prepare(
      `INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
    ).run(EPOCH_KEY, epoch, now);
    return { acquired: true, ...(existing ? { forced: true } : { fresh: true }), epoch,
      credential: { pid, hostname, acquired_at: now, epoch } };
  });
}

function lostOwnership(credential) {
  return new Error(`daemon owner credential lost (epoch ${credential?.epoch ?? 'none'}); this process no longer owns the store`);
}

export function refreshHeartbeat(db, credential) {
  if (!credential?.epoch) throw lostOwnership(credential);
  const { pid, hostname, acquired_at, epoch } = credential;
  const changed = db.prepare(
    `UPDATE daemon_lock SET heartbeat_at = ? WHERE id = 1 AND ${ACQUISITION_IS}`
  ).run(Date.now(), pid, hostname, acquired_at, epoch).changes;
  if (Number(changed) !== 1) throw lostOwnership(credential);
  return Number(changed);
}

export function releaseDaemonLock(db, credential) {
  if (!credential?.epoch || releaseObservedDaemonLock(db, credential) !== 'released') {
    throw lostOwnership(credential);
  }
  return 1;
}

/** Release the observed acquisition, including a legacy observation with a NULL epoch. */
export function releaseObservedDaemonLock(db, { pid, hostname, acquired_at, epoch }) {
  return runInTransaction(db, () => {
    const changed = db.prepare(
      `DELETE FROM daemon_lock WHERE id = 1 AND ${ACQUISITION_IS}`
    ).run(pid, hostname, acquired_at, epoch).changes;
    if (Number(changed) === 1) {
      db.prepare(`DELETE FROM config_kv WHERE key = ?`).run(EPOCH_KEY);
      return 'released';
    }
    return db.prepare(`SELECT 1 FROM daemon_lock WHERE id = 1`).get() ? 'changed' : 'absent';
  });
}

// row 必须是带 heartbeat_at 的锁行（或 undefined，表示行不存在）。传一个不含该列的行
// 会得到 NaN < 60000 === false，即静默判死 —— 存在性检查请用 isDaemonAlive/SELECT 1。
export function isLockRowAlive(row, now = Date.now()) {
  return Boolean(row && (now - row.heartbeat_at) < LOCK_STALE_MS);
}

export function isDaemonAlive(db) {
  return isLockRowAlive(db.prepare(`SELECT heartbeat_at FROM daemon_lock WHERE id = 1`).get());
}
