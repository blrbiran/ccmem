import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// #507: an OpenAI no-credits episode left 3.35M failed vec_backfill tasks and as many `vec_backfill_error` audit rows
// (1.67 GB) that a person had to delete by hand. daily_maintenance now prunes both -- operational rows only, bounded
// per run -- so it never needs a hand again. Memory history (merges, applied summaries, contradictions) must survive.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-retention-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runDailyMaintenance } = await import('../../scripts/daemon/tasks/daily-maintenance.mjs');
const { pruneAudit, pruneTasks } = await import('../../scripts/lib/retention.mjs');

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const DAY = 86_400_000;

function reset(db) {
  for (const table of ['audit_log_targets', 'audit_log', 'tasks', 'task_runs', 'memories']) db.exec(`DELETE FROM ${table}`);
}

function audit(db, action, ts, memId = null) {
  const id = Number(db.prepare('INSERT INTO audit_log (ts, action, affected_ids, details) VALUES (?, ?, ?, NULL)')
    .run(ts, action, memId == null ? null : JSON.stringify([memId])).lastInsertRowid);
  if (memId != null) db.prepare('INSERT INTO audit_log_targets (audit_id, mem_id) VALUES (?, ?)').run(id, memId);
  return id;
}

function task(db, status, finishedAt) {
  return Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, finished_at, status)
     VALUES ('vec_backfill', '{}', ?, ?, ?, ?)`
  ).run(finishedAt ?? Date.now(), finishedAt ?? Date.now(), finishedAt, status).lastInsertRowid);
}

test('daily maintenance deletes old operational rows and keeps memory history (#507)', async () => {
  const db = openDb();
  try {
    reset(db);
    const now = Date.now();
    const old = now - 120 * DAY;
    const oldErrors = [audit(db, 'vec_backfill_error', old, 7), audit(db, 'vec_backfill_error', old + 1)];
    const newestOldError = audit(db, 'vec_backfill_error', old + 2);
    const recentError = audit(db, 'embedding_api_error', now - DAY);
    const evidence = [
      audit(db, 'summarize_pending_applied', old, 11),
      audit(db, 'synthesis_dedup_merged', old, 12),
      audit(db, 'contradiction_detected', old, 13)
    ];
    const oldFailed = task(db, 'failed', now - 40 * DAY);
    const recentFailed = task(db, 'failed', now - 5 * DAY);
    const oldSuccess = task(db, 'success', now - 100 * DAY);
    const youngSuccess = task(db, 'success', now - 60 * DAY);
    const queued = task(db, 'queued', null);

    await runDailyMaintenance(db, { payload: '{}', scheduled_for: now });

    const auditIds = new Set(db.prepare('SELECT id FROM audit_log').all().map((row) => Number(row.id)));
    // mutation: daily_maintenance never calls runRetention -> red
    for (const id of oldErrors) assert.equal(auditIds.has(id), false, `old vec_backfill_error #${id} should be gone`);
    // mutation: drop the keep-newest filter -> red ("last run" readers would lose their row)
    assert.equal(auditIds.has(newestOldError), true, 'the newest row of a listed action is kept');
    assert.equal(auditIds.has(recentError), true, 'a row younger than retention.audit.days is kept');
    // mutation: drop `action IN (...)` from the select -> red (memory history deleted)
    for (const id of evidence) assert.equal(auditIds.has(id), true, `evidence row #${id} must never be pruned`);
    // mutation: drop the audit_log_targets DELETE -> red (a target pointing at a deleted audit row)
    const orphans = db.prepare(
      'SELECT COUNT(*) AS n FROM audit_log_targets t WHERE NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.id = t.audit_id)'
    ).get().n;
    assert.equal(Number(orphans), 0);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM audit_log_targets WHERE mem_id IN (11, 12, 13)').get().n), 3);

    const taskIds = new Set(db.prepare('SELECT id FROM tasks').all().map((row) => Number(row.id)));
    assert.equal(taskIds.has(oldFailed), false, 'failed task older than 30d is gone');
    assert.equal(taskIds.has(oldSuccess), false, 'success task older than 90d is gone');
    assert.equal(taskIds.has(recentFailed), true);
    assert.equal(taskIds.has(youngSuccess), true);
    assert.equal(taskIds.has(queued), true, 'an unfinished task is never pruned');

    const receipt = db.prepare("SELECT details FROM audit_log WHERE action = 'retention_pruned'").get();
    assert.ok(receipt, 'a run that deleted rows leaves one retention_pruned row');
    const details = JSON.parse(receipt.details);
    assert.equal(details.tasks.deleted, 2);
    assert.equal(details.audit.deleted, 2);
    assert.equal(details.audit.targets, 1);
  } finally {
    db.close();
  }
});

test('a backlog is drained in bounded runs, not in one long delete (#507)', async () => {
  const db = openDb();
  try {
    reset(db);
    const now = Date.now();
    for (let i = 0; i < 12; i += 1) audit(db, 'vec_backfill_error', now - 60 * DAY + i);
    for (let i = 0; i < 12; i += 1) task(db, 'failed', now - 60 * DAY + i);
    const opts = { days: 30, actions: ['vec_backfill_error'], batchSize: 3, maxRows: 5, now };

    // mutation: make the loop ignore maxRows (while (true)) -> red
    const first = await pruneAudit(db, opts);
    assert.deepEqual({ deleted: first.deleted, more: first.more }, { deleted: 5, more: true });
    const firstTasks = await pruneTasks(db, { failedDays: 30, successDays: 90, batchSize: 3, maxRows: 5, now });
    assert.deepEqual(firstTasks, { deleted: 5, more: true });

    await pruneAudit(db, opts);
    const last = await pruneAudit(db, opts);
    // 12 rows, newest kept: 11 deletable -> 5 + 5 + 1.
    assert.deepEqual({ deleted: last.deleted, more: last.more }, { deleted: 1, more: false });
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n), 1);
  } finally {
    db.close();
  }
});

// Spec 2026-12-26-stats-on-read R1e: the table waits for a migration to be dropped; until then nothing touches its rows.
test('daily maintenance neither writes nor deletes a metrics_daily_rollup row', async () => {
  const db = openDb();
  try {
    reset(db);
    db.exec("DELETE FROM metrics_daily_rollup; INSERT INTO metrics_daily_rollup (day_key, llm_calls, written_at) VALUES ('2020-01-01', 7, 1)");
    await runDailyMaintenance(db, { id: 1, payload: '{}' });
    assert.deepEqual(db.prepare('SELECT day_key, llm_calls FROM metrics_daily_rollup').all().map((row) => ({ ...row })), [{ day_key: '2020-01-01', llm_calls: 7 }]);
  } finally {
    db.close();
  }
});
