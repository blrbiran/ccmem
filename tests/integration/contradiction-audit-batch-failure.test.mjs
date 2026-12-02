import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// W48 (2026-11-29/30): the weekly contradiction audit ran 953 good batches (~$88), then one call timed out and the whole
// task failed -- so the fact-supersession resolver that runs after the LLM pass never ran (0 shadow decisions), and each
// of four retries started from zero, paying for the same batches again. At ~209k candidate pairs a full pass is ~7,000
// calls, more than a week's run can or should spend. So: a failed batch is skipped and counted, the resolver runs over
// whatever alerts exist, the failure is visible, a run spends at most a per-week call budget, and the next run (retry or
// next week) continues where the last stopped instead of re-paying finished batches.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-audit-batchfail-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
const configPath = path.join(dataRoot, 'config.json');
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runContradictionAudit } = await import('../../scripts/daemon/tasks/contradiction-audit.mjs');
const { cmdAdminCron } = await import('../../scripts/lib/admin/cron.mjs');
const { vecToBlob } = await import('../../scripts/lib/embedding/cosine.mjs');

const DAY = 86400000;

function writeConfig(audit = {}) {
  writeFileSync(configPath, JSON.stringify({
    embedding: { enabled: false },
    contradiction: { audit: { max_pairs_per_batch: 1, ...audit }, auto_resolve: { mode: 'shadow', max_per_run: 100 } }
  }));
}

function reset(db) {
  for (const table of ['audit_log_targets', 'audit_log', 'injection_cache', 'contradiction_alerts', 'task_runs', 'memories']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec("DELETE FROM config_kv WHERE key LIKE 'contradiction_audit%'");
}

/** n global rules with one shared embedding: every pair is a candidate, one batch per pair (max_pairs_per_batch 1). */
function seed(db, n) {
  const ids = [];
  const base = Date.now() - 50 * DAY;
  for (let i = 0; i < n; i += 1) {
    const at = base + i * DAY;
    ids.push(Number(db.prepare(
      `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
         last_touched_at, created_at, updated_at, tags, embedding)
       VALUES ('global', NULL, 'rule', ?, 'auto_inferred', 0.5, 'active', 'active', 0, ?, ?, ?, '[]', ?)`
    ).run(`policy statement ${i}`, at, at, at, vecToBlob(new Float32Array([1, 0, 0]))).lastInsertRowid));
  }
  return ids;
}

function pairOf(prompt) {
  const a = Number(/"id_a":(\d+)/.exec(prompt)[1]);
  const b = Number(/"id_b":(\d+)/.exec(prompt)[1]);
  return `${a}_${b}`;
}

/** A fake model: every pair is a contradiction whose newer side (b) replaces a; `fail` maps a pair key to an error. */
function fakeLlm(fail = () => null) {
  const calls = [];
  const callLlm = async (prompt) => {
    const key = pairOf(prompt);
    calls.push(key);
    const error = fail(key);
    if (error) throw error;
    const [a, b] = key.split('_').map(Number);
    return JSON.stringify({ contradictions: [{ id_a: a, id_b: b, reason: 'restated', direction: 'b_replaces_a' }], compatible: [] });
  };
  return { calls, callLlm };
}

function timeout() {
  const error = new Error('claude timeout after 180000ms');
  error.timedOut = true;
  return error;
}

function backendDown() {
  const error = new Error('spawn claude ENOENT');
  error.backendUnavailable = { backend: 'claude' };
  return error;
}

function lastRunAudit(db) {
  return JSON.parse(db.prepare("SELECT details FROM audit_log WHERE action = 'contradiction_audit_run' ORDER BY id DESC LIMIT 1").get().details);
}

function alertPairs(db) {
  return db.prepare('SELECT mem_id_a, mem_id_b FROM contradiction_alerts ORDER BY id').all().map((row) => `${row.mem_id_a}_${row.mem_id_b}`);
}

const task = (lease) => ({ payload: JSON.stringify({ lease_key: lease }) });

test('a timed-out batch is skipped: the other batches keep their alerts, the resolver still runs, and the run fails loudly', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const [m1, m2, m3] = seed(db, 3);
  const llm = fakeLlm((key) => (key === `${m1}_${m3}` ? timeout() : null));

  // mutation: drop the per-batch catch -> the run throws the raw timeout at batch 2 and batch 3 is never sent
  await assert.rejects(runContradictionAudit(db, task('W-a'), { callLlm: llm.callLlm }), /1 of 3 batches failed/);
  assert.deepEqual(llm.calls, [`${m1}_${m2}`, `${m1}_${m3}`, `${m2}_${m3}`]);
  assert.deepEqual(alertPairs(db), [`${m1}_${m2}`, `${m2}_${m3}`]);

  const details = lastRunAudit(db);
  // mutation: run the resolver only when every batch succeeded -> no auto_resolve in the run record, no shadow decisions
  assert.equal(details.auto_resolve?.considered, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'contradiction_auto_resolve_shadow'").get().n, 2);
  // mutation: stop counting failed batches -> the record and the cron list cannot say the run was partial
  assert.equal(details.failed_batches, 1);
  const cronRow = (await cmdAdminCron(db, { verb: 'list', verbose: true })).items.find((item) => item.type === 'contradiction_audit');
  assert.match(cronRow.last_audit.summary, /failed_batches=1/);
  db.close();
});

test('three timeouts in a row stop the pass instead of waiting out every remaining batch', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  seed(db, 4); // 6 pairs, 6 batches, all failing
  const llm = fakeLlm(() => timeout());
  // mutation: remove the consecutive-failure stop -> all 6 batches are sent, 6 x 180 s on a hung backend
  await assert.rejects(runContradictionAudit(db, task('W-b'), { callLlm: llm.callLlm }), /timeout/);
  assert.equal(llm.calls.length, 3);
  assert.equal(lastRunAudit(db).failed_batches, 3);
  db.close();
});

test('a backend that cannot run stops the pass with its own error, and the retry resumes at the batch it never ran', async () => {
  writeConfig();
  const db = openDb();
  reset(db);
  const [m1, m2, m3] = seed(db, 3);
  const down = fakeLlm((key) => (key === `${m1}_${m3}` ? backendDown() : null));
  // The daemon loop retries a backendUnavailable error without spending an attempt and fails over (spec 2026-12-02
  // unhealthy-backend-failover); swallowing it as one more skipped batch would hide the outage and skip the pair.
  // mutation: treat backendUnavailable as a skippable batch failure -> batch 3 is sent in this run and the error is lost
  await assert.rejects(runContradictionAudit(db, task('W-c'), { callLlm: down.callLlm }), (error) => error.backendUnavailable != null);
  assert.deepEqual(down.calls, [`${m1}_${m2}`, `${m1}_${m3}`]);

  const up = fakeLlm();
  await runContradictionAudit(db, task('W-c'), { callLlm: up.callLlm });
  // mutation: drop the cursor -> the retry re-pays batch 1
  assert.deepEqual(up.calls, [`${m1}_${m3}`, `${m2}_${m3}`]);
  db.close();
});

test('a week spends at most its call budget; the next week continues where it stopped; then only new pairs are sent', async () => {
  writeConfig({ max_llm_calls_per_week: 2 });
  const db = openDb();
  reset(db);
  const [m1, m2, m3] = seed(db, 3);
  // An alerted pair is skipped for 30 days anyway; answer "compatible" so that only the cursor and the budget decide
  // what is sent.
  const calls = [];
  const callLlm = async (prompt) => {
    calls.push(pairOf(prompt));
    return JSON.stringify({ contradictions: [], compatible: [] });
  };

  // mutation: remove the budget -> all 3 batches in week 1
  await runContradictionAudit(db, task('W1'), { callLlm });
  assert.deepEqual(calls.splice(0), [`${m1}_${m2}`, `${m1}_${m3}`]);
  assert.equal(lastRunAudit(db).stopped, 'budget');

  // A second run in the same week (lease re-claim, manual run) has no budget left.
  // mutation: count the budget per run instead of per week -> 1 more call
  await runContradictionAudit(db, task('W1'), { callLlm });
  assert.deepEqual(calls.splice(0), []);

  // mutation: drop the cursor -> week 2 re-pays batches 1 and 2 instead of reaching batch 3
  await runContradictionAudit(db, task('W2'), { callLlm });
  assert.deepEqual(calls.splice(0), [`${m2}_${m3}`]);
  assert.equal(lastRunAudit(db).cycle_complete, true);

  // Spec 2026-12-02 contradiction-audit-order R1.1: a full pass is ~24.7k calls (~35 weeks at 700/week); once every pair
  // was sent, re-paying them gains nothing. Only a memory that did not exist yet brings new pairs.
  // mutation: ignore the per-memory marks -> week 3 re-sends m1_m2 and m1_m3
  await runContradictionAudit(db, task('W3'), { callLlm });
  assert.deepEqual(calls.splice(0), []);
  const [m4] = seed(db, 1);
  await runContradictionAudit(db, task('W4'), { callLlm });
  assert.deepEqual(calls.splice(0), [`${m1}_${m4}`, `${m2}_${m4}`]);
  db.close();
});
