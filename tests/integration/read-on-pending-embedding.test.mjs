import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { assertDbUnchanged, dbBytes, frozenStore, scriptsCopy } from '../helpers/frozen-store.mjs';

/**
 * Spec 2026-12-03-read-on-pending-migration-design.md §3.2 / §6 T5: the embedding path while an additive migration is
 * pending ("frozen"). In-process, on the copy's modules (the real tree has no additive pending set), with the stub
 * extractor CCMEM_TEST_MODE gives transformers-local, wrapped to count embed calls.
 *
 * Why each case matters:
 * - `admin semantic off` lives in config_kv. If the provider's own config_kv read could not open the frozen store it
 *   returned null, and the config file's provider -- possibly a paid API -- was called against the person's choice.
 * - The query-vector cache hit, the circuit's half-open probe and the positive-feedback inference all write; on the
 *   read-only connection each would turn a working prompt into "memory off".
 */
process.env.CCMEM_TEST_MODE = '1';
const copy = scriptsCopy({ after: (fn) => test.after(fn) });
const load = (rel) => import(pathToFileURL(path.join(copy.scripts, rel)).href);
const { openDb } = await load('lib/db.mjs');
const { retrieveMemories } = await load('lib/retrieval.mjs');
const { getProvider, getProviderWithCircuit, _resetProviderCache } = await load('lib/embedding/provider.mjs');
const { transformersLocal } = await load('lib/embedding/transformers-local.mjs');
const { currentEmbeddingSig } = await load('lib/embedding/signature.mjs');
const { vecToBlob } = await load('lib/embedding/cosine.mjs');
const { handlePromptSubmit } = await load('handlers/prompt-submit.mjs');

const CONFIG = { embedding: { enabled: true, provider: 'transformers-local' } };
const SESSION = '0b6e8f2c-3d4a-4e5f-8a9b-1c2d3e4f5a6b';

let embedCalls = 0;
const originalEmbed = transformersLocal.embed;
transformersLocal.embed = async function countedEmbed(...args) {
  embedCalls += 1;
  return originalEmbed.apply(this, args);
};

function setup(t, seed = () => {}) {
  const store = frozenStore(t, { config: CONFIG });
  const previous = process.env.CCMEM_DATA_ROOT;
  process.env.CCMEM_DATA_ROOT = store.root;
  t.after(() => { process.env.CCMEM_DATA_ROOT = previous; });
  _resetProviderCache();
  embedCalls = 0;
  const writer = new DatabaseSync(path.join(store.root, 'global.db'));
  try {
    seed(writer, store);
  } finally {
    writer.close();
  }
  return store;
}

async function cacheQueryVector(db, prompt) {
  const provider = getProvider(CONFIG);
  const sig = currentEmbeddingSig(provider, CONFIG);
  await transformersLocal.load(CONFIG);
  const [vec] = await originalEmbed.call(transformersLocal, [prompt]);
  db.prepare(`INSERT INTO query_embedding_cache (prompt_hash, embedding, model, prompt_len, created_at, hit_count) VALUES (?, ?, ?, ?, ?, 1)`)
    .run(createHash('sha256').update(`${sig}\n${prompt}`).digest('hex'), vecToBlob(vec), sig, prompt.length, Date.now());
  return { sig, vec };
}

function setKv(db, key, value) {
  db.prepare(`INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)`).run(key, String(value), Date.now());
}

async function quietly(fn) {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { written.push(String(chunk)); return true; };
  try {
    return { result: await fn(), stderr: written.join('') };
  } finally {
    process.stderr.write = original;
  }
}

test('embedding switched off in config_kv stays off while frozen: no embed call (spec §6 T5)', async (t) => {
  const { root } = setup(t, (db) => setKv(db, 'embedding.enabled', 'false'));
  const before = dbBytes(root);
  const db = openDb({ readStale: true });
  try {
    assert.notEqual(db.pendingMigration, undefined, 'the store is frozen');
    await retrieveMemories(db, 'how do zebracornical deploys go', null, CONFIG);
  } finally {
    db.close();
  }
  // mutation: readConfigKv back to openDb() -> it throws on the pending store, reads null, the file's provider is called, red
  assert.equal(embedCalls, 0, 'the provider the person switched off was not called');
  assertDbUnchanged(before, dbBytes(root));
});

test('a cached query vector is used on the read-only connection without counting the hit (spec §6 T5)', async (t) => {
  const prompt = 'how do zebracornical deploys go';
  const { root } = setup(t);
  const writer = new DatabaseSync(path.join(root, 'global.db'));
  await cacheQueryVector(writer, prompt);
  writer.close();
  _resetProviderCache();
  embedCalls = 0;
  const before = dbBytes(root);
  const db = openDb({ readStale: true });
  try {
    // mutation: un-skip the hit_count UPDATE -> attempt to write a readonly database, red
    const result = await retrieveMemories(db, prompt, null, CONFIG);
    assert.equal(result.retrievalPath ?? 'A', 'A', 'the semantic path ran');
    assert.ok(result.queryVec, 'from the cached vector');
  } finally {
    db.close();
  }
  assert.equal(embedCalls, 0);
  assertDbUnchanged(before, dbBytes(root));
});

test('an open circuit past its probe interval is not probed while frozen (spec §6 T5)', (t) => {
  setup(t, (db) => {
    setKv(db, 'embedding.circuit_open_until', Date.now() - 1000);
    setKv(db, 'embedding.last_probe_at', 0);
  });
  const db = openDb({ readStale: true });
  try {
    // mutation: un-skip the half-open lastProbe write -> attempt to write a readonly database, red
    assert.deepEqual(getProviderWithCircuit(db, CONFIG), { provider: null, circuit: 'open' });
  } finally {
    db.close();
  }
});

test('an affirmative prompt with a query vector records no positive feedback while frozen (spec §6 T5, R-S5)', async (t) => {
  const prompt = 'yes exactly';
  const { root, project } = setup(t);
  const writer = new DatabaseSync(path.join(root, 'global.db'));
  const { sig, vec } = await cacheQueryVector(writer, prompt);
  // The one shape in which inferPositiveFeedback writes: an unknown feedback row whose injected memory has a vector under
  // the same signature within the cosine threshold (here: the same vector).
  const now = Date.now();
  const id = Number(writer.prepare(
    `INSERT INTO memories (scope, project_key, type, content, pinned, source, trust_score, decay_status, helpful_count,
       unhelpful_count, last_touched_at, created_at, updated_at, embedding, embedding_sig)
     VALUES ('global', NULL, 'fact', 'yes exactly is how we confirm', 0, 'user_explicit', 0.9, 'active', 0, 0, ?, ?, ?, ?, ?) RETURNING id`
  ).get(now, now, now, vecToBlob(vec), sig).id);
  writer.prepare(`INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, recorded_at) VALUES (?, 'user_prompt_submit', ?, 'unknown', ?)`)
    .run(SESSION, JSON.stringify([id]), now - 1000);
  writer.close();
  _resetProviderCache();
  const before = dbBytes(root);
  // mutation: un-skip inferPositiveFeedback -> its write throws, the hook turns memory off (MigrationRequiredError), red
  const { stderr } = await quietly(() => handlePromptSubmit({ session_id: SESSION, cwd: project, prompt, ccmem_agent: 'claude-code' }));
  assert.doesNotMatch(stderr, /readonly|read-only view failed/);
  assertDbUnchanged(before, dbBytes(root));
});
