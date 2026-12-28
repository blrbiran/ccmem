import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAudit } from '../../scripts/lib/audit.mjs';
import { cmdRevert } from '../../scripts/lib/cmd/revert.mjs';
import { prepareMemory } from '../../scripts/lib/cmd/save.mjs';
import { loadConfig } from '../../scripts/lib/config.mjs';
import { contentDigest, recordRestatement, replaceTarget } from '../../scripts/lib/converge.mjs';
import { openDb } from '../../scripts/lib/db.mjs';
import { selectStableRows } from '../../scripts/lib/stable-section.mjs';
import { retrieveMemories } from '../../scripts/lib/retrieval.mjs';
import { runRetention } from '../../scripts/lib/retention.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const PROJECT = 'fixture/automatic-undo';
const OLD = 'The staging database lives on host pelican';
const NEW = 'The staging database lives on host heron';

function fixture(t, { replacementScope = 'project', expiresAt = null, decay = 'active' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-auto-undo-'));
  process.env.CCMEM_TEST_MODE = '1';
  process.env.CCMEM_DATA_ROOT = root;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }), { mode: 0o600 });
  const db = openDb();
  t.after(() => db.close());
  const now = Date.now();
  const old = Number(db.prepare(`INSERT INTO memories
    (scope, project_key, type, content, source, trust_score, decay_status, expires_at, created_at, last_touched_at, updated_at, tags)
    VALUES ('project', ?, 'fact', ?, 'auto_inferred', 0.9, ?, ?, ?, ?, ?, '[]')`).run(PROJECT, OLD, decay, expiresAt, now, now, now).lastInsertRowid);

  function replace(targetId, before, after, scope = 'project') {
    const result = replaceTarget(db, prepareMemory({
      cwd: ROOT, projectKey: PROJECT, content: after, scope, type: 'fact',
      source: scope === 'global' ? 'user_explicit' : 'auto_inferred', embedSync: false
    }), { targetId, digest: contentDigest(before) });
    assert.ok(result.inserted, JSON.stringify(result));
    return result.inserted.id;
  }
  const replacement = replace(old, OLD, NEW, replacementScope);
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, CCMEM_DATA_ROOT: root }
  });
  return { db, old, replacement, replace, cli, revert: () => cli('revert', String(old)) };
}

const stableIds = (db) => selectStableRows(db, PROJECT).map((row) => row.id);
const audit = (db, action) => db.prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id').all(action);
const snapshot = (db) => [
  db.prepare('SELECT * FROM memories ORDER BY id').all(),
  db.prepare('SELECT * FROM injection_cache ORDER BY scope').all(),
  db.prepare('SELECT * FROM audit_log ORDER BY id').all(),
  db.prepare('SELECT * FROM audit_log_targets ORDER BY audit_id, mem_id').all()
];

function assertRefused({ db, revert }, reason) {
  const before = snapshot(db);
  const out = revert();
  assert.deepEqual(snapshot(db), before, 'a refusal cannot change any row, cache, or audit');
  assert.equal(out.status, 64, out.stderr || out.stdout);
  assert.match(out.stderr, reason);
}

for (const scope of ['project', 'global']) {
  test(`undo restores A alone after a ${scope} automatic successor and retains the archived B`, async (t) => {
    const { db, old, replacement, revert } = fixture(t, { replacementScope: scope, decay: 'probation' });
    const [original] = audit(db, 'memory_replaced');
    assert.deepEqual(stableIds(db), [replacement]);
    const out = revert();
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(stableIds(db), [old], 'only A should be standing after undo');
    assert.match(out.stdout, new RegExp(`restored #m${old}.*archived #m${replacement}`));
    assert.deepEqual(db.prepare('SELECT content, status, decay_status, superseded_by FROM memories ORDER BY id').all().map((row) => [...Object.values(row)]), [
      [OLD, 'active', 'probation', null], [NEW, 'active', 'archived', null]
    ]);
    const found = await retrieveMemories(db, 'staging database host', PROJECT, loadConfig());
    assert.deepEqual(found.rows.map((row) => row.id), [old], 'archived B is not retrievable either');
    const [undo] = audit(db, 'memory_replacement_reverted');
    assert.deepEqual(JSON.parse(undo.affected_ids), [old, replacement]);
    assert.equal(JSON.parse(undo.details).original_audit_id, original.id);
    const [archived] = audit(db, 'memory_replacement_undo_archived');
    assert.deepEqual(JSON.parse(archived.affected_ids), [replacement]);
    assert.deepEqual(JSON.parse(archived.details).lifecycle, { from: { active: [replacement] }, to: 'archived' });
  });
}

test('undo does not walk past a later automatic edge and undoing that edge does not revive the original authority', (t) => {
  const f = fixture(t);
  f.replace(f.replacement, NEW, 'The staging database lives on host tern');
  assertRefused(f, /not (?:a )?(?:live|current)|later .*decision/);
  const out = f.cli('revert', String(f.replacement));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(stableIds(f.db), [f.replacement]);
  assertRefused(f, /later .*decision/);
});

test('a later explicit revert of a merge that restores B still takes precedence over undoing A to B', (t) => {
  const f = fixture(t);
  const fields = () => {
    const { updated_at, ...remaining } = f.db.prepare('SELECT * FROM memories WHERE id = ?').get(f.replacement);
    return remaining;
  };
  const beforeMerge = fields();
  const insert = f.db.prepare(`INSERT INTO memories
    (scope, project_key, type, content, source, version, parent_id, root_id, created_at, updated_at, last_touched_at)
    VALUES ('project', ?, 'fact', ?, 'cron_consolidated', ?, ?, ?, 1, 1, 1) RETURNING id`);
  const sibling = insert.get(PROJECT, 'Another source fact', 1, null, null).id;
  const merged = insert.get(PROJECT, 'Merged summary', 2, f.replacement, f.replacement).id;
  const sources = [f.replacement, sibling];
  f.db.prepare("UPDATE memories SET status = 'superseded', superseded_by = ? WHERE id IN (?, ?)").run(merged, ...sources);
  writeAudit(f.db, 'synthesis_dedup_merged', merged, { source_ids: sources, parent_id: f.replacement, version: 2 });
  const out = f.cli('revert', String(merged));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(fields(), beforeMerge, 'the later merge revert restored B to identical semantic fields');
  assertRefused(f, /later .*decision/);
  const [receipt] = audit(f.db, 'memory_reverted');
  assert.deepEqual(JSON.parse(receipt.affected_ids), [merged], 'the existing merge receipt is unchanged');
  const [sourcesRestored] = audit(f.db, 'memory_merge_sources_restored');
  assert.deepEqual(JSON.parse(sourcesRestored.affected_ids), sources);
  assert.equal(JSON.parse(sourcesRestored.details).revert_audit_id, receipt.id);
});

test('unarchive reports an automatically replaced row stays replaced, without suggesting an undo it just revoked', (t) => {
  const f = fixture(t);
  const forgotten = f.cli('forget', String(f.old));
  assert.equal(forgotten.status, 0, forgotten.stderr);
  const unarchived = f.cli('unarchive', String(f.old));
  assert.equal(unarchived.status, 0, unarchived.stderr);
  assert.match(unarchived.stdout, new RegExp(`still replaced by m${f.replacement}`));
  assert.doesNotMatch(unarchived.stdout, /ccmem revert/);
  assertRefused(f, /later .*decision/);
});

test('even a later unrelated older row sharing the successor blocks retirement of the successor', (t) => {
  const f = fixture(t);
  // Existing data can have a second inbound edge; no later audit should be needed to find it.
  f.db.prepare(`INSERT INTO memories
    (scope, project_key, type, content, source, status, superseded_by, created_at, updated_at, last_touched_at)
    VALUES ('project', ?, 'fact', 'other predecessor', 'auto_inferred', 'superseded', ?, 1, 1, 1)`).run(PROJECT, f.replacement);
  assertRefused(f, /another .*depends|more than one/);
});

for (const [name, mutate, reason] of [
  ['successor pinned', ({ db, replacement }) => db.prepare('UPDATE memories SET pinned = 1 WHERE id = ?').run(replacement), /pinned/],
  ['successor content changed', ({ db, replacement }) => db.prepare("UPDATE memories SET content = 'a new human edit' WHERE id = ?").run(replacement), /changed/],
  ['old semantic tags changed', ({ db, old }) => db.prepare("UPDATE memories SET tags = '[\"edited\"]' WHERE id = ?").run(old), /changed/],
  ['legacy automatic evidence missing', ({ db, old, replacement }) => db.prepare("UPDATE audit_log SET details = ? WHERE action = 'memory_replaced'").run(JSON.stringify({ replaced_id: old, replacement_id: replacement, by: 'converge' })), /undo evidence|cannot verify/],
  ['missing successor membership', ({ db, replacement }) => db.prepare("DELETE FROM audit_log_targets WHERE audit_id = (SELECT id FROM audit_log WHERE action = 'memory_replaced') AND mem_id = ?").run(replacement), /audit .*does not match|cannot verify/]
]) {
  test(`undo refuses without any write: ${name}`, (t) => {
    const f = fixture(t);
    mutate(f);
    assertRefused(f, reason);
  });
}

test('undo cannot restore the original after exact expiry even before maintenance', (t) => {
  const instant = Math.floor(Date.now() / 1000) * 1000 + 10_000;
  const expiry = instant + 400;
  t.mock.timers.enable({ apis: ['Date'], now: instant });
  const { db, old } = fixture(t, { expiresAt: expiry });
  t.mock.timers.tick(401);
  const before = snapshot(db);
  const result = cmdRevert(db, { id: String(old) });
  assert.deepEqual(snapshot(db), before);
  assert.equal(result.status, 'unsupported');
  assert.match(result.reason, /expired|injectable/);
});

test('forget then unarchive is a later decision even when the semantic fields match again', (t) => {
  const f = fixture(t);
  const fields = () => f.db.prepare('SELECT status, decay_status, expire_reason, expires_at, quarantined_at FROM memories WHERE id = ?').get(f.replacement);
  const before = fields();
  for (const action of ['forget', 'unarchive']) {
    const out = f.cli(action, String(f.replacement));
    assert.equal(out.status, 0, out.stderr);
  }
  assert.deepEqual(fields(), before);
  assertRefused(f, /later .*decision/);
});

test('bookkeeping, restatements and unrelated explicit decisions do not revoke undo', (t) => {
  const { db, old, replacement, revert } = fixture(t);
  db.prepare('UPDATE memories SET updated_at = 1, last_touched_at = 2, helpful_count = 3, trust_score = 0.5 WHERE id IN (?, ?)').run(old, replacement);
  assert.equal(recordRestatement(db, {
    targetId: replacement, digest: contentDigest(NEW), item: { content: NEW, type: 'fact', scope: 'project' },
    mode: 'apply', provenance: { session_id: 'observation' }
  }), null);
  writeAudit(db, 'forget', replacement + 1000, { lifecycle: { from: { active: [replacement + 1000] }, to: 'archived' } });
  const out = revert();
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(stableIds(db), [old]);
});

test('operational retention leaves both the replacement and later explicit undo evidence intact', async (t) => {
  const f = fixture(t);
  const decision = writeAudit(f.db, 'revalidation_resurrect', f.old, { user_action: 'keep' });
  const oldNoise = writeAudit(f.db, 'converge_shadow');
  writeAudit(f.db, 'converge_shadow');
  // Only operational noise should be pruned; proof must survive even when it is not the newest of its action.
  writeAudit(f.db, 'memory_replaced', 9001, { by: 'user' });
  writeAudit(f.db, 'revalidation_resurrect', 9002, { user_action: 'keep' });
  f.db.exec('UPDATE audit_log SET ts = 1');
  const result = await runRetention(f.db, loadConfig());
  assert.equal(result.audit.deleted, 1);
  assert.equal(f.db.prepare('SELECT 1 FROM audit_log WHERE id = ?').get(oldNoise), undefined);
  assert.ok(f.db.prepare('SELECT 1 FROM audit_log WHERE id = ?').get(decision));
  assert.equal(audit(f.db, 'memory_replaced').length, 2);
  assertRefused(f, /later .*decision/);
});

test('a failed scope-cache write rolls back both rows, caches and all undo receipts', (t) => {
  const { db, revert } = fixture(t, { replacementScope: 'global' });
  db.exec(`CREATE TRIGGER fail_undo_cache BEFORE UPDATE ON injection_cache
           WHEN NEW.scope = 'global' BEGIN SELECT RAISE(ABORT, 'injected cache failure'); END`);
  const before = snapshot(db);
  const out = revert();
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stderr, /injected cache failure/);
  assert.deepEqual(snapshot(db), before);
});
