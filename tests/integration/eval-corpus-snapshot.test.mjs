import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md §2 + Revision 1 (MUST 1, SUGGEST 4, 6, 7, 13), criterion 1.
// The source is the owner's whole memory store: building a bundle must leave it byte-identical, and everything the
// bundle needs to change (expired rows) is changed on the copy. The source here is a fake HOME's store.
const home = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-snap-'));
const storeRoot = path.join(home, '.claude', 'ccmem');
mkdirSync(storeRoot, { recursive: true });
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = storeRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(home, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { buildSnapshot, resolveCaseProject, sha256File, stripSecrets } = await import('../../scripts/analysis/eval-corpus/snapshot.mjs');

const ASOF = Date.parse('2026-12-01T00:00:00Z');
let ids;
test.before(() => {
  const db = openDb();
  for (const content of ['Live memory about the release flow.', 'Expired memory about last week.', 'Memory saved in session s-9.']) {
    insertMemory(db, { cwd: home, content, type: 'fact', scope: 'project', projectKey: 'github.com/o/app', embedSync: false });
  }
  ids = db.prepare('SELECT id FROM memories ORDER BY id').all().map((row) => Number(row.id));
  db.prepare('UPDATE memories SET expires_at = ? WHERE id = ?').run(ASOF - 1000, ids[1]);
  db.prepare("UPDATE memories SET session_id = 's-9', project_key = 'github.com/o/other' WHERE id = ?").run(ids[2]);
  db.close();
  writeFileSync(path.join(storeRoot, 'config.json'), JSON.stringify({ embedding: { provider: 'ollama', openai_api_key: 'sk-not-a-real-key-000000', ollama_model: 'bge-m3' } }));
});

// Production shape: the daemon and hooks hold the store open, so a -wal with un-checkpointed pages exists while the
// snapshot is taken. Both files must come out byte-identical (and the copy must still see the WAL-only row).
const walOf = (file) => (existsSync(`${file}-wal`) ? sha256File(`${file}-wal`) : null);

test('building a snapshot leaves the source byte-identical and changes only the copy', () => {
  const source = path.join(storeRoot, 'global.db');
  const writer = openDb();
  writer.exec('PRAGMA wal_autocheckpoint = 0');
  writer.prepare("UPDATE memories SET tags = 'wal-only' WHERE id = ?").run(ids[0]);
  test.after(() => writer.close());
  const before = { sha: sha256File(source), wal: walOf(source) };
  assert.ok(before.wal, 'the fixture has a live WAL, as production does');
  const bundleDir = path.join(home, 'eval', 'b1');
  const built = buildSnapshot({ sourceDbPath: source, sourceConfigPath: path.join(storeRoot, 'config.json'), bundleDir, asOf: ASOF });
  assert.deepEqual({ sha: sha256File(source), wal: walOf(source) }, before, 'the source store must not be written');
  assert.equal(built.expiredDropped, 1);
  const copy = new DatabaseSync(built.snapshotPath, { readOnly: true });
  const copied = copy.prepare('SELECT id FROM memories ORDER BY id').all().map((row) => Number(row.id));
  assert.equal(copy.prepare('SELECT tags FROM memories WHERE id = ?').get(ids[0]).tags, 'wal-only', 'the copy is WAL-aware');
  copy.close();
  assert.deepEqual(copied, [ids[0], ids[2]], 'the expired row is gone from the copy');
  const src = new DatabaseSync(source, { readOnly: true });
  assert.equal(src.prepare('SELECT COUNT(*) n FROM memories').get().n, 3, 'and still in the source');
  src.close();
  // Rule 13 / Orca Rule 17: the bundle holds the owner's memories and prompts.
  assert.equal(statSync(bundleDir).mode & 0o777, 0o700);
  assert.equal(statSync(built.snapshotPath).mode & 0o777, 0o600);
  assert.equal(statSync(built.configPath).mode & 0o777, 0o600);
  const frozen = JSON.parse(readFileSync(built.configPath, 'utf8'));
  assert.equal(frozen.embedding.provider, 'ollama');
  assert.equal('openai_api_key' in frozen.embedding, false, 'no credential enters a bundle');
  assert.match(String(built.schemaVersion), /^\d+$/);
});

test('a second build into the same bundle is refused: a changed snapshot is a new bundle', () => {
  const bundleDir = path.join(home, 'eval', 'b2');
  const args = { sourceDbPath: path.join(storeRoot, 'global.db'), sourceConfigPath: path.join(storeRoot, 'config.json'), bundleDir, asOf: ASOF };
  buildSnapshot(args);
  assert.throws(() => buildSnapshot(args), /E_EVAL_BUNDLE/);
});

test('stripSecrets removes credential keys at any depth', () => {
  assert.deepEqual(stripSecrets({ a: { api_key: 1, b: [{ token: 2, c: 3 }] }, password: 4 }), { a: { b: [{ c: 3 }] } });
});

test("a case's project is its session's memories' project first, then its cwd, else none", () => {
  const db = new DatabaseSync(path.join(storeRoot, 'global.db'), { readOnly: true });
  try {
    assert.deepEqual(resolveCaseProject(db, { sessionId: 's-9', cwd: home }, { resolve: () => 'from-cwd' }), { projectKey: 'github.com/o/other', projectKeySource: 'session-memories' });
    assert.deepEqual(resolveCaseProject(db, { sessionId: 's-none', cwd: home }, { resolve: () => 'from-cwd' }), { projectKey: 'from-cwd', projectKeySource: 'cwd' });
    assert.equal(resolveCaseProject(db, { sessionId: 's-none', cwd: path.join(home, 'gone') }, { resolve: () => 'from-cwd' }), null);
  } finally {
    db.close();
  }
});
