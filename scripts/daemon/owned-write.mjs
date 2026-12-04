import path from 'node:path';
import { realpathSync } from 'node:fs';
import { runInTransaction } from '../lib/db.mjs';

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
 * the owner epoch are verified *inside* the write transaction that carries the business
 * effect, so a consumer that lost ownership between accepting a request and applying it
 * commits nothing — a receipt committed under a stale epoch would apply the same accepted
 * request twice, once per believing owner.
 *
 * `work` runs on the same connection, inside that transaction: slice 2 adds the consume
 * receipt there, next to the SQL effect. Nothing here reads or writes an inbox yet.
 */
export function consumeOwnedWrite(db, { root, epoch }, work) {
  if (!epoch) {
    throw new Error('consumption refused: no daemon owner epoch was supplied');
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
    const stored = db.prepare(`SELECT value FROM config_kv WHERE key = 'daemon_owner_epoch'`).get()?.value ?? null;
    if (stored !== epoch) {
      throw new Error(`consumption refused: daemon owner epoch lost (${epoch}); store holds ${stored ?? 'none'}`);
    }
    const result = work(db);
    return { epoch, result };
  });
}