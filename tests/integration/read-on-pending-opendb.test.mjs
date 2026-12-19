import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { assertDbUnchanged, dbBytes, frozenStore, latestShippedVersion, newestRewritingVersion, scriptsCopy } from '../helpers/frozen-store.mjs';

/**
 * Spec 2026-12-03-read-on-pending-migration-design.md §3.1 / §6 T2: `openDb({ readStale: true })`, the hooks' open.
 * With only additive migrations pending it hands back the old store on a SQLite READ-ONLY connection -- the mechanical
 * guarantee that a hook forgetting to skip a write cannot write to an old schema. With a rewriting migration pending it
 * refuses as before and names that file. The plan itself must be read without a read-write connection: closing one as
 * the last connection checkpoints a WAL with frames into global.db (review R-S3).
 */
process.env.CCMEM_TEST_MODE = '1';
const copy = scriptsCopy({ after: (fn) => test.after(fn) });
const frozenDb = await import(pathToFileURL(path.join(copy.scripts, 'lib', 'db.mjs')).href);
const realDb = await import('../../scripts/lib/db.mjs');
const LATEST = latestShippedVersion();

function useRoot(t, root) {
  const previous = process.env.CCMEM_DATA_ROOT;
  process.env.CCMEM_DATA_ROOT = root;
  t.after(() => { process.env.CCMEM_DATA_ROOT = previous; });
}

test('the wal-frames fixture really holds frames only the WAL has (otherwise the R-S3 case below proves nothing)', (t) => {
  const { root } = frozenStore(t, { journal: 'wal-frames' });
  assert.ok(statSync(path.join(root, 'global.db-wal')).size > 0, 'the copied WAL has frames');
  const probe = new DatabaseSync(path.join(root, 'global.db'), { readOnly: true });
  try {
    assert.equal(probe.prepare(`SELECT value FROM config_kv WHERE key = 'test.wal_frame'`).get()?.value, 'x', 'the row lives in the WAL');
  } finally {
    probe.close();
  }
});

for (const journal of ['delete', 'wal-frames']) {
  test(`additive pending (${journal}): a read-only view with pendingMigration set, and writes refused by SQLite (spec §6 T2)`, (t) => {
    const { root } = frozenStore(t, { journal });
    useRoot(t, root);
    const before = dbBytes(root);
    const db = frozenDb.openDb({ readStale: true });
    try {
      assert.deepEqual(db.pendingMigration, { version: LATEST, target: copy.next });
      assert.ok(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n >= 1, 'reads answer');
      // mutation: hand back a read-write connection -> this INSERT succeeds, red
      assert.throws(
        () => db.prepare(`INSERT INTO config_kv (key, value, set_at) VALUES ('frozen.write', 'x', 1)`).run(),
        (error) => error.errcode === 8,
        'a write on the frozen connection is refused by SQLite itself (SQLITE_READONLY)'
      );
    } finally {
      db.close();
    }
    // mutation: compute the plan on a read-write connection and close it -> the WAL is checkpointed into global.db, red
    assertDbUnchanged(before, dbBytes(root), `(${journal})`);
  });
}

test('a pending migration that rewrites data keeps the refusal, and names the file (spec §6 T2)', async (t) => {
  const { root } = frozenStore(t);
  const db = new DatabaseSync(path.join(root, 'global.db'));
  // Below the newest migration that rewrites data (025 since 026 is additive): the pending set is not readable through.
  db.prepare('UPDATE schema_meta SET version = ?').run(await newestRewritingVersion() - 1);
  db.close();
  useRoot(t, root);
  // mutation: skip the additivity check -> a frozen connection is returned, red
  assert.throws(() => frozenDb.openDb({ readStale: true }), (error) => {
    assert.equal(error.constructor.name, 'MigrationRequiredError');
    assert.match(error.message, /migration 025_transcript_cursor\.sql rewrites existing data, so memory stays off until then/);
    assert.match(error.message, /the ccmem daemon applies it when it moves onto the new code \(`ccmem admin daemon restart` does it now/);
    return true;
  });
});

test('nothing pending: readStale is the normal read-write open (spec §3.1 step 1)', (t) => {
  const { root } = frozenStore(t);
  useRoot(t, root);
  const db = realDb.openDb({ readStale: true });
  try {
    assert.equal(db.pendingMigration, undefined);
    db.prepare(`INSERT INTO config_kv (key, value, set_at) VALUES ('normal.write', 'x', 1)`).run();
  } finally {
    db.close();
  }
});

test('no store yet: readStale creates it as the normal open does (spec §3.1 step 0)', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-readstale-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  useRoot(t, root);
  const db = realDb.openDb({ readStale: true });
  try {
    assert.equal(db.pendingMigration, undefined);
    assert.equal(realDb.getSchemaVersion(db), LATEST);
  } finally {
    db.close();
  }
});
