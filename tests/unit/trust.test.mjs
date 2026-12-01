import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.CCMEM_TEST_MODE = '1';
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-trust-'));
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { deriveTrust, getSourceInitialTrust, rederiveTrust } = await import('../../scripts/lib/trust.mjs');
const { computeTuningSuggestions } = await import('../../scripts/lib/admin/diagnose.mjs');

const db = openDb();
test.after(() => {
  db.close();
  rmSync(dataRoot, { recursive: true, force: true });
});

test('user_explicit starts above external', () => {
  assert.ok(getSourceInitialTrust('user_explicit') > getSourceInitialTrust('external'));
});

test('deriveTrust is the source base capped by the write-path tags (#570)', () => {
  assert.equal(deriveTrust({ source: 'auto_inferred', tags: '[]' }), 0.5);
  assert.equal(deriveTrust({ source: 'user_explicit', tags: ['quarantine_at_write'] }), 0.3);
  assert.equal(deriveTrust({ source: 'user_explicit', tags: '["dangerous_command"]' }), 0.6);
  assert.equal(deriveTrust({ source: 'external', tags: ['orca-correction'] }), 0.8);
  assert.equal(deriveTrust({ source: 'no_such_source', tags: null }), 0.5);
});

const OLD = Date.now() - 86400000;
function seed(source, tags, trust) {
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, tags, unhelpful_count,
                           status, decay_status, created_at, updated_at, last_touched_at)
     VALUES ('project', 'demo/trust', 'fact', ?, ?, ?, ?, 4, 'active', 'active', ?, ?, ?)`
  ).run(`trust probe ${Math.random()}`, source, trust, JSON.stringify(tags), OLD, OLD, OLD).lastInsertRowid);
}
const row = (id) => db.prepare('SELECT trust_score, updated_at FROM memories WHERE id = ?').get(id);
const auditCount = () => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'trust_rederived'").get().n;
const totalChanges = () => db.prepare('SELECT total_changes() AS n').get().n;

test('re-derivation sets every row to its derived value, never touches updated_at, and is idempotent (#570)', () => {
  const deducted = seed('auto_inferred', [], 0.2);
  const clamped = seed('auto_inferred', [], 0);
  const quarantined = seed('auto_inferred', ['quarantine_at_write'], 0.3);
  const correction = seed('external', ['orca-correction'], 0.8);

  const first = rederiveTrust(db);

  assert.equal(row(deducted).trust_score, 0.5, '{auto, 0.2} -> 0.5');
  assert.equal(row(clamped).trust_score, 0.5, '{auto, 0} -> 0.5');
  assert.equal(row(quarantined).trust_score, 0.3, 'the quarantine_at_write cap holds');
  assert.equal(row(correction).trust_score, 0.8, 'the orca-correction level holds');
  for (const id of [deducted, clamped, quarantined, correction]) {
    assert.equal(row(id).updated_at, OLD, `m${id}: updated_at drives candidate_expire -> archived and must not move`);
  }
  assert.equal(first.changed, 2);
  const audit = db.prepare("SELECT details FROM audit_log WHERE action = 'trust_rederived' ORDER BY id DESC LIMIT 1").get();
  assert.deepEqual(JSON.parse(audit.details), { count: 2, prev: { [deducted]: 0.2, [clamped]: 0 } });

  const auditsBefore = auditCount();
  const changesBefore = totalChanges();
  const second = rederiveTrust(db);
  assert.equal(second.changed, 0);
  assert.equal(totalChanges() - changesBefore, 0, 'a second run writes no row');
  assert.equal(auditCount(), auditsBefore, 'a second run writes no audit');
});

const driftSuggestion = () => computeTuningSuggestions(db).find((s) => s.key === 'trust.derived_drift');

test('diagnose trust.derived_drift is 0 after re-derivation and 1 after a hand-set trust (#570)', () => {
  rederiveTrust(db);
  assert.equal(driftSuggestion().current, 0);

  const id = seed('auto_inferred', [], 0.5);
  db.prepare('UPDATE memories SET trust_score = 0.25 WHERE id = ?').run(id);
  const after = driftSuggestion();
  assert.equal(after.current, 1, 'one live row differs from deriveTrust');
  assert.match(after.rationale, /1 live memory\(ies\) below 0\.3/);
});
