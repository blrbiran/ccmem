import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-daemon-health-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { describeExtractionHealth } = await import('../../scripts/lib/admin/daemon.mjs');
const { daemonCostFile } = await import('../../scripts/lib/metrics.mjs');
const { writeAudit } = await import('../../scripts/lib/audit.mjs');

const HOUR = 60 * 60 * 1000;

function reset(db) {
  db.prepare(`DELETE FROM audit_log_targets`).run();
  db.prepare(`DELETE FROM audit_log`).run();
  db.prepare(`DELETE FROM tasks`).run();
}

function insertTask(db, { now, type = 'summarize_pending', status, finishedAt, error = null, reclaimedMs = null, outcome = status === 'success' ? 'success' : null }) {
  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, reclaimed_ms, outcome)
     VALUES (?, '{}', ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(type, now, now, finishedAt, finishedAt, status, error, reclaimedMs, outcome);
}

// Tester #496: `success` used to be written for a summarize task with no
// transcript. Now that it is 'skipped', the health read must not let it pass for
// an extraction, and must name both the new status and the old audit trail.
test('a skipped summarize task is counted, and is never the last success (#496)', () => {
  const now = Date.now();
  const db = openDb();
  reset(db);
  insertTask(db, { now, status: 'skipped', finishedAt: now - HOUR, error: 'skipped: no-transcript', outcome: 'skip' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: 'exit 1', outcome: 'failure' });
  writeAudit(db, 'summarize_pending_bad_payload', null, { task_id: 1, reason: 'no-transcript' });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.bad_payload_24h, 1);
  assert.equal(health.skipped_24h, 1);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.last_success_at, null, 'a skipped row is not an extraction that happened');
  db.close();
});

test('extraction health respects task type, scan and time bounds (#661)', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  const age = now - HOUR;
  insertTask(db, { now, status: 'failed', finishedAt: age, error: 'outside the row bound', outcome: 'failure' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 25 * HOUR, error: 'outside 24 h', outcome: 'failure' });
  insertTask(db, { now, type: 'weekly_synthesis', status: 'failed', finishedAt: age, error: 'other type', outcome: 'failure' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 25 * HOUR, error: 'old backend error', outcome: 'backend_retry' });
  insertTask(db, { now, status: 'failed', finishedAt: age, error: 'counted', outcome: 'failure' });
  insertTask(db, { now, status: 'skipped', finishedAt: age, outcome: 'skip' });

  const health = describeExtractionHealth(db, now, 5);
  assert.equal(health.skipped_24h, 1);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.last_error, 'counted');
  assert.equal(health.scanned_rows, 5);
  assert.equal(health.backend_retry_24h, 0);
  assert.equal(health.last_backend_error, null, 'the backend error explains the 24 h count beside it');
  // The same holds for the failure: 'outside 24 h' must not read as a failure still going on beside failed_24h=0.
  db.prepare("DELETE FROM tasks WHERE error_excerpt = 'counted'").run();
  const later = describeExtractionHealth(db, now, 5);
  assert.deepEqual([later.failed_24h, later.last_error], [0, null]);
});

test('the bad-payload and skipped counts are 24h windows, not totals (#496)', () => {
  const now = Date.now();
  const db = openDb();
  reset(db);
  insertTask(db, { now, status: 'skipped', finishedAt: now - 30 * HOUR, outcome: 'skip' });
  writeAudit(db, 'summarize_pending_bad_payload', null, { task_id: 1 });
  // Age the audit row the way an old build would have left it.
  db.prepare(`UPDATE audit_log SET ts = ? WHERE action = 'summarize_pending_bad_payload'`)
    .run(now - 30 * HOUR);

  const health = describeExtractionHealth(db, now);
  assert.equal(health.skipped_24h, 0);
  assert.equal(health.bad_payload_24h, 0);

  insertTask(db, { now, status: 'skipped', finishedAt: now - HOUR, outcome: 'skip' });
  writeAudit(db, 'summarize_pending_bad_payload', null, { task_id: 2 });
  const fresh = describeExtractionHealth(db, now);
  assert.equal(fresh.skipped_24h, 1);
  assert.equal(fresh.bad_payload_24h, 1);
  db.close();
});

test('a success is still a success (#496)', () => {
  const now = Date.now();
  const db = openDb();
  reset(db);
  insertTask(db, { now, status: 'success', finishedAt: now - HOUR });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.last_success_at, now - HOUR);
  assert.equal(health.skipped_24h, 0);
  assert.equal(health.bad_payload_24h, 0);
  db.close();
});

test('extraction health excludes reclaimed rows and keeps the latest real failure', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  const marker = 'daemon exited while this task was running';
  insertTask(db, { now, status: 'failed', finishedAt: now - 3 * HOUR, error: 'provider exit 2', outcome: 'failure' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: marker, outcome: 'reclaimed' });
  insertTask(db, { now, status: 'failed', finishedAt: now - HOUR, error: 'other interruption', reclaimedMs: 0, outcome: 'reclaimed' });
  insertTask(db, { now, status: 'success', finishedAt: now - 30 * 60 * 1000 });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.last_error, 'provider exit 2');
  assert.equal(health.skipped_24h, 0);
  assert.equal(health.reclaimed_24h, 2);
  assert.equal(health.chunk_retry_24h, 0);
  assert.equal(health.observation_gap_24h, 0);
  assert.equal(health.last_success_at, now - 30 * 60 * 1000);
});

test('extraction health reports a newer real failure after an older reclaim', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: 'daemon exited while this task was running', outcome: 'reclaimed' });
  insertTask(db, { now, status: 'failed', finishedAt: now - HOUR, error: 'later provider failure', outcome: 'failure' });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.last_error, 'later provider failure');
  assert.equal(health.reclaimed_24h, 1);
});

test('extraction health counts a chunk outcome the same on a store that can only record it as failed', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  for (const [index, outcome] of ['chunk_retry', 'observation_gap', 'deferred', 'skip'].entries()) {
    insertTask(db, { now, status: 'skipped', finishedAt: now - 2 * HOUR + index, error: `native ${outcome}`, outcome });
    insertTask(db, { now, status: 'failed', finishedAt: now - HOUR + index, error: `legacy ${outcome}`, outcome });
  }
  insertTask(db, { now, status: 'queued', finishedAt: now - HOUR });
  insertTask(db, { now, status: 'running', finishedAt: now - HOUR });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 4);
  assert.equal(health.chunk_retry_24h, 2);
  assert.equal(health.observation_gap_24h, 2);
  assert.equal(health.skipped_24h, 2, 'deferred is neither a failure nor a skip');
  assert.equal(health.last_error, 'legacy observation_gap');
  assert.equal(health.last_success_at, null);
});

test('extraction timeout counts use the last 24 hours across cost log rotation (#445)', () => {
  const now = Date.now();
  const db = openDb();
  const file = daemonCostFile();
  const timeout = (ts, task_type = 'summarize_pending') => ({ ts, task_type, timed_out: true });
  const rows = (events) => events.map((event) => JSON.stringify(event)).join('\n');
  try {
    writeFileSync(`${file}.1`, rows([timeout(now - 30 * HOUR), timeout(now - 24 * HOUR)]));
    writeFileSync(file, `${rows([
      timeout(now - HOUR), timeout(now - HOUR, 'security_audit'), timeout(now + HOUR),
      { ...timeout(now - HOUR), timed_out: false }
    ])}\ninvalid JSON\n`);
    assert.equal(describeExtractionHealth(db, now).timeouts_24h, 2);
  } finally {
    db.close();
  }
});


test('an unreadable cost log leaves the rest of extraction health available (#445)', () => {
  const db = openDb();
  const file = daemonCostFile();
  try {
    rmSync(file, { force: true });
    mkdirSync(file); // Reading a directory as a file gives EISDIR.
    reset(db);
    const now = Date.now();
    insertTask(db, { now, status: 'success', finishedAt: now - HOUR });
    const health = describeExtractionHealth(db, now);
    assert.equal(health.timeouts_24h, null);
    assert.equal(health.last_success_at, now - HOUR);
  } finally {
    db.close();
  }
});
