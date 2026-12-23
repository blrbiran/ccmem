import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1 (MUST 1), criterion 5: a replay must never run on
// the production root or on a bundle whose files changed. The pair it replays is Orca's two memory reads.
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-replay-'));
const sourceRoot = path.join(base, 'source');
mkdirSync(sourceRoot);
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = sourceRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(base, { recursive: true, force: true }));

// A configured provider makes the semantic path (and the cosine floor) apply; its endpoint is unreachable on purpose.
const embedding = { enabled: true, provider: 'openai', openai_api_key: 'test-key', openai_base_url: 'http://127.0.0.1:1', openai_model: 'text-embedding-3-small', openai_dim: 3 };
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
const PROJECT = 'github.com/o/app';
const ids = {};
const db = openDb();
const add = (name, content, vector) => {
  insertMemory(db, { cwd: base, content, type: 'fact', scope: 'project', projectKey: PROJECT, embedSync: false });
  ids[name] = Number(db.prepare('SELECT id FROM memories WHERE content = ?').get(content).id);
  db.prepare('UPDATE memories SET embedding = ?, embedding_sig = ? WHERE id = ?').run(vecToBlob(new Float32Array(vector)), SIG, ids[name]);
};
add('semantic', 'Unrelated wording but the same meaning as the question.', [1, 0, 0]);
add('lexical', 'Release tagging needs a green main before the version bump.', [0, 0, 1]);
for (let i = 0; i < 12; i += 1) add(`filler${i}`, `Filler note number ${i} about gardening ${'abcdefghijkl'[i]}${i} soil.`, [0, 1, 0]);
db.close();
const asOf = Date.now();

const bundleDir = path.join(base, 'bundle');
const built = buildSnapshot({ sourceDbPath: path.join(sourceRoot, 'global.db'), sourceConfigPath: path.join(sourceRoot, 'config.json'), bundleDir, asOf });
const manifest = () => ({
  version: 2, arms: 'orca-ranked', asOf, signature: SIG, schemaVersion: built.schemaVersion,
  files: { 'snapshot.db': sha256File(built.snapshotPath), 'config.json': sha256File(built.configPath) }
});
const cases = [{ id: 'c1', prompt: 'release tagging quokka', projectKey: PROJECT, sessionId: null, vector: [1, 0, 0] }];

const freshRoot = (name) => {
  const root = path.join(base, name);
  mkdirSync(root);
  process.env.CCMEM_DATA_ROOT = root;
  return root;
};

test('the orca pair replays every visible row in Orca order against the ranked task export', async () => {
  const [row] = await replayBundle({ bundleDir, manifest: manifest(), cases, dataRoot: freshRoot('pair-orca') });
  assert.equal(row.pathA, 'orca-run-memory-v1');
  assert.equal(row.pathB, 'orca-task-memory-v1');
  assert.equal(row.A.length, 14, 'the default bundle does not depend on the goal: every visible project row fits');
  assert.ok(row.B.length > 0 && row.B.length <= 6 && row.B.includes(ids.lexical) && !row.B.includes(ids.semantic));
  // A bundle built for a pair this code no longer has is refused, never replayed as another pair.
  for (const [i, arms] of ['fts-or', 'hook-replacement', undefined].entries()) {
    await assert.rejects(replayBundle({ bundleDir, manifest: { ...manifest(), arms }, cases, dataRoot: freshRoot(`pair-bad-${i}`) }), /E_EVAL_BUNDLE: this code replays orca-ranked/);
  }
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

test('a snapshot from a newer schema is refused by name', async () => {
  await assert.rejects(replayBundle({ bundleDir, manifest: { ...manifest(), schemaVersion: 999 }, cases, dataRoot: freshRoot('r3') }), /E_EVAL_BUNDLE: snapshot schema 999/);
});
