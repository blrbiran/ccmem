import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Fact supersession (spec 2026-12-02-fact-supersession-design.md, Revision 1 §R1.9 #1-6, #14). Two facts that
// disagree used to coexist because nothing retired the loser in a way the rest of the system honours and a person can
// undo. supersedeMemory is the one writer; revert is its undo. Isolated store, embedding off.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-supersede-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { supersedeMemory } = await import('../../scripts/lib/supersede.mjs');
const { cmdRevert } = await import('../../scripts/lib/cmd/revert.mjs');
const { retrieveMemories } = await import('../../scripts/lib/retrieval.mjs');
const { selectStableRows } = await import('../../scripts/lib/stable-section.mjs');
const { rebuildInjectionCache } = await import('../../scripts/lib/injection-cache.mjs');
const { loadConfig } = await import('../../scripts/lib/config.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const P1 = 'supersede/one';
const P2 = 'supersede/two';

function reset(db) {
  for (const table of ['audit_log_targets', 'audit_log', 'injection_cache', 'memories']) db.exec(`DELETE FROM ${table}`);
}

function insert(db, { content, scope = 'project', projectKey = P1, type = 'fact', status = 'active' }) {
  const now = Date.now();
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status,
       last_touched_at, created_at, updated_at, tags)
     VALUES (?, ?, ?, ?, 'user_explicit', 0.9, ?, 'active', ?, ?, ?, '[]')`
  ).run(scope, scope === 'global' ? null : projectKey, type, content, status, now, now, now).lastInsertRowid);
}

function cacheIds(db, scope) {
  return JSON.parse(db.prepare('SELECT member_ids FROM injection_cache WHERE scope = ?').get(scope)?.member_ids ?? '[]');
}

function audits(db, action) {
  return db.prepare('SELECT affected_ids, details FROM audit_log WHERE action = ? ORDER BY id').all(action);
}

test('#1 a superseded fact leaves the stable section and retrieval returns its replacement instead', async () => {
  const db = openDb();
  reset(db);
  const a = insert(db, { content: 'The staging database lives on host pelican' });
  const b = insert(db, { content: 'The staging database moved to host heron' });
  rebuildInjectionCache(db, P1);
  assert.ok(cacheIds(db, `project:${P1}`).includes(a), 'precondition: A is in the stable section');

  supersedeMemory(db, { oldId: a, newId: b, by: 'user' });

  // mutation: drop the status write in supersedeInTxn -> A stays injectable and retrievable
  assert.ok(!cacheIds(db, `project:${P1}`).includes(a));
  assert.ok(cacheIds(db, `project:${P1}`).includes(b));
  const result = await retrieveMemories(db, 'staging database host', P1, loadConfig());
  const ids = result.rows.map((row) => Number(row.id));
  assert.ok(ids.includes(b), `replacement retrieved: ${ids}`);
  assert.ok(!ids.includes(a), `superseded row not retrieved: ${ids}`);
  assert.deepEqual({ ...db.prepare('SELECT status, superseded_by FROM memories WHERE id = ?').get(a) }, { status: 'superseded', superseded_by: b });
  db.close();
});

test('#2 superseding a row that is no longer active writes nothing', () => {
  const db = openDb();
  reset(db);
  const a = insert(db, { content: 'old fact', status: 'superseded' });
  const b = insert(db, { content: 'new fact' });
  // mutation: drop `AND status = 'active'` from the guarded UPDATE -> the dead row is re-pointed and audited
  assert.throws(() => supersedeMemory(db, { oldId: a, newId: b, by: 'user' }), { code: 'CCMEM_REPLACES_REFUSED' });
  assert.equal(audits(db, 'memory_replaced').length, 0);
  assert.equal(db.prepare('SELECT superseded_by FROM memories WHERE id = ?').get(a).superseded_by, null);
  assert.equal(db.prepare('SELECT status FROM memories WHERE id = ?').get(b).status, 'active');
  db.close();
});

test('#3 one project cannot retire another project\'s row, nor a global one; a global row may retire a project row', () => {
  const db = openDb();
  reset(db);
  const p1 = insert(db, { content: 'p1 fact' });
  const p2 = insert(db, { content: 'p2 fact', projectKey: P2 });
  const g = insert(db, { content: 'global fact', scope: 'global' });
  // mutation: delete the scope check -> these two succeed
  assert.throws(() => supersedeMemory(db, { oldId: p1, newId: p2, by: 'user' }), { code: 'CCMEM_REPLACES_REFUSED', exitCode: 64 });
  assert.throws(() => supersedeMemory(db, { oldId: g, newId: p1, by: 'user' }), { code: 'CCMEM_REPLACES_REFUSED' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get().n, 3);
  supersedeMemory(db, { oldId: p2, newId: g, by: 'user' });
  assert.equal(db.prepare('SELECT status FROM memories WHERE id = ?').get(p2).status, 'superseded');
  db.close();
});

test('#4 the status write and its audit are one transaction: a failing audit write leaves the old row active', () => {
  const db = openDb();
  reset(db);
  const a = insert(db, { content: 'old fact' });
  const b = insert(db, { content: 'new fact' });
  db.exec(`CREATE TEMP TRIGGER fail_replaced_audit BEFORE INSERT ON audit_log
           WHEN NEW.action = 'memory_replaced' BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END`);
  try {
    // mutation: drop the BEGIN/ROLLBACK around supersedeInTxn -> A stays superseded with no audit naming it
    assert.throws(() => supersedeMemory(db, { oldId: a, newId: b, by: 'user' }), /injected audit failure/);
    assert.equal(db.prepare('SELECT status FROM memories WHERE id = ?').get(a).status, 'active');
  } finally {
    db.exec('DROP TRIGGER fail_replaced_audit');
  }
  db.close();
});

test('#5 revert brings a replaced fact back into the stable section and leaves the replacement live', () => {
  const db = openDb();
  reset(db);
  const a = insert(db, { content: 'Release notes go to the wiki' });
  const b = insert(db, { content: 'Release notes go to the changelog' });
  supersedeMemory(db, { oldId: a, newId: b, by: 'user' });
  assert.ok(!selectStableRows(db, P1).some((row) => Number(row.id) === a), 'precondition: A left the stable section');

  const result = cmdRevert(db, { id: `m${a}` });
  assert.equal(result.status, 'restored');
  assert.equal(result.replacementId, b);
  // mutation: skip rebuildInjectionCache in the replacement branch -> the stable section still lacks A
  assert.ok(selectStableRows(db, P1).some((row) => Number(row.id) === a));
  assert.equal(db.prepare('SELECT status FROM memories WHERE id = ?').get(b).status, 'active');
  const [audit] = audits(db, 'memory_replacement_reverted');
  assert.deepEqual(JSON.parse(audit.details), { replaced_id: a, replacement_id: b });
  assert.deepEqual(JSON.parse(audit.affected_ids), [a, b]);
  db.close();
});

test('#6 a merge source (superseded with no replacement audit) is not restored by the replacement branch', () => {
  const db = openDb();
  reset(db);
  const merged = insert(db, { content: 'merged version' });
  const source = insert(db, { content: 'merge source' });
  db.prepare("UPDATE memories SET status = 'superseded', superseded_by = ? WHERE id = ?").run(merged, source);
  // mutation: drop the audit-match check -> the source is restored behind the merge's back
  const result = cmdRevert(db, { id: `m${source}` });
  assert.equal(result.status, 'unsupported');
  assert.match(result.reason, /replacement audit/);
  assert.equal(db.prepare('SELECT status FROM memories WHERE id = ?').get(source).status, 'superseded');
  db.close();
});

function cli(cwd, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CCMEM_TEST_MODE: '1', CCMEM_DATA_ROOT: dataRoot }
  });
}

test('unarchive still suggests revert for a manually replaced row', (t) => {
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  const old = insert(db, { content: 'Manual predecessor' });
  const replacement = insert(db, { content: 'Manual replacement' });
  supersedeMemory(db, { oldId: old, newId: replacement, by: 'user' });
  const forgotten = cli(ROOT, 'forget', String(old));
  assert.equal(forgotten.status, 0, forgotten.stderr);
  const unarchived = cli(ROOT, 'unarchive', String(old));
  assert.equal(unarchived.status, 0, unarchived.stderr);
  assert.match(unarchived.stdout, new RegExp(`still replaced by m${replacement}: ccmem revert ${old}`));
});

test('#14 save --replaces across projects is refused before anything is written', () => {
  const db = openDb();
  reset(db);
  const other = insert(db, { content: 'a fact of some other project', projectKey: 'not/this/repo' });
  const before = db.prepare('SELECT COUNT(*) AS n FROM memories').get().n;
  db.close();
  // mutation: remove the pre-insert scope check -> the new row is inserted, then the supersede is refused (orphan row)
  const out = cli(ROOT, 'save', 'A replacement written from this repo', '--replaces', `m${other}`);
  assert.equal(out.status, 64, out.stderr);
  assert.match(out.stderr, /may not replace a project memory of not\/this\/repo/);
  const check = openDb();
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM memories').get().n, before);
  assert.equal(check.prepare('SELECT status FROM memories WHERE id = ?').get(other).status, 'active');
  check.close();
});

test('#16 export and list leave a superseded row out, so an export -> import round trip cannot revive it', async () => {
  const { cmdExport } = await import('../../scripts/lib/cmd/export.mjs');
  const { cmdList } = await import('../../scripts/lib/cmd/list.mjs');
  const db = openDb();
  reset(db);
  const a = insert(db, { content: 'CI runs on Jenkins' });
  const b = insert(db, { content: 'CI runs on GitHub Actions' });
  supersedeMemory(db, { oldId: a, newId: b, by: 'user' });
  // mutation: remove the `status = 'active'` filter from export / from list -> A is exported / listed
  assert.deepEqual(cmdExport(db).memories.map((row) => Number(row.id)), [b]);
  assert.deepEqual((await cmdList(db, { cwd: ROOT, scope: 'all' })).rows.map((row) => Number(row.id)), [b]);
  db.close();
});
