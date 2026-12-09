import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = mkdtempSync(path.join(tmpdir(), 'ccmem-vector-index-'));
test.after(() => rmSync(process.env.CCMEM_DATA_ROOT, { recursive: true, force: true }));

const { openDb, getDbPath } = await import('../../scripts/lib/db.mjs');
const { DatabaseSync } = await import('node:sqlite');
const { SCAN_VECTORS } = await import('../../scripts/lib/retrieval.mjs');
const { createVectorIndex } = await import('../../scripts/lib/vector-index.mjs');

/**
 * Spec 2026-12-09-warm-hook-service-design.md §4. The warm service answers path A's vector question from memory; the
 * person must get exactly the memories the scan would have given them. The scan (SCAN_VECTORS) is the oracle: same
 * top-k ids in the same order, the same cosine for every id downstream asks about (undefined for an ineligible one),
 * the same pool count -- after every kind of write the store sees, including the ones that do not bump updated_at.
 */
const SIG = 'test:vec:8';
const OTHER_SIG = 'test:vec-other:8';
const PROJECT = 'github.com/acme/widgets';
const DIM = 8;

let seed = 42;
function rand() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
function vec() {
  return Float32Array.from({ length: DIM }, () => rand() * 2 - 1);
}
function blob(v) {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

let clock = 1_800_000_000_000;
function insert(db, { v = vec(), sig = SIG, scope = 'global', projectKey = null, status = 'active', decay = 'active', expiresAt = null } = {}) {
  clock += 1;
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, status, decay_status, expires_at,
       embedding, embedding_sig, last_touched_at, created_at, updated_at)
     VALUES (?, ?, 'fact', ?, 'user_explicit', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).get(scope, projectKey, `row ${clock}`, status, decay, expiresAt, v === null ? null : blob(v), v === null ? null : sig,
    clock, clock, clock).id);
}

function assertSame(db, index, label) {
  for (const disableScope of [false, true]) {
    const scopeSql = disableScope ? '' : "AND (scope = 'global' OR project_key = ?)";
    const scopeParams = disableScope ? [] : [PROJECT];
    for (let q = 0; q < 6; q += 1) {
      const queryVec = q === 0 ? Float32Array.from({ length: DIM }, () => 0) : vec();
      for (const k of [1, 4, 12, 500]) {
        const args = { sig: SIG, queryVec, scopeSql, scopeParams, k };
        const want = SCAN_VECTORS.query(db, args);
        // Round nine (#644 R9-11): the prompt hook lists ahead (`prepare`, while the embedding is in flight) and scores
        // later; both routes must be the scan's answer.
        for (const route of ['query', 'prepared']) {
          const got = route === 'query' ? index.query(db, args) : index.query(db, { ...args, prepared: index.prepare(db, args) });
          const where = `${label} (${route}, scope ${disableScope ? 'off' : 'on'}, query ${q}, k ${k})`;
          assert.deepEqual(got.topIds, want.topIds, `top ids ${where}`);
          assert.equal(got.pool, want.pool, `pool ${where}`);
          const allIds = db.prepare('SELECT id FROM memories').all().map((row) => row.id);
          for (const id of [...allIds, 999_999]) {
            // Object.is: bit-identical, not merely close.
            assert.ok(Object.is(got.cosineScores.get(id), want.cosineScores.get(id)), `cosine of ${id} ${where}: ${got.cosineScores.get(id)} vs ${want.cosineScores.get(id)}`);
          }
        }
      }
    }
  }
}

test('the resident index gives the scan its answer, bit for bit, through every kind of write', () => {
  const db = openDb();
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  try {
    const tie = vec();
    const ids = [];
    for (let i = 0; i < 40; i += 1) ids.push(insert(db, { scope: i % 3 === 0 ? 'project' : 'global', projectKey: i % 3 === 0 ? (i % 2 ? PROJECT : 'other/repo') : null }));
    // Ties: equal vectors must come back in id order, as the scan's stable sort over its SELECT gives them.
    for (let i = 0; i < 5; i += 1) ids.push(insert(db, { v: tie }));
    insert(db, { status: 'superseded' });
    insert(db, { decay: 'archived' });
    insert(db, { decay: 'probation' });
    insert(db, { expiresAt: 1 });
    insert(db, { expiresAt: 9_999_999_999_999 });
    insert(db, { sig: OTHER_SIG });
    insert(db, { v: null });
    assertSame(db, index, 'cold');
    assertSame(db, index, 'warm, nothing changed');

    // New rows after the index was built.
    ids.push(insert(db), insert(db, { v: tie }));
    assertSame(db, index, 'after inserts');

    // A re-embed, the way vec-backfill writes it: vector, signature and updated_at together.
    clock += 1;
    db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ?, updated_at = ? WHERE id = ?').run(blob(tie), SIG, clock, ids[3]);
    assertSame(db, index, 'after a re-embed');

    // Writes that do NOT bump updated_at (expiry.mjs, daily-maintenance.mjs, alias.mjs do these).
    db.prepare(`UPDATE memories SET decay_status = 'archived' WHERE id = ?`).run(ids[4]);
    db.prepare(`UPDATE memories SET status = 'superseded' WHERE id = ?`).run(ids[5]);
    db.prepare(`UPDATE memories SET expires_at = 1 WHERE id = ?`).run(ids[6]);
    db.prepare(`UPDATE memories SET scope = 'project', project_key = 'other/repo' WHERE id = ?`).run(ids[7]);
    db.prepare(`UPDATE memories SET decay_status = 'active' WHERE decay_status = 'archived' AND id <> ?`).run(ids[4]);
    assertSame(db, index, 'after eligibility flips without updated_at');

    // A vector removed, a row deleted, a row moved to another signature (as admin semantic and backfill do).
    db.prepare('UPDATE memories SET embedding = NULL WHERE id = ?').run(ids[8]);
    db.prepare('DELETE FROM memories WHERE id = ?').run(ids[9]);
    clock += 1;
    db.prepare('UPDATE memories SET embedding_sig = ?, updated_at = ? WHERE id = ?').run(OTHER_SIG, clock, ids[10]);
    assertSame(db, index, 'after removals');

    // A writer whose clock stepped back a day, and two writes stamped with the same millisecond (review finding 4).
    db.prepare('UPDATE memories SET embedding = ?, updated_at = ? WHERE id = ?').run(blob(vec()), clock - 86_400_000, ids[11]);
    assertSame(db, index, 'after a re-embed stamped a day in the past');
    clock += 1;
    db.prepare('UPDATE memories SET embedding = ?, updated_at = ? WHERE id = ?').run(blob(vec()), clock, ids[12]);
    assertSame(db, index, 'after one write at T');
    db.prepare('UPDATE memories SET embedding = ?, updated_at = ? WHERE id = ?').run(blob(vec()), clock, ids[13]);
    assertSame(db, index, 'after a second write at the same T');
  } finally {
    index.close();
    db.close();
  }
});

test('a different signature is a different store: the index rebuilds instead of mixing spaces', () => {
  const db = openDb();
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  try {
    for (let i = 0; i < 10; i += 1) insert(db, { sig: OTHER_SIG });
    const args = { sig: OTHER_SIG, queryVec: vec(), scopeSql: '', scopeParams: [], k: 5 };
    assert.deepEqual(index.query(db, args).topIds, SCAN_VECTORS.query(db, args).topIds);
    const back = { ...args, sig: SIG };
    assert.deepEqual(index.query(db, back).topIds, SCAN_VECTORS.query(db, back).topIds);
    assert.equal(index.query(db, back).pool, SCAN_VECTORS.query(db, back).pool);
  } finally {
    index.close();
    db.close();
  }
});

test('when every top-scoring row is ineligible the walk goes past its sorted head and still matches the scan', () => {
  const db = openDb();
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  try {
    const target = vec();
    // 300 rows that score highest of all but are archived: the first 8k candidates are all refused.
    for (let i = 0; i < 300; i += 1) insert(db, { v: target, decay: 'archived' });
    for (let i = 0; i < 40; i += 1) insert(db);
    for (const k of [1, 4, 12]) {
      const args = { sig: SIG, queryVec: target, scopeSql: '', scopeParams: [], k };
      const want = SCAN_VECTORS.query(db, args);
      const got = index.query(db, args);
      assert.equal(want.topIds.length, k, 'the scan found k eligible rows below the archived ones');
      assert.deepEqual(got.topIds, want.topIds, `k ${k}`);
    }
  } finally {
    index.close();
    db.close();
  }
});

test('malformed vectors, a zero vector and a query of another length score as the scan scores them (spec §11 A3)', () => {
  // The resident vectors sit in one array of fixed-width slots; a vector of another width must not be read across a
  // slot boundary, and every 0 the scan gives (zero norm, length mismatch, empty vector) must be the index's 0 too.
  const db = openDb();
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  try {
    for (let i = 0; i < 20; i += 1) insert(db);
    insert(db, { v: Float32Array.from({ length: DIM }, () => 0) });
    insert(db, { v: Float32Array.from({ length: DIM / 2 }, () => rand()) });
    insert(db, { v: Float32Array.from({ length: DIM * 2 }, () => rand()) });
    insert(db, { v: new Float32Array(0) });
    assertSame(db, index, 'with malformed vectors');
    for (const queryVec of [Float32Array.from({ length: DIM / 2 }, () => rand()), Float32Array.from({ length: DIM * 2 }, () => rand()), new Float32Array(0)]) {
      const args = { sig: SIG, queryVec, scopeSql: '', scopeParams: [], k: 500 };
      const want = SCAN_VECTORS.query(db, args);
      const got = index.query(db, args);
      assert.deepEqual(got.topIds, want.topIds, `query of length ${queryVec.length}`);
      for (const { id } of db.prepare('SELECT id FROM memories').all()) {
        assert.ok(Object.is(got.cosineScores.get(id), want.cosineScores.get(id)), `cosine of ${id}, query of length ${queryVec.length}`);
      }
    }
  } finally {
    index.close();
    db.close();
  }
});

test('more vectors than the first allocation, and slots reused after deletions, still give the scan its answer', () => {
  const db = openDb();
  let clockMs = 0;
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }), now: () => clockMs });
  try {
    const ids = [];
    for (let i = 0; i < 1500; i += 1) ids.push(insert(db));
    assertSame(db, index, 'after 1500 inserts');
    db.prepare(`DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids.filter((_, i) => i % 3 === 0)));
    // Past the sweep interval: the deleted rows' slots are freed and handed to the rows inserted next.
    clockMs += 11 * 60_000;
    assertSame(db, index, 'after deleting a third');
    for (let i = 0; i < 700; i += 1) insert(db);
    clock += 1;
    db.prepare('UPDATE memories SET embedding = ?, updated_at = ? WHERE id = ?').run(blob(vec()), clock, ids[1]);
    assertSame(db, index, 'after re-inserting into freed slots and a re-embed');
  } finally {
    index.close();
    db.close();
  }
});

test('a refresh that fails half way is not taken as done: the next query rebuilds and matches the scan (review of §11 A3)', () => {
  // An I/O error on one vector read used to leave the signature and data_version recorded with nothing loaded; every
  // later query then scored 0 and returned the first ids, not the nearest.
  const db = openDb();
  const ids = [];
  for (let i = 0; i < 20; i += 1) ids.push(insert(db));
  let failNext = true;
  const open = () => {
    const conn = new DatabaseSync(getDbPath(), { readOnly: true });
    return new Proxy(conn, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith('SELECT embedding, embedding_sig, updated_at FROM memories WHERE id = ?')) return statement;
            return { get: (...args) => {
              if (failNext) {
                failNext = false;
                throw new Error('SQLITE_IOERR (injected)');
              }
              return statement.get(...args);
            } };
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
  };
  const index = createVectorIndex({ open });
  try {
    assert.throws(() => index.warm(SIG), /injected/);
    assertSame(db, index, 'after a failed warm');
    // A failure in an incremental refresh: the re-embedded row's read fails. Taken as done, the old vector would stay.
    clock += 1;
    db.prepare('UPDATE memories SET embedding = ?, updated_at = ? WHERE id = ?').run(blob(vec()), clock, ids[0]);
    failNext = true;
    assert.throws(() => index.warm(SIG), /injected/);
    assertSame(db, index, 'after a failed incremental refresh');
  } finally {
    index.close();
    db.close();
  }
});

test('one malformed vector stored first does not set the slot width for all the others (review of §11 A3)', () => {
  const SIG3 = 'test:vec-shape:8';
  const db = openDb();
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  try {
    insert(db, { sig: SIG3, v: Float32Array.from({ length: 3 }, () => rand()) });
    for (let i = 0; i < 20; i += 1) insert(db, { sig: SIG3 });
    index.warm(SIG3);
    assert.deepEqual(index.shape(), { dim: DIM, odd: 1 }, 'the common width is the slot width; only the bad row is apart');
    const args = { sig: SIG3, queryVec: vec(), scopeSql: '', scopeParams: [], k: 500 };
    assert.deepEqual(index.query(db, args).topIds, SCAN_VECTORS.query(db, args).topIds);
  } finally {
    index.close();
    db.close();
  }
});

test('a listing prepared for another scope or signature is not scored in place of the query\'s own (round nine)', () => {
  const db = openDb();
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  try {
    for (let i = 0; i < 12; i += 1) insert(db, { scope: 'project', projectKey: i % 2 ? PROJECT : 'other/repo' });
    for (let i = 0; i < 6; i += 1) insert(db, { sig: OTHER_SIG });
    const scoped = { sig: SIG, queryVec: vec(), scopeSql: "AND (scope = 'global' OR project_key = ?)", scopeParams: [PROJECT], k: 500 };
    const variants = [
      // Review of round nine: the same values under another clause.
      { ...scoped, scopeSql: "AND (scope = 'project' AND project_key = ?)" },
      { ...scoped, scopeSql: '', scopeParams: [] },
      { ...scoped, scopeParams: ['other/repo'] },
      { ...scoped, sig: OTHER_SIG, scopeSql: '', scopeParams: [] }
    ];
    for (const args of variants) {
      const stale = index.prepare(db, scoped);
      const got = index.query(db, { ...args, prepared: stale });
      const want = SCAN_VECTORS.query(db, args);
      assert.deepEqual(got.topIds, want.topIds, `top ids for ${args.sig} ${JSON.stringify(args.scopeParams)}`);
      assert.equal(got.pool, want.pool, `pool for ${args.sig} ${JSON.stringify(args.scopeParams)}`);
    }
  } finally {
    index.close();
    db.close();
  }
});

/**
 * Review of round nine (R9-11). A handler whose budget expired keeps running in the compute thread after its answer
 * was sent (runWithBudget answers at the deadline; the acceptor hands the thread the next request), so another
 * request's prepare -- a rebuild for another signature, or a refresh after a write -- can come between an orphan's
 * prepare and its query. The orphan's listing must not be scored against vectors that changed under it.
 */
test('a listing made before another prepare changed the held vectors is listed again, not scored stale (review of round nine)', () => {
  const db = openDb();
  const index = createVectorIndex({ open: () => new DatabaseSync(getDbPath(), { readOnly: true }) });
  try {
    for (let i = 0; i < 10; i += 1) insert(db);
    for (let i = 0; i < 10; i += 1) insert(db, { sig: OTHER_SIG, v: Float32Array.from({ length: DIM * 2 }, () => rand()) });
    const args = { sig: SIG, queryVec: vec(), scopeSql: '', scopeParams: [], k: 6 };
    const same = (got, want, label) => {
      assert.deepEqual(got.topIds, want.topIds, `top ids ${label}`);
      assert.equal(got.pool, want.pool, `pool ${label}`);
      for (const id of want.topIds) assert.ok(Object.is(got.cosineScores.get(id), want.cosineScores.get(id)), `cosine of ${id} ${label}`);
    };

    // Another signature rebuilt the index in between.
    let prepared = index.prepare(db, args);
    index.prepare(db, { sig: OTHER_SIG, scopeSql: '', scopeParams: [] });
    same(index.query(db, { ...args, prepared }), SCAN_VECTORS.query(db, args), 'after a rebuild for another signature');

    // A re-embed, then another request's refresh under the same signature, in between.
    prepared = index.prepare(db, args);
    const target = SCAN_VECTORS.query(db, args).topIds[0];
    clock += 1;
    db.prepare('UPDATE memories SET embedding = ?, updated_at = ? WHERE id = ?').run(blob(Float32Array.from({ length: DIM }, () => -1)), clock, target);
    index.prepare(db, args);
    same(index.query(db, { ...args, prepared }), SCAN_VECTORS.query(db, args), 'after a re-embed seen by another refresh');
  } finally {
    index.close();
    db.close();
  }
});
