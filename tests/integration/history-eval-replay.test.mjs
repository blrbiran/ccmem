import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// A replayed prompt must meet the store as it stood when it was asked: a memory written later, or already expired, or
// extracted from the prompt's own conversation would decide the comparison instead of the governance stage under test.
const base = mkdtempSync(path.join(tmpdir(), 'ccmem-history-'));
const bundleDir = path.join(base, 'bundle');
mkdirSync(bundleDir);
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = bundleDir;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(base, { recursive: true, force: true }));

// The endpoint is unreachable on purpose: a replay that called the provider would fail.
const embedding = { enabled: true, provider: 'openai', openai_api_key: 'test-key', openai_base_url: 'http://127.0.0.1:1', openai_model: 'text-embedding-3-small', openai_dim: 3 };
writeFileSync(path.join(bundleDir, 'config.json'), JSON.stringify({ embedding }));
const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');
const { getProvider } = await import('../../scripts/lib/embedding/provider.mjs');
const { currentEmbeddingSig } = await import('../../scripts/lib/embedding/signature.mjs');
const { loadConfig } = await import('../../scripts/lib/config.mjs');
const { replayArm } = await import('../../scripts/analysis/history-eval/replay.mjs');
const signature = currentEmbeddingSig(getProvider(loadConfig()), loadConfig());
writeFileSync(path.join(bundleDir, 'config.json'), JSON.stringify({ embedding, inject: { max_per_prompt: 2 }, retrieval: { calibration: { [signature]: { min_score: 0.6 } } } }));

const DAY = 86_400_000;
const frozenAt = Date.now();
const T0 = frozenAt - 60 * DAY;
const day = (n) => T0 + n * DAY;
const names = {};
const db = openDb();
const add = (name, over = {}, vector = [1, 0, 0], projectKey = 'p/one') => {
  insertMemory(db, { cwd: base, content: `note ${name} body`, type: 'fact', scope: 'project', projectKey, embedSync: false });
  const { id } = db.prepare('SELECT id FROM memories WHERE content = ?').get(`note ${name} body`);
  names[id] = name;
  const row = { created_at: day(0), updated_at: day(0), last_touched_at: day(0), embedding: vecToBlob(new Float32Array(vector)), embedding_sig: signature, ...over };
  db.prepare(`UPDATE memories SET ${Object.keys(row).map((key) => `${key} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(row), id);
  return id;
};
add('steady', { trust_score: 0.9 }, [0.9, 0.43, 0]);
const expired = add('expired', { expires_at: day(20), decay_status: 'archived' });
add('later', { created_at: day(30) });
add('own', { session_id: 'sess-own' });
add('weak', {}, [0.3, 0.95, 0]);
add('foreign', { created_at: day(40) }, [1, 0, 0], 'p/two');
db.prepare('DELETE FROM audit_log').run();
db.prepare('INSERT INTO audit_log (ts, action, affected_ids, details) VALUES (?, ?, ?, ?)').run(day(5), 'memory_expired', JSON.stringify([expired]), '{}');
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
db.close();
const { renameSync } = await import('node:fs');
renameSync(path.join(bundleDir, 'global.db'), path.join(bundleDir, 'work.db'));

const manifest = { signature, frozenAt, archiveWaitMs: 30 * DAY };
const ask = (id, at, sessionId = 'sess-x') => ({ id, askedAt: day(at), prompt: 'zzz qqq www', projectKey: 'p/one', sessionId, vector: [1, 0, 0] });
async function run(arm, cases) {
  const dataRoot = mkdtempSync(path.join(base, 'run-'));
  process.env.CCMEM_DATA_ROOT = dataRoot;
  const rows = await replayArm({ bundleDir, manifest, cases, arm, dataRoot });
  return Object.fromEntries(rows.map((row) => [row.id, row.ids.map((id) => names[id]).sort()]));
}

test('each prompt sees the store of its own moment, whatever order the cases come in', async () => {
  const seen = await run('full', [ask('late', 35, 'sess-own'), ask('mid', 25, 'sess-own'), ask('early', 10, 'sess-own')]);
  assert.deepEqual(seen, { early: ['expired', 'steady'], mid: ['steady'], late: ['later', 'steady'] });
});

test('rows of the prompt\'s own conversation free their slot, and come back for the next prompt', async () => {
  const seen = await run('full', [ask('a', 10, 'sess-own'), ask('b', 11, 'sess-other')]);
  assert.deepEqual(seen.a, ['expired', 'steady']);
  assert.ok(seen.b.includes('own'));
});

test('each arm changes only its own stage', async () => {
  const at = [ask('q', 25, 'sess-own')];
  assert.deepEqual(await run('no-aging', at), { q: ['expired', 'steady'] });
  assert.deepEqual(await run('no-floor', at), { q: ['steady', 'weak'] });
  assert.deepEqual(await run('no-merge', at), { q: ['steady'] });
  const later = [ask('q', 45, 'sess-own')];
  assert.deepEqual(await run('full', later), { q: ['later', 'steady'] });
  assert.deepEqual(await run('no-scope', later), { q: ['foreign', 'later'] });
});

test('recent ignores the prompt but not time or scope', async () => {
  assert.deepEqual(await run('recent', [ask('q', 45, 'sess-own')]), { q: ['later', 'weak'] });
});

test('the production root is refused', async () => {
  process.env.CCMEM_DATA_ROOT = path.join(process.env.HOME, '.claude', 'ccmem');
  await assert.rejects(replayArm({ bundleDir, manifest, cases: [], arm: 'full', dataRoot: process.env.CCMEM_DATA_ROOT }), { code: 'E_EVAL_DATA_ROOT' });
});
