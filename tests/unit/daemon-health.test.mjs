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

function insertTask(db, { now, type = 'summarize_pending', status, finishedAt, error = null, reclaimedMs = null }) {
  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, reclaimed_ms)
     VALUES (?, '{}', ?, ?, ?, ?, ?, ?, ?)`
  ).run(type, now, now, finishedAt, finishedAt, status, error, reclaimedMs);
}

// Tester #496: `success` used to be written for a summarize task with no
// transcript. Now that it is 'skipped', the health read must not let it pass for
// an extraction, and must name both the new status and the old audit trail.
test('a skipped summarize task is counted, and is never the last success (#496)', () => {
  const now = Date.now();
  const db = openDb();
  reset(db);
  insertTask(db, { now, status: 'skipped', finishedAt: now - HOUR, error: 'skipped: no-transcript' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: 'exit 1' });
  writeAudit(db, 'summarize_pending_bad_payload', null, { task_id: 1, reason: 'no-transcript' });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.bad_payload_24h, 1);
  assert.equal(health.skipped_24h, 1);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.last_success_at, null, 'a skipped row is not an extraction that happened');
  db.close();
});

const legacySkip = "skipped: no-transcript (this tasks.status CHECK cannot store 'skipped')";

test('extraction health counts the exact legacy skip without hiding NULL or near-match failures (#661)', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  const nearMatch = legacySkip.replace('CHECK', 'check');
  insertTask(db, { now, status: 'skipped', finishedAt: now - 4 * HOUR });
  insertTask(db, { now, status: 'failed', finishedAt: now - 3 * HOUR });
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: nearMatch });
  insertTask(db, { now, status: 'failed', finishedAt: now - HOUR, error: legacySkip });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 2);
  assert.equal(health.skipped_24h, 2);
  assert.equal(health.last_error, nearMatch);
  assert.equal(health.last_success_at, null);
});

test('the legacy skip respects task type, scan and time bounds, and requires a reason (#661)', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  const age = now - HOUR;
  const emptyReason = legacySkip.replace('no-transcript', '');
  insertTask(db, { now, status: 'failed', finishedAt: age, error: legacySkip }); // outside row bound
  insertTask(db, { now, status: 'failed', finishedAt: now - 25 * HOUR, error: legacySkip });
  insertTask(db, { now, type: 'weekly_synthesis', status: 'failed', finishedAt: age, error: legacySkip });
  insertTask(db, { now, status: 'failed', finishedAt: age, error: legacySkip.replace('skipped:', 'failure:') });
  insertTask(db, { now, status: 'failed', finishedAt: age, error: `${legacySkip}\0extra` });
  insertTask(db, { now, status: 'failed', finishedAt: age, error: emptyReason });

  const health = describeExtractionHealth(db, now, 5);
  assert.equal(health.skipped_24h, 0);
  assert.equal(health.failed_24h, 3);
  assert.equal(health.last_error, "skipped: (this tasks.status CHECK cannot store 'skipped')");
  assert.equal(health.scanned_rows, 5);
});

test('the bad-payload and skipped counts are 24h windows, not totals (#496)', () => {
  const now = Date.now();
  const db = openDb();
  reset(db);
  insertTask(db, { now, status: 'skipped', finishedAt: now - 30 * HOUR });
  writeAudit(db, 'summarize_pending_bad_payload', null, { task_id: 1 });
  // Age the audit row the way an old build would have left it.
  db.prepare(`UPDATE audit_log SET ts = ? WHERE action = 'summarize_pending_bad_payload'`)
    .run(now - 30 * HOUR);

  const health = describeExtractionHealth(db, now);
  assert.equal(health.skipped_24h, 0);
  assert.equal(health.bad_payload_24h, 0);

  insertTask(db, { now, status: 'skipped', finishedAt: now - HOUR });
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
  insertTask(db, { now, status: 'failed', finishedAt: now - 3 * HOUR, error: 'provider exit 2' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: marker });
  insertTask(db, { now, status: 'failed', finishedAt: now - HOUR, error: 'other interruption', reclaimedMs: 0 });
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
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: 'daemon exited while this task was running' });
  insertTask(db, { now, status: 'failed', finishedAt: now - HOUR, error: 'later provider failure' });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.last_error, 'later provider failure');
  assert.equal(health.reclaimed_24h, 1);
});

test('extraction health gives native and legacy chunk outcomes the same class', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  const legacy = (reason) => `skipped: ${reason} (this tasks.status CHECK cannot store 'skipped')`;
  insertTask(db, { now, status: 'skipped', finishedAt: now - 6 * HOUR, error: 'skipped: chunk_retry: exit 9' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 5 * HOUR, error: legacy('chunk_retry: legacy exit 9') });
  insertTask(db, { now, status: 'skipped', finishedAt: now - 4 * HOUR, error: 'skipped: chunk_failed: exhausted' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 3 * HOUR, error: legacy('chunk_failed: legacy exhausted') });
  insertTask(db, { now, status: 'skipped', finishedAt: now - 2 * HOUR, error: 'skipped: deferred:short_chunk' });
  insertTask(db, { now, status: 'failed', finishedAt: now - HOUR, error: legacy('deferred:short_chunk') });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 4);
  assert.equal(health.chunk_retry_24h, 2);
  assert.equal(health.observation_gap_24h, 2);
  assert.equal(health.skipped_24h, 0, 'deferred is neither a failure nor a skip');
  assert.equal(health.last_error, legacy('chunk_failed: legacy exhausted'));
});

test('extraction health keeps exact legacy skips separate and ignores unrelated rows', (t) => {
  const now = Date.now();
  const db = openDb();
  t.after(() => db.close());
  reset(db);
  insertTask(db, { now, status: 'skipped', finishedAt: now - 4 * HOUR, error: 'skipped: no-transcript' });
  insertTask(db, { now, status: 'failed', finishedAt: now - 3 * HOUR, error: legacySkip });
  insertTask(db, { now, status: 'failed', finishedAt: now - 2 * HOUR, error: legacySkip.replace('CHECK', 'check') });
  insertTask(db, { now, status: 'queued', finishedAt: now - HOUR });
  insertTask(db, { now, status: 'running', finishedAt: now - HOUR });
  insertTask(db, { now, type: 'weekly_synthesis', status: 'failed', finishedAt: now - HOUR, error: 'other type' });

  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.skipped_24h, 2);
  assert.equal(health.last_error, legacySkip.replace('CHECK', 'check'));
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
