import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { runInTransaction } from '../lib/db.mjs';

// #656 slice 1: an acquisition owns one *epoch*, not just a pid. A pid can be reused by a
// restarted daemon, and the row a displaced daemon still remembers says nothing about who
// owns the store now — so renewal, release and consumption are all conditioned on the
// epoch stored at the moment of the write.
//
// The epoch lives in config_kv beside the lock row it belongs to and is written in the
// same transaction as that row: no migration, and no moment where the row names one owner
// while the epoch names another. The WHERE clauses compare that key with a subquery, so
// the condition and the write are one statement.
const EPOCH_KEY = 'daemon_owner_epoch';
const EPOCH_IS = `(SELECT value FROM config_kv WHERE key = '${EPOCH_KEY}') = ?`;
const LOCK_STALE_MS = 60000;

function readEpoch(db) {
  return db.prepare(`SELECT value FROM config_kv WHERE key = ?`).get(EPOCH_KEY)?.value ?? null;
}

function writeEpoch(db, epoch, now) {
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(EPOCH_KEY, epoch, now);
}

/** The epoch the store currently records, or null when nobody owns it. Read-only. */
export function currentOwnerEpoch(db) {
  return readEpoch(db);
}

export function acquireDaemonLock(db) {
  // Read and takeover in ONE write transaction: two acquirers that each read the same
  // stale row outside a transaction both take over, and both believe they own the store.
  return runInTransaction(db, () => {
    const existing = db.prepare(`SELECT * FROM daemon_lock WHERE id = 1`).get();
    const now = Date.now();
    const storedEpoch = readEpoch(db);

    // Re-entry only while the row is still live: our own pid on a stale row is a recycled
    // pid (or a daemon that stopped heartbeating), and it must take over on a new epoch
    // rather than keep fencing writes with the displaced one.
    if (existing?.holder_pid === process.pid && (now - existing.heartbeat_at) <= LOCK_STALE_MS && storedEpoch) {
      return { acquired: true, reentry: true, epoch: storedEpoch };
    }

    const epoch = randomUUID();

    if (existing && (now - existing.heartbeat_at) > LOCK_STALE_MS) {
      // Conditional on the row we just read: if it moved, no row is updated and this
      // acquisition fails rather than overwriting whoever took it.
      const changed = db.prepare(
        `UPDATE daemon_lock
         SET holder_pid = ?, hostname = ?, acquired_at = ?, heartbeat_at = ?, alive = 1
         WHERE id = 1 AND holder_pid = ? AND heartbeat_at = ?`
      ).run(process.pid, os.hostname(), now, now, existing.holder_pid, existing.heartbeat_at).changes;
      if (Number(changed) !== 1) {
        throw new Error('daemon already running');
      }
      writeEpoch(db, epoch, now);
      return { acquired: true, forced: true, epoch };
    }

    if (existing) {
      throw new Error('daemon already running');
    }

    db.prepare(
      `INSERT INTO daemon_lock (id, holder_pid, hostname, acquired_at, heartbeat_at, alive)
       VALUES (1, ?, ?, ?, ?, 1)`
    ).run(process.pid, os.hostname(), now, now);
    writeEpoch(db, epoch, now);

    return { acquired: true, fresh: true, epoch };
  });
}

function lostEpoch(epoch) {
  return new Error(`daemon owner epoch lost (${epoch}); this process no longer owns the store`);
}

/**
 * Renew the heartbeat of the epoch we hold. An omitted epoch keeps the historical
 * pid-conditional renewal for callers that were never told one (main.mjs's SIGTERM
 * handler is installed before the lock is taken). With an epoch, a displaced owner is
 * refused loudly: silently refreshing the new owner's heartbeat is what makes two
 * daemons look alive at once.
 */
export function refreshHeartbeat(db, epoch = null) {
  const changed = db.prepare(
    `UPDATE daemon_lock SET heartbeat_at = ?
     WHERE id = 1 AND holder_pid = ?${epoch == null ? '' : ` AND ${EPOCH_IS}`}`
  ).run(...(epoch == null ? [Date.now(), process.pid] : [Date.now(), process.pid, epoch])).changes;
  if (epoch != null && Number(changed) !== 1) {
    throw lostEpoch(epoch);
  }
  return Number(changed);
}

/** Release only the epoch we hold — never a row a later owner has taken. */
export function releaseDaemonLock(db, epoch = null) {
  return runInTransaction(db, () => {
    const changed = db.prepare(
      `DELETE FROM daemon_lock
       WHERE id = 1 AND holder_pid = ?${epoch == null ? '' : ` AND ${EPOCH_IS}`}`
    ).run(...(epoch == null ? [process.pid] : [process.pid, epoch])).changes;
    if (epoch != null && Number(changed) !== 1) {
      throw lostEpoch(epoch);
    }
    // The epoch belongs to the row: it goes when the row goes, so a later acquisition
    // cannot read a live-looking epoch with no owner behind it.
    if (Number(changed) === 1) {
      db.prepare(`DELETE FROM config_kv WHERE key = ?`).run(EPOCH_KEY);
    }
    return Number(changed);
  });
}

// row 必须是带 heartbeat_at 的锁行（或 undefined，表示行不存在）。传一个不含该列的行
// 会得到 NaN < 60000 === false，即静默判死 —— 存在性检查请用 isDaemonAlive/SELECT 1。
export function isLockRowAlive(row) {
  return Boolean(row && (Date.now() - row.heartbeat_at) < 60000);
}

export function isDaemonAlive(db) {
  return isLockRowAlive(db.prepare(`SELECT heartbeat_at FROM daemon_lock WHERE id = 1`).get());
}