import path from 'node:path';
import { realpathSync } from 'node:fs';
import { runInTransaction } from '../lib/db.mjs';
import { isLockRowAlive, matchesDaemonCredential, readDaemonLock } from './lock.mjs';

// /tmp is a symlink to /private/tmp on macOS: the same directory reaches SQLite under one
// spelling and the consumer under the other, so the comparison is on real paths.
function realDir(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * #656 slice 1: the fenced write a durable intake consumer will use. The data root and
 * the owner credential are verified *inside* the write transaction that carries the
 * business effect, so a consumer that lost ownership between accepting a request and
 * applying it commits nothing — a receipt committed under a stale owner would apply the
 * same accepted request twice, once per believing owner.
 *
 * #656 Correction (Orca session `4d9a89f2`): the credential is the whole (pid, host,
 * acquired_at, epoch) tuple, and the lock row is read in the same immediate transaction as
 * the effect. A matching epoch on a row whose identity moved is a successor, and a row at
 * or past the status view's 60-second stale threshold is not live — neither certifies an
 * intake commit.
 *
 * `work` runs on the same connection, inside that transaction: slice 2 adds the consume
 * receipt there, next to the SQL effect. Nothing here reads or writes an inbox yet.
 */
export function consumeOwnedWrite(db, { root, credential }, work) {
  if (!credential || !credential.epoch) {
    throw new Error('consumption refused: no daemon owner credential was supplied');
  }

  return runInTransaction(db, () => {
    // Read from the connection itself, not from this process's env: the store this
    // transaction will write is the one whose root has to match.
    const file = db.prepare('PRAGMA database_list').all().find((row) => row.name === 'main')?.file ?? '';
    const have = realDir(path.dirname(file));
    const want = realDir(root);
    if (!file || have !== want) {
      throw new Error(`consumption refused: data root mismatch (store ${have || 'unknown'}, consumer ${want})`);
    }

    const row = readDaemonLock(db);
    if (!matchesDaemonCredential(row, credential)) {
      throw new Error('consumption refused: daemon owner credential lost');
    }
    if (row.alive !== 1 || !isLockRowAlive(row)) {
      throw new Error('consumption refused: daemon owner is inactive or its heartbeat is stale');
    }

    const result = work(db);
    return { epoch: credential.epoch, result };
  });
}