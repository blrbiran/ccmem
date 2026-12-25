import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1 (MUST 1, SUGGEST 7), on a fake HOME's store.
const home = mkdtempSync(path.join(tmpdir(), 'ccmem-eval-snap-'));
const storeRoot = path.join(home, '.claude', 'ccmem');
mkdirSync(storeRoot, { recursive: true });
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = storeRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(home, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');
const { resolveCaseProject, stripSecrets } = await import('../../scripts/analysis/history-eval/snapshot.mjs');

test.before(() => {
  const db = openDb();
  for (const content of ['Memory saved in session s-9.']) {
    insertMemory(db, { cwd: home, content, type: 'fact', scope: 'project', projectKey: 'github.com/o/app', embedSync: false });
  }
  const { id } = db.prepare('SELECT id FROM memories').get();
  db.prepare("UPDATE memories SET session_id = 's-9', project_key = 'github.com/o/other' WHERE id = ?").run(id);
  db.close();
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
