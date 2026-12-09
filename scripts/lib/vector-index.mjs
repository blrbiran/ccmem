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
// idx_memories_embedding_sig), so filtering on it reads no overflow page. A superset of the eligible rows; expiry
// (`expires_at`, after the blob) is read only for the rows it keeps.
const CHEAP_ELIGIBLE = `embedding IS NOT NULL AND embedding_sig = ?
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`;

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
  // Spec §11 A3: the vectors live in one contiguous Float32Array, `dim` floats a slot, with each slot's sqrt(squared
  // norm) beside it -- one pass over memory instead of a Map of small arrays. A vector whose length is not `dim` (the
  // first vector's) is kept apart in `odd` and scored the old way, so a malformed row scores exactly as the scan scores it.
  let dim = 0;
  let vecs = new Float32Array(0);
  let sqrtNorms = new Float64Array(0);
  let slotOf = new Map();
  let freeSlots = [];
  // id -> { vec, norm }
  let odd = new Map();
  // Statements compiled once per connection: a refresh re-reads every row whose updated_at moved, and feedback moves a
  // handful on every prompt.
  let statements = null;
  // Rows whose vector this index has read from the store, ever: what a request's delta of it says is whether that
  // request paid for building the index (spec 2026-12-09 §11 A1).
  let rowsRead = 0;
  // Review of round nine (R9-11): moves whenever the held vectors or their slots change (reset, hold, forget). A listing
  // from `prepare` is scored only while this is unchanged: a handler whose budget expired keeps running in the compute
  // thread, so the next request's prepare/refresh can run between an orphan's prepare and its query.
  let epoch = 0;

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

  function forget(id) {
    epoch += 1;
    const slot = slotOf.get(id);
    if (slot !== undefined) {
      slotOf.delete(id);
      freeSlots.push(slot);
    }
    odd.delete(id);
  }

  function slotFor(id) {
    let slot = slotOf.get(id);
    if (slot !== undefined) return slot;
    slot = freeSlots.length ? freeSlots.pop() : slotOf.size + freeSlots.length;
    if ((slot + 1) * dim > vecs.length) {
      const capacity = Math.max(1024, Math.ceil((slot + 1) * 1.5));
      const grown = new Float32Array(capacity * dim);
      grown.set(vecs);
      vecs = grown;
      const grownNorms = new Float64Array(capacity);
      grownNorms.set(sqrtNorms);
      sqrtNorms = grownNorms;
    }
    slotOf.set(id, slot);
    return slot;
  }

  function hold(id, vec) {
    epoch += 1;
    if (dim === 0 && vec.length > 0) dim = vec.length;
    if (vec.length === 0 || vec.length !== dim) {
      forget(id);
      odd.set(id, { vec, norm: squaredNorm(vec) });
      return;
    }
    odd.delete(id);
    const slot = slotFor(id);
    vecs.set(vec, slot * dim);
    sqrtNorms[slot] = Math.sqrt(squaredNorm(vec));
  }

  function held(id) {
    return slotOf.has(id) || odd.has(id);
  }

  function load(_db, id) {
    const row = statements.row.get(id);
    if (!row || row.embedding == null || row.embedding_sig !== sig) {
      forget(id);
      statements.drop.run(id);
      return;
    }
    rowsRead += 1;
    hold(id, blobToVec(row.embedding));
    statements.hold.run(id, row.updated_at);
  }

  /**
   * Empty, shaped for `currentSig`: `dim` is the most common vector width under it (one malformed first row must not
   * send every other vector to `odd`), and the arrays hold every such row from the start.
   */
  function reset(db = null, currentSig = null) {
    epoch += 1;
    dim = 0;
    let rowsExpected = 0;
    if (db && currentSig) {
      const widths = db.prepare(
        `SELECT length(embedding) AS bytes, COUNT(*) AS n FROM memories
         WHERE embedding IS NOT NULL AND embedding_sig = ? GROUP BY 1 ORDER BY n DESC, bytes DESC`
      ).all(currentSig);
      const common = widths.find((row) => row.bytes > 0 && row.bytes % 4 === 0);
      if (common) dim = common.bytes / 4;
      rowsExpected = widths.reduce((sum, row) => sum + row.n, 0);
    }
    vecs = new Float32Array(rowsExpected * dim);
    sqrtNorms = new Float64Array(rowsExpected);
    slotOf = new Map();
    freeSlots = [];
    odd = new Map();
  }

  /**
   * cosineSimilarity(queryVec, vector of `id`), bit for bit: the same products summed in the same order, and
   * sqrt(a)*sqrt(b) with each sqrt computed once (Math.sqrt is correctly rounded, so the stored one is the same number).
   */
  function scorer(queryVec) {
    // cosineSimilarity answers 0 for a missing vector, a length mismatch, an empty vector or a zero norm.
    const queryNorm = queryVec ? squaredNorm(queryVec) : 0;
    const sqrtQuery = Math.sqrt(queryNorm);
    const n = dim;
    const usable = Boolean(queryVec) && n > 0 && queryVec.length === n && queryNorm !== 0;
    return (id) => {
      const slot = slotOf.get(id);
      if (slot === undefined) {
        const other = odd.get(id);
        return other ? cosineWithNorms(queryVec, queryNorm, other.vec, other.norm) : 0;
      }
      const sqrtNorm = sqrtNorms[slot];
      if (!usable || sqrtNorm === 0) return 0;
      const offset = slot * n;
      let dot = 0;
      for (let i = 0; i < n; i += 1) {
        dot += queryVec[i] * vecs[offset + i];
      }
      return dot / (sqrtQuery * sqrtNorm);
    };
  }

  /**
   * Exact, with no watermark (review finding 4): every current-signature row whose updated_at differs from the one
   * held (or that is not held) is re-read. A clock step, two writes in one millisecond or a re-embed cannot hide.
   */
  function refresh(db, currentSig) {
    const version = db.prepare('PRAGMA data_version').get().data_version;
    if (currentSig === sig && version === dataVersion) return;
    try {
      refreshFrom(db, currentSig);
    } catch (error) {
      // Review of §11 A3: a refresh that failed half way must not be taken as done. Forgetting the signature makes the
      // next query rebuild from nothing.
      sig = null;
      dataVersion = null;
      throw error;
    }
    dataVersion = version;
  }

  function refreshFrom(db, currentSig) {
    if (currentSig !== sig) {
      sig = currentSig;
      reset(db, currentSig);
      db.exec('DELETE FROM temp.vector_index_held');
      sweptAt = now();
    }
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
   *
   * Spec §11 A3: one statement lists the cheap superset with each row's expiry verdict, so the pool, the walk and
   * `get` read eligibility from it -- the scan's predicate split in two, evaluated with one `now` in one snapshot, as
   * the scan's single statement does -- instead of a COUNT over the store plus a primary-key lookup per candidate.
   */
  function query(callerDb, { sig: currentSig, queryVec, scopeSql, scopeParams, k, prepared = null }) {
    // Round nine (#644 R9-11): a listing `prepare` made earlier in this request (while the embedding was in flight) is
    // scored as is; one made for another signature or scope, or before the held vectors changed (epoch), is not used.
    const usable = prepared !== null && prepared.epoch === epoch && prepared.sig === currentSig && prepared.scopeSql === scopeSql
      && prepared.scopeParams.length === scopeParams.length && prepared.scopeParams.every((value, i) => value === scopeParams[i]);
    const listing = usable ? prepared : prepare(callerDb, { sig: currentSig, scopeSql, scopeParams });
    const { ids, liveAt } = listing;
    const n = ids.length;
    const tScore = Date.now();
    // Built after every vector is held: a load in prepare may be the one that sets `dim`.
    const score = scorer(queryVec);
    const scores = new Float64Array(n);
    const live = [];
    for (let i = 0; i < n; i += 1) {
      scores[i] = score(ids[i]);
      if (liveAt[i] === 1) live.push(i);
    }
    // As before: the listing and the scoring -- of which only the scoring when the listing was made ahead.
    const cosineMs = (usable ? 0 : listing.listMs) + (Date.now() - tScore);
    const compare = (a, b) => (scores[b] - scores[a]) || (ids[a] - ids[b]);
    const topIds = selectHead(live, Math.min(k, live.length), compare).sort(compare).map((i) => ids[i]);
    let eligibleAt = null;
    const cosineScores = {
      get(id) {
        if (eligibleAt === null) eligibleAt = new Map(live.map((i) => [ids[i], i]));
        const i = eligibleAt.get(id);
        return i === undefined ? undefined : scores[i];
      }
    };
    return { cosineScores, topIds, pool: live.length, cosineMs, listMs: listing.listMs, listedAhead: usable };
  }

  /**
   * Round nine (#644 R9-11): the part of `query` that does not need the query vector, in one snapshot of this index's
   * connection -- refresh, the listing of the cheap superset with each row's expiry verdict (one `now`), and a load of
   * any listed vector not held. The prompt hook calls it while the embedding request is in flight (warm-hook spec §11
   * A2's pattern), then passes the result to `query`, which only scores; `query` without one calls it itself. The
   * compute thread runs one request at a time, but a request whose budget expired keeps running after its answer was
   * sent, so another request's prepare or refresh can come between this and the `query`: the listing carries the
   * epoch it was made at, and `query` lists again when the held vectors changed since.
   */
  function prepare(_callerDb, { sig: currentSig, scopeSql, scopeParams }) {
    const db = connect();
    db.exec('BEGIN');
    try {
      refresh(db, currentSig);
      // One `now` for the whole query: the scan is one statement, so it reads one.
      const nowMs = Number(db.prepare(`SELECT strftime('%s','now') * 1000 AS t`).get().t);
      const tList = Date.now();
      const listed = db.prepare(
        `SELECT id, (expires_at IS NULL OR expires_at > ?) AS live FROM memories WHERE ${CHEAP_ELIGIBLE} ${scopeSql}`
      ).all(nowMs, currentSig, ...scopeParams);
      const n = listed.length;
      const ids = new Array(n);
      const liveAt = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        ids[i] = listed[i].id;
        liveAt[i] = listed[i].live === 1 ? 1 : 0;
        // Inside this snapshot refresh has loaded every current-signature vector; read rather than guess.
        if (!held(ids[i])) load(db, ids[i]);
      }
      const listMs = Date.now() - tList;
      db.exec('COMMIT');
      return { sig: currentSig, scopeSql, scopeParams: [...scopeParams], ids, liveAt, listMs, epoch };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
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
    reset();
  }

  return {
    query, prepare, warm, close,
    /**
     * Review of round nine: whether a prepare ahead is worth making -- vectors are held for `currentSig`. When not (empty,
     * a failed refresh forgot the signature, or another signature), the listing would be a full rebuild, paid even when the
     * embedding then fails fast; the query builds it as before.
     */
    holds: (currentSig) => currentSig != null && currentSig === sig && slotOf.size + odd.size > 0,
    size: () => slotOf.size + odd.size, rowsRead: () => rowsRead,
    /** The slot width and how many vectors are scored apart from the slots (for tests and diagnosis). */
    shape: () => ({ dim, odd: odd.size })
  };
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
