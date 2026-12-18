import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Fact supersession (spec 2026-12-02-fact-supersession-design.md, Revision 1 §R1.9 #7-13, #15). 1,198 contradiction
// alerts sat unhandled for six weeks. The weekly audit's model call now names which side replaces which; code decides
// whether that lands. Retiring a live rule wrongly drops it from every session, so each gate below must hold on its own,
// a person's ruling must outlive the alert it was made on, and shadow mode must change nothing.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-autoresolve-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
const configPath = path.join(dataRoot, 'config.json');
// The fixture clock starts 100 days back; #698's audit only checks recently written memories, so widen its window.
const BASE_CONFIG = { embedding: { enabled: false }, contradiction: { audit: { recent_days: 3650 } } };
writeFileSync(configPath, JSON.stringify(BASE_CONFIG));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { resolveContradictions, acknowledgePair, isPairSettledByPerson } = await import('../../scripts/lib/contradiction-resolve.mjs');
const { runContradictionAudit } = await import('../../scripts/daemon/tasks/contradiction-audit.mjs');
const { buildContradictionPrompt, parseContradictionAuditJson } = await import('../../scripts/lib/llm-prompts/contradiction-audit.mjs');
const { cmdRevert } = await import('../../scripts/lib/cmd/revert.mjs');
const { cmdResurrect } = await import('../../scripts/lib/cmd/resurrect.mjs');
const { cmdStats } = await import('../../scripts/lib/cmd/stats.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');

const P = 'autoresolve/repo';
const DAY = 86400000;
const APPLY = { contradiction: { auto_resolve: { mode: 'apply', max_per_run: 100 } } };
const SHADOW = { contradiction: { auto_resolve: { mode: 'shadow', max_per_run: 100 } } };

function reset(db) {
  for (const table of ['audit_log_targets', 'audit_log', 'injection_cache', 'contradiction_alerts', 'task_runs', 'memories']) {
    db.exec(`DELETE FROM ${table}`);
  }
}

let clock = Date.now() - 100 * DAY;
function mem(db, { content, type = 'rule', scope = 'project', source = 'auto_inferred', tags = [], pinned = 0, decay = 'active', vec = null }) {
  clock += DAY;
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
       last_touched_at, created_at, updated_at, tags, embedding)
     VALUES (?, ?, ?, ?, ?, 0.5, 'active', ?, ?, ?, ?, ?, ?, ?)`
  ).run(scope, scope === 'global' ? null : P, type, content, source, decay, pinned, clock, clock, clock,
    JSON.stringify(tags), vec ? vecToBlob(vec) : null).lastInsertRowid);
}

function alert(db, a, b, direction, { scope = P, detectedAt = Date.now() } = {}) {
  const evidence = direction === undefined ? { llm_reason: 'r' } : { llm_reason: 'r', direction };
  return Number(db.prepare(
    `INSERT INTO contradiction_alerts (mem_id_a, mem_id_b, scope, cosine_similarity, evidence, detected_at)
     VALUES (?, ?, ?, 0.9, ?, ?)`
  ).run(a, b, scope, JSON.stringify(evidence), detectedAt).lastInsertRowid);
}

function status(db, id) {
  return db.prepare('SELECT status FROM memories WHERE id = ?').get(id).status;
}

/** The positive control every gate fixture departs from: an older rule restated by a newer one of equal trust. */
function basePair(db, overrides = {}) {
  const older = mem(db, { content: 'never commit for the user', ...overrides.older });
  const newer = mem(db, { content: 'commit locally, never push', ...overrides.newer });
  return { older, newer };
}

test('#7 positive control: a newer restatement of equal trust and type supersedes the older row in apply', () => {
  const db = openDb();
  reset(db);
  const { older, newer } = basePair(db);
  alert(db, newer, older, 'a_replaces_b');
  const summary = resolveContradictions(db, APPLY);
  assert.equal(summary.superseded, 1);
  assert.equal(status(db, older), 'superseded');
  assert.equal(status(db, newer), 'active');
  db.close();
});

const GATES = [
  ['clock_disagrees', 'the model names the older row as the replacer', (db) => {
    const { older, newer } = basePair(db);
    alert(db, newer, older, 'b_replaces_a');
    return [older, newer];
  }],
  ['lower_trust', 'the newer row is of lower trust (inferred vs a person\'s save)', (db) => {
    const { older, newer } = basePair(db, { older: { source: 'user_explicit' } });
    alert(db, newer, older, 'a_replaces_b');
    return [older, newer];
  }],
  ['pinned', 'the older row is pinned', (db) => {
    const { older, newer } = basePair(db, { older: { pinned: 1 } });
    alert(db, newer, older, 'a_replaces_b');
    return [older, newer];
  }],
  ['orca_correction', 'the older row is an Orca correction', (db) => {
    const { older, newer } = basePair(db, { older: { tags: ['orca-correction'], source: 'user_explicit' }, newer: { source: 'user_explicit' } });
    alert(db, newer, older, 'a_replaces_b');
    return [older, newer];
  }],
  ['not_injectable', 'one side is no longer injectable', (db) => {
    const { older, newer } = basePair(db, { older: { decay: 'quarantine' } });
    alert(db, newer, older, 'a_replaces_b');
    return [older, newer];
  }],
  ['scope', 'a project row would retire a global row', (db) => {
    const { older, newer } = basePair(db, { older: { scope: 'global' } });
    alert(db, newer, older, 'a_replaces_b');
    return [older, newer];
  }],
  ['type_mismatch', 'the two rows are of different types', (db) => {
    const { older, newer } = basePair(db, { older: { type: 'fact' } });
    alert(db, newer, older, 'a_replaces_b');
    return [older, newer];
  }],
  ['episode', 'both rows are episodes', (db) => {
    const { older, newer } = basePair(db, { older: { type: 'episode' }, newer: { type: 'episode' } });
    alert(db, newer, older, 'a_replaces_b');
    return [older, newer];
  }],
  ['conflict', 'the model said conflict', (db) => {
    const { older, newer } = basePair(db);
    alert(db, newer, older, 'conflict');
    return [older, newer];
  }]
];

for (const [reason, label, seed] of GATES) {
  test(`#7 gate ${reason}: no supersede when ${label}`, () => {
    const db = openDb();
    reset(db);
    const ids = seed(db);
    // mutation: remove this one gate from gate() -> the pair is superseded (or refused under another name)
    const summary = resolveContradictions(db, APPLY);
    assert.deepEqual(summary.skipped, { [reason]: 1 });
    assert.equal(summary.superseded, 0);
    for (const id of ids) assert.equal(status(db, id), 'active');
    db.close();
  });
}

test('#7 a missing or unknown direction from the model is parsed as conflict, never as a replacer', () => {
  const raw = JSON.stringify({
    contradictions: [
      { id_a: 1, id_b: 2, reason: 'x' },
      { id_a: 3, id_b: 4, reason: 'y', direction: 'newer_wins' },
      { id_a: 5, id_b: 6, reason: 'z', direction: 'b_replaces_a' }
    ],
    compatible: []
  });
  // mutation: default the parsed direction to a replacer -> the first two read as supersessions
  assert.deepEqual(parseContradictionAuditJson(raw).contradictions.map((item) => item.direction), ['conflict', 'conflict', 'b_replaces_a']);
});

test('#8 a pair a person reverted is never sent to the model again nor re-superseded, even after its alerts are deleted', async () => {
  const db = openDb();
  reset(db);
  const vec = new Float32Array([1, 0, 0]);
  const { older, newer } = basePair(db, { older: { vec }, newer: { vec } });
  alert(db, newer, older, 'a_replaces_b');
  resolveContradictions(db, APPLY);
  assert.equal(status(db, older), 'superseded', 'precondition: the resolver applied it');
  assert.equal(cmdRevert(db, { id: `m${older}` }).status, 'restored');
  db.exec('DELETE FROM contradiction_alerts'); // the 60-day retention removes every alert of the pair

  writeFileSync(configPath, JSON.stringify({ ...BASE_CONFIG, contradiction: { ...BASE_CONFIG.contradiction, ...APPLY.contradiction } }));
  try {
    const llm = JSON.stringify({ contradictions: [{ id_a: newer, id_b: older, reason: 'again', direction: 'a_replaces_b' }], compatible: [] });
    // mutation: make isPairSettledByPerson return false -> one LLM call, a new alert, and the row superseded again
    const totals = await runContradictionAudit(db, { payload: JSON.stringify({ llm_output: llm, lease_key: 'k8' }) });
    assert.equal(totals.pairs_scanned, 1);
    assert.equal(totals.llm_calls, 0);
    alert(db, newer, older, 'a_replaces_b'); // re-detected some other way: the resolver still leaves it
    assert.deepEqual(resolveContradictions(db, APPLY).skipped, { settled_by_person: 1 });
    assert.equal(status(db, older), 'active');
  } finally {
    writeFileSync(configPath, JSON.stringify(BASE_CONFIG));
    db.close();
  }
});

test('#8 a person\'s keep_both survives alert deletion; the resolver\'s own acknowledgement is not a person\'s ruling', () => {
  const db = openDb();
  reset(db);
  const { older, newer } = basePair(db);
  const id = alert(db, newer, older, 'a_replaces_b');
  acknowledgePair(db, { alertId: id, a: newer, b: older, action: 'keep_both', by: 'contradiction_audit' });
  db.exec('DELETE FROM contradiction_alerts');
  assert.equal(isPairSettledByPerson(db, older, newer), false);
  acknowledgePair(db, { alertId: id, a: newer, b: older, action: 'keep_both', by: 'person' });
  db.exec('DELETE FROM contradiction_alerts');
  // mutation: record only memIdA in the acknowledgement audit (the pre-R1.3 shape) -> the ruling is lost
  assert.equal(isPairSettledByPerson(db, older, newer), true);
  db.close();
});

function dumpMemories(db) {
  return JSON.stringify(db.prepare('SELECT * FROM memories ORDER BY id').all().map((row) => ({ ...row, embedding: row.embedding ? Buffer.from(row.embedding).toString('hex') : null })));
}

test('#9 shadow changes no memory and no alert, and records each pair once across runs', () => {
  const db = openDb();
  reset(db);
  const { older, newer } = basePair(db);
  alert(db, newer, older, 'a_replaces_b');
  const before = dumpMemories(db);
  const alertsBefore = JSON.stringify(db.prepare('SELECT * FROM contradiction_alerts ORDER BY id').all());
  // mutation: run the apply branch in shadow -> the dump changes
  assert.equal(resolveContradictions(db, SHADOW).shadowed, 1);
  assert.equal(resolveContradictions(db, SHADOW).shadowed, 0);
  assert.equal(dumpMemories(db), before);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM contradiction_alerts ORDER BY id').all()), alertsBefore);
  // mutation: drop the shadow dedupe -> two records for one pair
  const shadows = db.prepare("SELECT details FROM audit_log WHERE action = 'contradiction_auto_resolve_shadow'").all();
  assert.equal(shadows.length, 1);
  assert.deepEqual(JSON.parse(shadows[0].details), { alert_id: Number(db.prepare('SELECT id FROM contradiction_alerts').get().id), replaced_id: older, replacement_id: newer, direction: 'a_replaces_b' });
  db.close();
});

test('#10 apply stops at max_per_run, and the next run takes the rest without a new detection', () => {
  const db = openDb();
  reset(db);
  const olds = [];
  for (let i = 0; i < 3; i += 1) {
    const { older, newer } = basePair(db);
    alert(db, newer, older, 'a_replaces_b');
    olds.push(older);
  }
  const capped = { contradiction: { auto_resolve: { mode: 'apply', max_per_run: 2 } } };
  // mutation: remove the cap -> 3 superseded in the first run
  const first = resolveContradictions(db, capped);
  assert.deepEqual([first.superseded, first.capped], [2, 1]);
  assert.equal(olds.filter((id) => status(db, id) === 'superseded').length, 2);
  // mutation: scan only alerts detected in this run -> the third waits for the 30-day window
  assert.equal(resolveContradictions(db, capped).superseded, 1);
  assert.equal(olds.filter((id) => status(db, id) === 'superseded').length, 3);
  db.close();
});

test('#11 pending counts one per live pair: a duplicate alert and a dead-side alert are not more to decide', async () => {
  const db = openDb();
  reset(db);
  const { older, newer } = basePair(db);
  alert(db, newer, older, undefined, { detectedAt: Date.now() - 40 * DAY });
  alert(db, older, newer, undefined);
  const dead = mem(db, { content: 'gone' });
  db.prepare("UPDATE memories SET status = 'superseded' WHERE id = ?").run(dead);
  alert(db, newer, dead, undefined);
  // mutation: revert the stats query to `acknowledged_at IS NULL` only -> 3
  const result = await cmdStats(db, {});
  assert.equal(result.security.contradictions_pending, 1);
  db.close();
});

test('#12 #13 keep_a in resurrect supersedes the loser (revertible) and acknowledges every alert of the pair in its own orientation', async () => {
  const db = openDb();
  reset(db);
  const winner = mem(db, { content: 'use pnpm', scope: 'global' });
  const loser = mem(db, { content: 'use npm', scope: 'global' });
  const reversed = alert(db, loser, winner, undefined, { scope: 'global', detectedAt: Date.now() - 40 * DAY });
  const decided = alert(db, winner, loser, undefined, { scope: 'global' });
  const result = await cmdResurrect(db, { contradictions: true, decide: () => 'a', limit: 5 });
  assert.deepEqual(result.items.map((item) => [item.id, item.action]), [[decided, 'keep_a']], 'one item per pair');
  // mutation: restore the decay_status='archived' write -> the loser stays active, archived, with no pointer
  assert.deepEqual({ ...db.prepare('SELECT status, superseded_by FROM memories WHERE id = ?').get(loser) }, { status: 'superseded', superseded_by: winner });
  const acks = Object.fromEntries(db.prepare('SELECT id, acknowledged_action FROM contradiction_alerts').all().map((row) => [row.id, row.acknowledged_action]));
  // mutation: acknowledge every alert with the decided alert's action -> the reversed duplicate says keep_a (keeps the loser)
  assert.deepEqual(acks, { [decided]: 'keep_a', [reversed]: 'keep_b' });
  assert.equal(cmdRevert(db, { id: `m${loser}` }).status, 'restored');
  assert.equal(status(db, loser), 'active');
  db.close();
});

test('#15 the audit prompt carries the whole statement and both dates, and the direction lands in the alert evidence', async () => {
  const long = `${'Deploy policy detail. '.repeat(30)}END-MARKER`;
  const prompt = buildContradictionPrompt([{
    a: { id: 1, content: long, type: 'rule', trust_score: 0.5, created_at: Date.UTC(2026, 9, 17) },
    b: { id: 2, content: 'short', type: 'rule', trust_score: 0.5, created_at: Date.UTC(2026, 10, 29) },
    cosine: 0.9
  }]);
  // mutation: slice content back to 200 characters -> END-MARKER is cut
  assert.ok(long.length > 600 && prompt.includes('END-MARKER'));
  assert.ok(prompt.includes('"created_a":"2026-10-17"') && prompt.includes('"created_b":"2026-11-29"'));

  const db = openDb();
  reset(db);
  const vec = new Float32Array([0, 1, 0]);
  const { older, newer } = basePair(db, { older: { vec }, newer: { vec } });
  const llm = JSON.stringify({ contradictions: [{ id_a: newer, id_b: older, reason: 'restated', direction: 'a_replaces_b' }], compatible: [] });
  const totals = await runContradictionAudit(db, { payload: JSON.stringify({ llm_output: llm, lease_key: 'k15' }) });
  assert.equal(totals.llm_calls, 1);
  const evidence = JSON.parse(db.prepare('SELECT evidence FROM contradiction_alerts').get().evidence);
  assert.deepEqual(evidence, { llm_reason: 'restated', direction: 'a_replaces_b' });
  // The default mode is shadow: the same run records the decision and retires nothing.
  assert.equal(totals.auto_resolve.mode, 'shadow');
  assert.equal(totals.auto_resolve.shadowed, 1);
  assert.equal(status(db, older), 'active');
  db.close();
});
