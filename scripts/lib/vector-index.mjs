import { blobToVec, cosineWithNorms, squaredNorm } from './embedding/cosine.mjs';

/**
 * Spec 2026-12-09-warm-hook-service-design.md §4 and §9: the vectors path A of retrieveMemories reads on every prompt,
 * kept in memory by a long-lived process, giving the scan's answer exactly.
 *
 * Only vectors are cached. Every row with a vector under the current signature is resident, eligibility NOT applied:
 * status, decay, expiry and scope change through statements that do not touch `updated_at`, so they are read from the
 * store on every query, never from a copy. A vector changes only together with `updated_at`
 * (tests/unit/vector-writes-bump-updated-at.test.mjs), which is what refresh compares.
 */

// The scan's predicate minus expiry: every column it reads sits before the embedding blob in the row (or in
// idx_memories_embedding_sig), so evaluating it over the store reads no overflow page. A superset of the eligible rows.
const CHEAP_ELIGIBLE = `embedding IS NOT NULL AND embedding_sig = ?
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`;
const ELIGIBLE = `${CHEAP_ELIGIBLE}
       AND (expires_at IS NULL OR expires_at > ?)`;

/** Rows deleted from the store are never returned (the eligibility check fails); dropping them only frees memory. */
const SWEEP_GONE_EVERY_MS = 10 * 60_000;

/**
 * `open` returns the index's own long-lived connection (read-only in production). It must be its own: `PRAGMA
 * data_version` is per connection and moves only for OTHER connections' commits, so every write the store sees --
 * including the hook handler's own -- is visible to it, and one connection gives refresh, eligibility and the pool
 * count a single snapshot. The connection keeps the held (id, updated_at) pairs in a TEMP table so the comparison runs
 * in SQLite; no transaction is held between queries, so it never pins the WAL.
 */
export function createVectorIndex({ open, now = Date.now }) {
  let conn = null;
  let sig = null;
  let dataVersion = null;
  let sweptAt = 0;
  // id -> { vec, norm }
  let rows = new Map();
  // Statements compiled once per connection: a refresh re-reads every row whose updated_at moved, and feedback moves a
  // handful on every prompt.
  let statements = null;
  // Rows whose vector this index has read from the store, ever: what a request's delta of it says is whether that
  // request paid for building the index (spec 2026-12-09 §11 A1).
  let rowsRead = 0;

  function connect() {
    if (conn) return conn;
    conn = open();
    conn.exec('CREATE TEMP TABLE IF NOT EXISTS vector_index_held (id INTEGER PRIMARY KEY, updated_at INTEGER NOT NULL)');
    statements = {
      row: conn.prepare(`SELECT embedding, embedding_sig, updated_at FROM memories WHERE id = ?`),
      drop: conn.prepare('DELETE FROM temp.vector_index_held WHERE id = ?'),
      hold: conn.prepare('INSERT OR REPLACE INTO temp.vector_index_held (id, updated_at) VALUES (?, ?)')
    };
    return conn;
  }

  function load(_db, id) {
    const row = statements.row.get(id);
    if (!row || row.embedding == null || row.embedding_sig !== sig) {
      rows.delete(id);
      statements.drop.run(id);
      return;
    }
    rowsRead += 1;
    const vec = blobToVec(row.embedding);
    rows.set(id, { vec, norm: squaredNorm(vec) });
    statements.hold.run(id, row.updated_at);
  }

  /**
   * Exact, with no watermark (review finding 4): every current-signature row whose updated_at differs from the one
   * held (or that is not held) is re-read. A clock step, two writes in one millisecond or a re-embed cannot hide.
   */
  function refresh(db, currentSig) {
    const version = db.prepare('PRAGMA data_version').get().data_version;
    if (currentSig === sig && version === dataVersion) return;
    if (currentSig !== sig) {
      sig = currentSig;
      rows = new Map();
      db.exec('DELETE FROM temp.vector_index_held');
      sweptAt = now();
    }
    dataVersion = version;
    const changed = db.prepare(
      `SELECT m.id FROM main.memories m LEFT JOIN temp.vector_index_held h ON h.id = m.id
       WHERE m.embedding IS NOT NULL AND m.embedding_sig = ? AND (h.id IS NULL OR h.updated_at <> m.updated_at)`
    ).all(currentSig);
    for (const { id } of changed) load(db, id);
    if (now() - sweptAt >= SWEEP_GONE_EVERY_MS) {
      sweptAt = now();
      const gone = db.prepare(
        `SELECT h.id FROM temp.vector_index_held h WHERE NOT EXISTS
           (SELECT 1 FROM main.memories m WHERE m.id = h.id AND m.embedding IS NOT NULL AND m.embedding_sig = ?)`
      ).all(currentSig);
      for (const { id } of gone) load(db, id);
    }
  }

  /**
   * The scan's `cosineScores` (only `.get` is read) and its top `k` ids by (cosine desc, id asc), plus the eligible
   * count it reports as candidatePool. `scopeSql`/`scopeParams` are retrieveMemories' own scope clause and values.
   */
  function query(_callerDb, { sig: currentSig, queryVec, scopeSql, scopeParams, k }) {
    const db = connect();
    db.exec('BEGIN');
    let committed = false;
    try {
      refresh(db, currentSig);
      // One `now` for the whole query: the scan is one statement, so it reads one.
      const nowMs = Number(db.prepare(`SELECT strftime('%s','now') * 1000 AS t`).get().t);
      const eligibleStmt = db.prepare(`SELECT 1 AS ok FROM memories WHERE id = ? AND ${ELIGIBLE} ${scopeSql}`);
      const pool = Number(db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${ELIGIBLE} ${scopeSql}`)
        .get(currentSig, nowMs, ...scopeParams).n);
      const verdicts = new Map();
      const eligible = (id) => {
        let ok = verdicts.get(id);
        if (ok === undefined) {
          ok = eligibleStmt.get(id, currentSig, nowMs, ...scopeParams) !== undefined;
          verdicts.set(id, ok);
        }
        return ok;
      };

      const tCosine = Date.now();
      const queryNorm = squaredNorm(queryVec);
      const ids = db.prepare(`SELECT id FROM memories WHERE ${CHEAP_ELIGIBLE} ${scopeSql}`)
        .all(currentSig, ...scopeParams).map((row) => row.id);
      const scores = new Float64Array(ids.length);
      for (let i = 0; i < ids.length; i += 1) {
        let held = rows.get(ids[i]);
        if (!held) {
          // Inside this snapshot refresh has loaded every current-signature vector; read rather than guess.
          load(db, ids[i]);
          held = rows.get(ids[i]);
        }
        scores[i] = held ? cosineWithNorms(queryVec, queryNorm, held.vec, held.norm) : 0;
      }
      const cosineMs = Date.now() - tCosine;
      const topIds = [];
      const known = new Map();
      for (const i of topOrder(ids, scores, k, (index) => eligible(ids[index]))) {
        topIds.push(ids[i]);
        known.set(ids[i], scores[i]);
      }
      const scoreOf = (id) => {
        const held = rows.get(id);
        return held ? cosineWithNorms(queryVec, queryNorm, held.vec, held.norm) : 0;
      };
      db.exec('COMMIT');
      committed = true;
      const cosineScores = {
        get(id) {
          if (known.has(id)) return known.get(id);
          if (!eligible(id)) return undefined;
          const score = scoreOf(id);
          known.set(id, score);
          return score;
        }
      };
      return { cosineScores, topIds, pool, cosineMs };
    } catch (error) {
      if (!committed) {
        try { db.exec('ROLLBACK'); } catch {}
      }
      throw error;
    }
  }

  /**
   * Builds (or brings up to date) the resident vectors for `currentSig` ahead of any query, so the first request after
   * the service starts does not pay for reading every vector. The same refresh a query runs first; a query under
   * another signature rebuilds as before.
   */
  function warm(currentSig) {
    const db = connect();
    db.exec('BEGIN');
    try {
      refresh(db, currentSig);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  function close() {
    try { conn?.close(); } catch {}
    conn = null;
    statements = null;
    sig = null;
    rows = new Map();
  }

  return { query, warm, close, size: () => rows.size, rowsRead: () => rowsRead };
}

/**
 * Indices of the first `k` entries accepted by `keep`, in (score desc, id asc) order -- the scan's stable sort over an
 * id-ordered list. Sorts only a head of 8k candidates first; the whole list only when the head runs out of keepers.
 */
function topOrder(ids, scores, k, keep) {
  const compare = (a, b) => (scores[b] - scores[a]) || (ids[a] - ids[b]);
  const all = Array.from(ids.keys());
  const headSize = Math.min(all.length, Math.max(8 * k, 64));
  const head = selectHead(all, headSize, compare).sort(compare);
  const picked = [];
  for (const i of head) {
    if (picked.length >= k) return picked;
    if (keep(i)) picked.push(i);
  }
  if (picked.length >= k || head.length === all.length) return picked;
  const seen = new Set(head);
  for (const i of all.filter((index) => !seen.has(index)).sort(compare)) {
    if (picked.length >= k) break;
    if (keep(i)) picked.push(i);
  }
  return picked;
}

/** The `size` first elements under `compare` (unordered), by a bounded max-heap: O(n log size). */
function selectHead(items, size, compare) {
  if (size >= items.length) return [...items];
  const heap = [];
  const up = (i) => {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compare(heap[i], heap[parent]) <= 0) return;
      [heap[i], heap[parent]] = [heap[parent], heap[i]];
      i = parent;
    }
  };
  const down = (i) => {
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let largest = i;
      if (left < heap.length && compare(heap[left], heap[largest]) > 0) largest = left;
      if (right < heap.length && compare(heap[right], heap[largest]) > 0) largest = right;
      if (largest === i) return;
      [heap[i], heap[largest]] = [heap[largest], heap[i]];
      i = largest;
    }
  };
  for (const item of items) {
    if (heap.length < size) {
      heap.push(item);
      up(heap.length - 1);
    } else if (compare(item, heap[0]) < 0) {
      heap[0] = item;
      down(0);
    }
  }
  return heap;
}
