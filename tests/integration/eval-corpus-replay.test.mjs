import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1 (R1.1, R1.4, MUST 1), criteria 3, 4, 5. The two
// arms must differ ONLY in fts.mode (everything else is the frozen owner config), a replay must never run on the
// production root or on a bundle whose files changed, and a memory extracted from the prompt's own conversation must
// never reach the judge (it is near-trivially found by every arm and would inflate both).
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-replay-'));
const sourceRoot = path.join(base, 'source');
mkdirSync(sourceRoot);
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = sourceRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(base, { recursive: true, force: true }));

// A configured provider makes the semantic path (and the cosine floor) apply; its endpoint is unreachable on purpose.
const embedding = { enabled: true, provider: 'openai', openai_api_key: 'test-key', openai_base_url: 'http://127.0.0.1:1', openai_model: 'text-embedding-3-small' };
writeFileSync(path.join(sourceRoot, 'config.json'), JSON.stringify({ embedding }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');
const { getProvider } = await import('../../scripts/lib/embedding/provider.mjs');
const { currentEmbeddingSig } = await import('../../scripts/lib/embedding/signature.mjs');
const { loadConfig } = await import('../../scripts/lib/config.mjs');
const { buildSnapshot, sha256File } = await import('../../scripts/analysis/eval-corpus/snapshot.mjs');
const { replayBundle } = await import('../../scripts/analysis/eval-corpus/replay.mjs');

const SIG = currentEmbeddingSig(getProvider(loadConfig()), loadConfig());
// The floor is what makes AND drop a lexical-only match that OR's rescue keeps.
writeFileSync(path.join(sourceRoot, 'config.json'), JSON.stringify({ embedding, retrieval: { min_cosine_by_signature: { [SIG]: 0.6 } } }));
const PROJECT = 'github.com/o/app';
const ids = {};
const db = openDb();
const add = (name, content, vector, session = null) => {
  insertMemory(db, { cwd: base, content, type: 'fact', scope: 'project', projectKey: PROJECT, embedSync: false });
  ids[name] = Number(db.prepare('SELECT id FROM memories WHERE content = ?').get(content).id);
  db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ?, session_id = ? WHERE id = ?').run(vecToBlob(new Float32Array(vector)), SIG, session, ids[name]);
};
add('semantic', 'Unrelated wording but the same meaning as the question.', [1, 0, 0]);
add('lexical', 'Release tagging needs a green main before the version bump.', [0, 0, 1]);
add('leak', 'Checklist written while answering this very prompt about release tagging.', [0.95, 0.31, 0], 'sess-1');
for (let i = 0; i < 12; i += 1) add(`filler${i}`, `Filler note number ${i} about gardening ${'abcdefghijkl'[i]}${i} soil.`, [0, 1, 0]);
db.close();
const asOf = Date.now();

const bundleDir = path.join(base, 'bundle');
const built = buildSnapshot({ sourceDbPath: path.join(sourceRoot, 'global.db'), sourceConfigPath: path.join(sourceRoot, 'config.json'), bundleDir, asOf });
const manifest = () => ({
  version: 2, signature: SIG, schemaVersion: built.schemaVersion,
  files: { 'snapshot.db': sha256File(built.snapshotPath), 'config.json': sha256File(built.configPath) }
});
const cases = [{ id: 'c1', prompt: 'release tagging quokka', projectKey: PROJECT, sessionId: 'sess-1', vector: [1, 0, 0] }];

const freshRoot = (name) => {
  const root = path.join(base, name);
  mkdirSync(root);
  process.env.CCMEM_DATA_ROOT = root;
  return root;
};

test('B differs from A only by the mode, and the same-session row is excluded from both differences', async () => {
  const [row] = await replayBundle({ bundleDir, manifest: manifest(), cases, dataRoot: freshRoot('r1') });
  assert.equal(row.k, 6);
  assert.ok(row.A.includes(ids.semantic) && row.B.includes(ids.semantic), 'the cosine match is common to both arms');
  assert.ok(!row.A.includes(ids.lexical), 'AND drops the lexical-only row below the floor');
  assert.ok(row.B.includes(ids.lexical), "OR's rescue keeps it");
  assert.deepEqual(row.onlyB, [ids.lexical]);
  assert.deepEqual(row.onlyA, []);
  assert.deepEqual(row.excluded, [ids.leak], 'the memory saved by the prompt\'s own session is excluded');
});

test('a replay on the production root is refused by name', async () => {
  const prod = path.join(process.env.HOME, '.claude', 'ccmem');
  process.env.CCMEM_DATA_ROOT = prod;
  await assert.rejects(replayBundle({ bundleDir, manifest: manifest(), cases, dataRoot: prod }), /E_EVAL_DATA_ROOT/);
});

test('a snapshot changed after the manifest was written is refused by name', async () => {
  const frozen = manifest();
  const copyDir = path.join(base, 'bundle-copy');
  mkdirSync(copyDir);
  writeFileSync(path.join(copyDir, 'snapshot.db'), readFileSync(built.snapshotPath));
  writeFileSync(path.join(copyDir, 'config.json'), readFileSync(built.configPath));
  appendFileSync(path.join(copyDir, 'snapshot.db'), Buffer.from([0]));
  await assert.rejects(replayBundle({ bundleDir: copyDir, manifest: frozen, cases, dataRoot: freshRoot('r2') }), /E_EVAL_BUNDLE: snapshot\.db sha256/);
});

test('a snapshot from a newer schema, or vectors under another signature, are refused by name', async () => {
  await assert.rejects(replayBundle({ bundleDir, manifest: { ...manifest(), schemaVersion: 999 }, cases, dataRoot: freshRoot('r3') }), /E_EVAL_BUNDLE: snapshot schema 999/);
  await assert.rejects(replayBundle({ bundleDir, manifest: { ...manifest(), signature: 'ollama:other:7' }, cases, dataRoot: freshRoot('r4') }), /E_EVAL_VECTOR_SIGNATURE/);
});
