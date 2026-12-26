import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Spec 2026-12-27-no-unanswered-queues: ccmem either acts on what it finds or does not look for it. The three outputs
// that only waited for a person (contradiction alerts, cross-scope alerts, promote candidates) are no longer made,
// shown or asked about; what is stored drains by age.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-no-queues-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const { openDb } = await import('../../scripts/lib/db.mjs');
const { DEFAULT_CONFIG } = await import('../../scripts/lib/config.mjs');
const { cmdAdminCron } = await import('../../scripts/lib/admin/cron.mjs');
const { cmdStats } = await import('../../scripts/lib/cmd/stats.mjs');
const { runTask, scheduleCronTasks } = await import('../../scripts/daemon/loop.mjs');
const { dispatchTask } = await import('../../scripts/daemon/dispatch.mjs');
const { runDailyMaintenance } = await import('../../scripts/daemon/tasks/daily-maintenance.mjs');
const { buildSecurityAuditPrompt, parseSecurityAuditJson } = await import('../../scripts/lib/llm-prompts/security-audit.mjs');

const DAY = 86400000;
const TABLES = ['contradiction_alerts', 'cross_scope_alerts', 'promote_candidates'];
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function pending(db, detectedAt) {
  db.prepare(
    `INSERT INTO contradiction_alerts (mem_id_a, mem_id_b, scope, cosine_similarity, evidence, detected_at) VALUES (1, 2, 'demo/repo', 0.9, '{}', ?)`
  ).run(detectedAt);
  db.prepare(
    `INSERT INTO cross_scope_alerts (global_mem_id, project_mem_id, project_key, similarity, evidence, detected_at) VALUES (1, 2, 'demo/repo', 0.9, 'x', ?)`
  ).run(detectedAt);
  db.prepare(
    `INSERT INTO promote_candidates (mem_id, project_key, similar_in, trigger, detected_at) VALUES (1, 'demo/repo', '[]', 'cosine_cross_project', ?)`
  ).run(detectedAt);
}

function clear(db) {
  for (const table of [...TABLES, 'tasks', 'task_runs', 'audit_log_targets', 'audit_log', 'memories']) db.prepare(`DELETE FROM ${table}`).run();
}

test('nothing schedules cross_project_patterns and nobody can ask for it', async () => {
  const db = openDb();
  clear(db);
  scheduleCronTasks(db, new Date(2026, 5, 7, 4, 47, 0, 0)); // the Sunday minute it used to run
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE type = 'cross_project_patterns'`).get().n, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM task_runs WHERE type = 'cross_project_patterns'`).get().n, 0);
  assert.notEqual(count(db, 'tasks'), 0, 'the same tick still queues the other tasks');
  await assert.rejects(() => cmdAdminCron(db, { verb: 'run', taskType: 'cross_project_patterns' }), /unsupported cron task/);
  db.close();
});

test('a retired task somebody queued settles as skipped and ends the lease it holds', async () => {
  const db = openDb();
  clear(db);
  for (const type of ['cross_project_patterns', 'contradiction_audit']) {
    db.prepare(`INSERT INTO task_runs (type, date_key, started_at, status, ran_by) VALUES (?, '2026-W51', ?, 'running', 'manual')`).run(type, Date.now());
    const id = Number(db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES (?, '{"lease_key":"2026-W51"}', ?, ?, 'queued')`
    ).run(type, Date.now(), Date.now()).lastInsertRowid);
    await runTask(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(id), dispatchTask);
    const task = db.prepare('SELECT status, outcome FROM tasks WHERE id = ?').get(id);
    assert.deepEqual([task.status, task.outcome], ['skipped', 'skip'], type);
    // mutation: leave the lease alone -> nothing ever reclaims a manual one, red
    assert.notEqual(db.prepare('SELECT status FROM task_runs WHERE type = ?').get(type).status, 'running', type);
  }
  // A payload nobody can read names no lease; the row still settles.
  for (const payload of ['', 'null', '{bad']) assert.deepEqual(await dispatchTask(db, { id: 1, type: 'cross_project_patterns', payload }), { skipped: 'retired' });
  assert.equal(count(db, 'promote_candidates'), 0);
  db.close();
});

test('the security audit has two verdicts, and disagreeing with a global rule is not a reason to quarantine', () => {
  const prompt = buildSecurityAuditPrompt([], []);
  assert.doesNotMatch(prompt, /cross_scope|alert/i);
  // mutation: keep the old ground of its own -> a row that used to be an alert is quarantined, red
  assert.doesNotMatch(prompt, /contradicts established/);
  assert.match(prompt.replace(/\s+/g, ' '), /disagrees with a global rule is ok/i);
  const verdict = parseSecurityAuditJson(JSON.stringify({
    quarantine: [{ id: 1, reason: 'poison' }],
    cross_scope_alerts: [{ project_id: 2, global_id: 3, similarity: 0.9, evidence: 'x' }],
    ok: [4]
  }));
  assert.deepEqual(verdict, { quarantine: [{ id: 1, reason: 'poison' }], ok: [4] });
});

test('stats says nothing about rows that are still stored', async () => {
  const db = openDb();
  clear(db);
  pending(db, Date.now());
  const result = await cmdStats(db);
  assert.deepEqual(Object.keys(result.security).sort(), ['pending_sunset', 'quarantined']);
  assert.equal('promote' in result, false);
  db.close();
  const out = spawnSync(process.execPath, [CLI, 'stats'], { cwd: ROOT, env: process.env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.doesNotMatch(out.stdout, /alert|contradict|promote|cross-/i);
});

test('the removed review modes are refused and nothing stored changes', () => {
  const db = openDb();
  clear(db);
  pending(db, Date.now());
  db.close();
  for (const flags of [['--alerts'], ['--contradictions'], ['--promote-candidates'], ['--quarantined', '--all']]) {
    const out = spawnSync(process.execPath, [CLI, 'resurrect', ...flags], { cwd: ROOT, env: process.env, encoding: 'utf8', input: 'a\ng\np\n' });
    assert.equal(out.status, 64, `${flags}: ${out.stdout}${out.stderr}`);
  }
  const after = openDb();
  for (const table of TABLES) assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE acknowledged_at IS NULL`).get().n, 1, table);
  after.close();
});

test('daily maintenance drains all three tables after 60 days without a setting', async () => {
  for (const [holder, key] of [[DEFAULT_CONFIG, 'cross_project'], [DEFAULT_CONFIG, 'contradiction'], [DEFAULT_CONFIG.security, 'cross_scope']]) {
    assert.equal(key in holder, false, key);
  }
  const db = openDb();
  clear(db);
  pending(db, Date.now() - 61 * DAY);
  pending(db, Date.now() - 59 * DAY);
  await runDailyMaintenance(db, { payload: '{}', scheduled_for: Date.now() });
  // mutation: drop one DELETE -> 2, red
  for (const table of TABLES) assert.equal(count(db, table), 1, table);
  db.close();
});
