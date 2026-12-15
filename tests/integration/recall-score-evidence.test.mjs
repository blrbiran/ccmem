import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSchema } from '../../scripts/lib/db.mjs';
import { ftsSearch, retrieveMemories } from '../../scripts/lib/retrieval.mjs';
import { currentEmbeddingSig } from '../../scripts/lib/embedding/signature.mjs';
import { getProvider } from '../../scripts/lib/embedding/provider.mjs';
import { vecToBlob } from '../../scripts/lib/embedding/cosine.mjs';

const PROJECT = 'synthetic/signals';
// Provider signature resolution consults the local store even with a frozen
// query vector. Isolate it for direct node --test as well as the suite runner.
const providerRoot = mkdtempSync(join(tmpdir(), 'ccmem-score-evidence-'));
process.env.CCMEM_DATA_ROOT = providerRoot;
test.after(() => rmSync(providerRoot, { recursive: true, force: true }));
const PROMPT = 'amber semaphore';
const config = {
  embedding: { enabled: false },
  retrieval: { weights: { fts: 1, jaccard: 0, semantic: 0.25 } }
};

function store(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  ensureSchema(db);
  const put = db.prepare(`INSERT INTO memories
    (scope, type, content, source, created_at, updated_at, last_touched_at, embedding, embedding_sig)
    VALUES ('global','fact',?,'user_explicit',1,1,?,?,?)`);
  return { db, add: (text, touched, vector = null, sig = null) => Number(put.run(text, touched, vector, sig).lastInsertRowid) };
}

const lexical = (db) => retrieveMemories(db, PROMPT, PROJECT, config, { forceLexical: true, limit: 4 });
const ftsById = (result) => Object.fromEntries(result.rows.map(row => [row.id, row.score.fts]));

test('a newer LIKE-only candidate cannot borrow a singleton FTS hit', async t => {
  const { db, add } = store(t);
  const wanted = add('amber semaphore inspection', 1);
  const likeOnly = add('amber inspection', 2);
  const result = await lexical(db);
  assert.equal(result.retrievalPath, 'B-lexical-only');
  assert.equal(result.candidates, 2);
  assert.deepEqual(result.rows.map(row => row.id), [wanted, likeOnly]);
  assert.deepEqual(ftsById(result), { [wanted]: 1, [likeOnly]: 0 });
});

test('a LIKE-only candidate has no negative BM25 credit when two real hits differ', async t => {
  const { db, add } = store(t);
  const strong = add('amber semaphore amber semaphore amber semaphore', 1);
  const weak = add('amber semaphore rack aisle shelf cart gate lamp', 2);
  const likeOnly = add('amber inspection', 3);
  const pool = ftsSearch(db, '"amber" AND "semaphore"', PROJECT, 12);
  assert.deepEqual(pool.map(row => row.id), [strong, weak]);
  assert.ok(pool[0].rank < pool[1].rank && pool[1].rank < 0);
  const result = await lexical(db);
  assert.equal(result.retrievalPath, 'B-lexical-only');
  assert.equal(result.candidates, 3);
  assert.deepEqual(ftsById(result), { [strong]: 1, [weak]: 0, [likeOnly]: 0 });
});

test('an empty FTS pool leaves valid LIKE candidates at zero FTS evidence', async t => {
  const { db, add } = store(t);
  const first = add('amber inspection', 1);
  const second = add('semaphore maintenance', 2);
  const result = await lexical(db);
  assert.equal(result.retrievalPath, 'B-lexical-only');
  assert.equal(result.candidates, 2);
  assert.deepEqual(ftsById(result), { [first]: 0, [second]: 0 });
});

const hybrid = {
  embedding: { enabled: true, provider: 'openai', openai_api_key: 'synthetic', openai_base_url: 'http://127.0.0.1:1', openai_model: 'text-embedding-3-small', openai_dim: 3 },
  retrieval: { ...config.retrieval, like_fallback: { enabled: false } }
};
const vector = new Float32Array([1, 0, 0]);
const sig = currentEmbeddingSig(getProvider(hybrid), hybrid);
const vectorOptions = { queryVec: vector, queryVecSig: sig, limit: 2 };

test('hybrid preserves independent FTS and vector evidence', async t => {
  const { db, add } = store(t);
  const lexicalHit = add('amber semaphore inspection', 1);
  const vectorHit = add('inspection protocol', 2, vecToBlob(vector), sig);
  const result = await retrieveMemories(db, PROMPT, PROJECT, hybrid, vectorOptions);
  assert.equal(result.retrievalPath, 'A');
  assert.equal(result.candidates, 2);
  assert.deepEqual(result.rows.map(row => [row.id, row.score.fused, row.score.fts, row.score.semantic]),
    [[lexicalHit, 1, 1, 0], [vectorHit, 0.25, 0, 1]]);
});

test('the OR shadow scores its own FTS pool without changing injected rows', async t => {
  const { db, add } = store(t);
  const orHit = add('amber semaphore inspection', 1);
  const vectorHit = add('inspection protocol', 2, vecToBlob(vector), sig);
  // Make the OR terms scarce under the real document-frequency limit.
  add('walnut catalog', 3);
  add('birch counters', 4);
  add('hazel inventory', 5);
  const prompt = 'amber semaphore kumquat';
  const baseline = await retrieveMemories(db, prompt, PROJECT, hybrid, vectorOptions);
  const measured = await retrieveMemories(db, prompt, PROJECT, hybrid, { ...vectorOptions, shadowOr: true });
  assert.equal(measured.retrievalPath, 'A');
  assert.deepEqual(measured.rows, baseline.rows);
  assert.deepEqual(measured.shadowOr.and_top, [vectorHit]);
  assert.deepEqual(measured.shadowOr.or_top, [orHit, vectorHit]);
});
