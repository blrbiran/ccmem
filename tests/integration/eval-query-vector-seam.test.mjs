import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Design: docs/superpowers/specs/2026-11-30-retrieval-evaluation-design.md ("Replay and stages", third route). A frozen
// query vector must be replayable through the REAL retrieveMemories with no provider call and no cache write, or an
// offline evaluation cannot run at all: the cache-seeding route writes to query_embedding_cache, and a prompt whose
// vector is not in the cache would silently take the lexical path instead of the semantic one it is being judged on.
// The seam is `options.queryVec` (+ the signature it was produced under); a mismatched signature is a named refusal,
// never a silent fallback.
const root = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-seam-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = root;
// A configured provider is what makes the call take the semantic path at all; without one every prompt is `B-off`
// (see fts-or-switch.test.mjs's fixture). The endpoint is unreachable on purpose: the seam must need no provider call.
const configPath = path.join(root, 'config.json');
process.env.CCMEM_CONFIG_PATH = configPath;
writeFileSync(configPath, JSON.stringify({
  embedding: { enabled: true, provider: 'openai', openai_api_key: 'test-key', openai_base_url: 'http://127.0.0.1:1', openai_model: 'text-embedding-3-small' }
}));
test.after(() => rmSync(root, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');
const { getProvider } = await import('../../scripts/lib/embedding/provider.mjs');
const { currentEmbeddingSig } = await import('../../scripts/lib/embedding/signature.mjs');
const { loadConfig } = await import('../../scripts/lib/config.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');

const PROJECT = 'eval-seam/repo';
const config = loadConfig();
const SIG = currentEmbeddingSig(getProvider(config), config);

let db;
let ids;
test.before(() => {
  db = openDb();
  // A memory whose vector is at cosine 1.0 to [1,0,0]; a second at 0.2.
  insertMemory(db, { cwd: root, content: 'Use sqlite backup before any migration test.', type: 'fact', scope: 'project', projectKey: PROJECT, embedSync: false });
  insertMemory(db, { cwd: root, content: 'Release tagging needs a green main and a clean tree.', type: 'fact', scope: 'project', projectKey: PROJECT, embedSync: false });
  ids = db.prepare('SELECT id FROM memories ORDER BY id').all().map((row) => Number(row.id));
  db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ? WHERE id = ?').run(vecToBlob(new Float32Array([1, 0, 0])), SIG, ids[0]);
  db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ? WHERE id = ?').run(vecToBlob(new Float32Array([0.2, Math.sqrt(1 - 0.04), 0])), SIG, ids[1]);
});
test.after(() => db?.close());

test('a frozen query vector reaches the real retrieval with no provider call', async () => {
  // The configured provider points nowhere reachable; if the seam did not take the vector, the call would fall to the
  // lexical path and the scores below would be lexical, not cosine.
  const { rows, queryVec, retrievalPath } = await retrieveMemories(db, 'migration backup', PROJECT, config, {
    limit: 2, relevanceFloor: false, queryVec: new Float32Array([1, 0, 0]), queryVecSig: SIG
  });
  const cacheRows = db.prepare('SELECT COUNT(*) n FROM query_embedding_cache').get().n;
  assert.equal(cacheRows, 0, 'a replay through the seam writes no query cache row');
  assert.equal(retrievalPath, 'A');
  assert.ok(queryVec, 'the frozen vector is what the call scored against');
  assert.equal(Number(rows[0].id), ids[0]);
  assert.ok(Math.abs(rows[0].score.semantic - 1) < 1e-6, `expected cosine 1.0, got ${rows[0].score?.semantic}`);
});

test('a frozen vector under a different signature is refused by name', async () => {
  await assert.rejects(
    retrieveMemories(db, 'migration backup', PROJECT, config, {
      limit: 2, relevanceFloor: false, queryVec: new Float32Array([1, 0, 0]), queryVecSig: 'ollama:other:512'
    }),
    /E_EVAL_VECTOR_SIGNATURE/);
});

test('a queryVec without its signature is refused, so a vector is never used under an assumed model', async () => {
  await assert.rejects(
    retrieveMemories(db, 'migration backup', PROJECT, config, {
      limit: 2, relevanceFloor: false, queryVec: new Float32Array([1, 0, 0])
    }),
    /E_EVAL_VECTOR_SIGNATURE/);
});

test('without queryVec the call behaves exactly as before (provider path unchanged)', async () => {
  const { queryVec } = await retrieveMemories(db, 'migration backup', PROJECT, config, { limit: 2, relevanceFloor: false });
  assert.equal(queryVec, null, 'the unreachable provider leaves no vector, as it did before the seam');
});
