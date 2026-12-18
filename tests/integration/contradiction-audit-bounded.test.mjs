import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// #698: the weekly audit compared every pair above 0.7 cosine (prod 2026-12-13: ~790k candidate pairs over ~20k
// memories, 700 calls and ~3.6 h a week, ~750k pairs still pending, 2,735 alerts nobody acknowledged). It is now a
// bounded backstop: only memories written in the last `recent_days` own pairs, each with its `neighbours_per_memory`
// nearest at or above the threshold, closest first, within the weekly call budget.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-audit-bounded-'));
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
  for (const table of ['audit_log_targets', 'audit_log', 'injection_cache', 'contradiction_alerts', 'task_runs', 'memories']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec("DELETE FROM config_kv WHERE key LIKE 'contradiction_audit%'");
}

function insert(db, { ageDays, vec, scope = 'global', projectKey = null }) {
  const at = Date.now() - ageDays * DAY;
  return Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
       last_touched_at, created_at, updated_at, tags, embedding)
     VALUES (?, ?, 'rule', 'policy statement', 'auto_inferred', 0.5, 'active', 'active', 0, ?, ?, ?, '[]', ?)`
  ).run(scope, projectKey, at, at, at, vecToBlob(new Float32Array(vec))).lastInsertRowid);
}

function compatibleLlm() {
  const calls = [];
  const callLlm = async (prompt) => {
    calls.push(`${/"id_a":(\d+)/.exec(prompt)[1]}_${/"id_b":(\d+)/.exec(prompt)[1]}`);
    return JSON.stringify({ contradictions: [], compatible: [] });
  };
  return { calls, callLlm };
}

const task = (lease) => ({ payload: JSON.stringify({ lease_key: lease }) });
const p = (x, y) => `${Math.min(x, y)}_${Math.max(x, y)}`;

test('only a memory written in the last recent_days owns pairs: two old memories are never compared', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const old1 = insert(db, { ageDays: 50, vec: [1, 0, 0] });
  const old2 = insert(db, { ageDays: 40, vec: [1, 0, 0] });
  const fresh = insert(db, { ageDays: 1, vec: [1, 0, 0] });
  const llm = compatibleLlm();
  await runContradictionAudit(db, task('B1'), { callLlm: llm.callLlm });
  // mutation: make every memory an owner (drop the created_at >= recentSince filter) -> old1_old2 is sent too, red
  assert.deepEqual(llm.calls.sort(), [p(old1, fresh), p(old2, fresh)].sort());
  db.close();
});

test('an owner is paired with its k nearest neighbours only, the closest first', async () => {
  writeConfig({ neighbours_per_memory: 2, cosine_threshold: 0.5 });
  const db = openDb();
  reset(db);
  const near = insert(db, { ageDays: 30, vec: [1, 0.1, 0] });
  const nearer = insert(db, { ageDays: 30, vec: [1, 0.01, 0] });
  const far = insert(db, { ageDays: 30, vec: [1, 0.6, 0] });
  insert(db, { ageDays: 30, vec: [0, 1, 0] }); // below the threshold
  const owner = insert(db, { ageDays: 0, vec: [1, 0, 0] });
  const llm = compatibleLlm();
  await runContradictionAudit(db, task('B2'), { callLlm: llm.callLlm });
  // mutation: ignore neighbours_per_memory (k = Infinity) -> `far` is sent as a third pair, red
  // mutation: sort candidates ascending by cosine -> near before nearer, red
  assert.deepEqual(llm.calls, [p(nearer, owner), p(near, owner)]);
  assert.ok(!llm.calls.includes(p(far, owner)));
  db.close();
});

test('the budget takes the closest pairs across scopes, and batches never mix scopes', async () => {
  writeConfig({ max_llm_calls_per_week: 2, cosine_threshold: 0.5 });
  const db = openDb();
  reset(db);
  const g1 = insert(db, { ageDays: 30, vec: [1, 0.5, 0] });
  const g2 = insert(db, { ageDays: 0, vec: [1, 0, 0] });
  const p1 = insert(db, { ageDays: 30, vec: [1, 0.01, 0], scope: 'project', projectKey: 'demo/a' });
  const p2 = insert(db, { ageDays: 0, vec: [1, 0, 0], scope: 'project', projectKey: 'demo/a' });
  const q1 = insert(db, { ageDays: 30, vec: [1, 0.05, 0], scope: 'project', projectKey: 'demo/b' });
  const q2 = insert(db, { ageDays: 0, vec: [1, 0, 0], scope: 'project', projectKey: 'demo/b' });
  const llm = compatibleLlm();
  await runContradictionAudit(db, task('B3'), { callLlm: llm.callLlm });
  // The global pair is the farthest of the three, so the two-call budget goes to the project pairs.
  // mutation: fill the budget in scope order (global first) -> g1_g2 is sent, red
  assert.deepEqual(llm.calls, [p(p1, p2), p(q1, q2)]);
  const run = JSON.parse(db.prepare("SELECT details FROM audit_log WHERE action = 'contradiction_audit_run' ORDER BY id DESC LIMIT 1").get().details);
  assert.equal(run.pairs_pending, 1);
  assert.equal(run.stopped, 'budget');
  assert.ok(!llm.calls.includes(p(g1, g2)));
  db.close();
});
