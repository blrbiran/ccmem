import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Spec 2026-12-02 contradiction-audit-order (Revision 1). At 700 calls/week a full pass over prod's ~741k candidate
// pairs takes ~35 weeks, and the old id order checked a memory agents see every day no sooner than one nobody has
// retrieved for a year; a finished pass then started over and re-paid every pair. Now: memories injected in the last 14
// days own their pairs first; per-memory marks say which pairs were sent, so a pair is sent once -- a new memory's pairs
// are pending exactly once -- and the weekly budget, resume and per-batch failure rules are unchanged.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-audit-order-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
const configPath = path.join(dataRoot, 'config.json');
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runContradictionAudit } = await import('../../scripts/daemon/tasks/contradiction-audit.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');

const DAY = 86400000;

function writeConfig(audit = {}) {
  writeFileSync(configPath, JSON.stringify({
    embedding: { enabled: false },
    contradiction: { audit: { max_pairs_per_batch: 1, ...audit }, auto_resolve: { mode: 'off' } }
  }));
}

function reset(db) {
  for (const table of ['audit_log_targets', 'audit_log', 'injection_cache', 'contradiction_alerts', 'task_runs', 'memories', 'recent_injections']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec("DELETE FROM config_kv WHERE key LIKE 'contradiction_audit%'");
}

/** n rules with one shared embedding: every pair in a scope is a candidate, one batch (one call) per pair. */
function seed(db, n, { scope = 'global', projectKey = null } = {}) {
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const at = Date.now() - 50 * DAY + i;
    ids.push(Number(db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
         last_touched_at, created_at, updated_at, tags, embedding)
       VALUES (?, ?, 'rule', ?, 'auto_inferred', 0.5, 'active', 'active', 0, ?, ?, ?, '[]', ?)`
    ).run(scope, projectKey, `policy statement ${i}`, at, at, at, vecToBlob(new Float32Array([1, 0, 0]))).lastInsertRowid));
  }
  return ids;
}

let promptIdx = 0;
function inject(db, ids, at = Date.now()) {
  promptIdx += 1;
  db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at)
     VALUES ('s-order', ?, 'prompt_submit', ?, ?)`
  ).run(promptIdx, JSON.stringify(ids), at);
}

function pairOf(prompt) {
  return `${/"id_a":(\d+)/.exec(prompt)[1]}_${/"id_b":(\d+)/.exec(prompt)[1]}`;
}

/** A model that finds nothing (so the 30-day alert dedup never hides a pair) and records what it was sent. */
function compatibleLlm(fail = () => null) {
  const calls = [];
  const callLlm = async (prompt) => {
    const key = pairOf(prompt);
    calls.push(key);
    const error = fail(key);
    if (error) throw error;
    return JSON.stringify({ contradictions: [], compatible: [] });
  };
  return { calls, callLlm };
}

function timeout() {
  const error = new Error('claude timeout after 180000ms');
  error.timedOut = true;
  return error;
}

const task = (lease) => ({ payload: JSON.stringify({ lease_key: lease }) });
const p = (x, y) => `${Math.min(x, y)}_${Math.max(x, y)}`;

function lastRunAudit(db) {
  return JSON.parse(db.prepare("SELECT details FROM audit_log WHERE action = 'contradiction_audit_run' ORDER BY id DESC LIMIT 1").get().details);
}

test('pairs of a memory injected in the last 14 days are audited before every other pair', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const [m1, m2, m3, m4] = seed(db, 4);
  inject(db, [m3]);
  inject(db, [m1], Date.now() - 15 * DAY); // older than the window: not hot
  const llm = compatibleLlm();
  await runContradictionAudit(db, task('H1'), { callLlm: llm.callLlm });
  // mutation: put every owner in one phase (no hot phase) -> m1_m2 first, red
  assert.deepEqual(llm.calls, [p(m1, m3), p(m2, m3), p(m3, m4), p(m1, m2), p(m1, m4), p(m2, m4)]);
  const details = lastRunAudit(db);
  assert.equal(details.hot_ids, 1);
  assert.equal(details.hot_calls, 3);
  assert.equal(details.cycle_complete, true);
  db.close();
});

test('while the hot set changes week to week, every pair is still sent exactly once', async () => {
  writeConfig({ max_llm_calls_per_week: 2 });
  const db = openDb();
  reset(db);
  const m = seed(db, 6);
  const llm = compatibleLlm();
  inject(db, [m[3]]);
  await runContradictionAudit(db, task('C1'), { callLlm: llm.callLlm });
  // m4 is half done when a smaller id becomes hot and takes the lead.
  assert.deepEqual(llm.calls, [p(m[0], m[3]), p(m[1], m[3])]);
  inject(db, [m[1]]);
  let week = 2;
  while (!lastRunAudit(db).cycle_complete && week < 20) {
    await runContradictionAudit(db, task(`C${week}`), { callLlm: llm.callLlm });
    week += 1;
  }
  const all = [];
  for (let i = 0; i < m.length; i += 1) for (let j = i + 1; j < m.length; j += 1) all.push(p(m[i], m[j]));
  // mutation: mark an owner only when it finishes (no partial mark) -> m2's turn re-sends m2_m4, a duplicate, red
  // mutation: a finished owner's mark = its last partner, not the scope's max id -> later owners re-send, red
  assert.deepEqual([...llm.calls].sort(), [...all].sort());
  assert.equal(lastRunAudit(db).pairs_pending, 0);
  const before = llm.calls.length;
  await runContradictionAudit(db, task(`C${week}`), { callLlm: llm.callLlm });
  assert.equal(llm.calls.length, before, 'everything sent: the next week sends nothing');
  db.close();
});

test('a memory created after an owner finished, then injected, is audited against it in the next run', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const [m1, m2, m3] = seed(db, 3);
  inject(db, [m2]);
  const llm = compatibleLlm();
  await runContradictionAudit(db, task('N1'), { callLlm: llm.callLlm });
  llm.calls.splice(0);
  const [m4] = seed(db, 1);
  inject(db, [m4]);
  await runContradictionAudit(db, task('N2'), { callLlm: llm.callLlm });
  // The review's counterexample to the first draft ("an owner in hot_done covers all its pairs"): m2 finished before m4
  // existed, so m2's mark must not cover m4.
  // mutation: a finished owner's mark = Infinity -> nothing sent, red
  // (m2 is still hot and the smaller id, so it owns m2_m4 and goes first.)
  assert.deepEqual(llm.calls, [p(m2, m4), p(m1, m4), p(m3, m4)]);
  db.close();
});

test('a failed batch is sent once more at the start of the next run, then dropped and counted if it fails again', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const [m1, m2, m3] = seed(db, 3);
  const first = compatibleLlm((key) => (key === p(m1, m3) ? timeout() : null));
  await assert.rejects(runContradictionAudit(db, task('R1'), { callLlm: first.callLlm }), /1 of 3 batches failed/);

  const [m4] = seed(db, 1);
  const second = compatibleLlm((key) => (key === p(m1, m3) ? timeout() : null));
  await assert.rejects(runContradictionAudit(db, task('R2'), { callLlm: second.callLlm }), /1 of 4 batches failed/);
  // The marks say m1_m3 was sent, so only the retry list can bring it back (spec R1.b).
  // mutation: no retry list -> m1_m3 is never sent again, red
  assert.deepEqual(second.calls, [p(m1, m3), p(m1, m4), p(m2, m4), p(m3, m4)]);
  assert.equal(lastRunAudit(db).retry_dropped, 1);

  const third = compatibleLlm();
  await runContradictionAudit(db, task('R3'), { callLlm: third.callLlm });
  // mutation: re-queue a failed retry -> one poison pair is re-sent every week forever, red
  assert.deepEqual(third.calls, []);
  db.close();
});

test('a changed cosine threshold drops the marks: they were built for another candidate set', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const [m1, m2] = seed(db, 2);
  const llm = compatibleLlm();
  await runContradictionAudit(db, task('T1'), { callLlm: llm.callLlm });
  writeConfig({ cosine_threshold: 0.69 });
  await runContradictionAudit(db, task('T2'), { callLlm: llm.callLlm });
  // mutation: keep the marks across a threshold change -> the second run sends nothing, red
  assert.deepEqual(llm.calls, [p(m1, m2), p(m1, m2)]);
  db.close();
});

test('a memory that joins a scope with an older id is compared with that scope\'s members', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const [p1] = seed(db, 2, { scope: 'project', projectKey: 'P' });
  const [g3, g4] = seed(db, 2);
  const llm = compatibleLlm();
  await runContradictionAudit(db, task('S1'), { callLlm: llm.callLlm });
  llm.calls.splice(0);
  // promote: the project memory becomes global, keeping its (smaller) id; g3's mark already reads 4 >= p1.
  db.prepare("UPDATE memories SET scope = 'global', project_key = NULL WHERE id = ?").run(p1);
  await runContradictionAudit(db, task('S2'), { callLlm: llm.callLlm });
  // mutation: drop the entered-member rule -> g3's mark claims p1_g3 was sent, nothing is sent, red
  assert.deepEqual(llm.calls, [p(p1, g3), p(p1, g4)]);
  await runContradictionAudit(db, task('S3'), { callLlm: llm.callLlm });
  assert.equal(llm.calls.length, 2, 'once compared, the joined memory is an ordinary member');
  db.close();
});
