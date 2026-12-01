// Tester #613: task_runs leases. Two defects, one consequence -- a scheduled job silently skipped for a whole period:
//  A. retention compared date_key strings against a day key, so week keys ('2026-W39') and month keys
//     ('2026-11_global') were never older than any day key and were never pruned;
//  B. a task that failed for good left its lease 'running', and tryClaimLease is INSERT + UNIQUE, so the period never
//     ran again (the tester's W48 contradiction audit, lost to a schema-migration failure).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { raceLoop } from '../helpers/loop-timeout.mjs';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-leases-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { mainLoop, reclaimOrphanedTasks } = await import('../../scripts/daemon/loop.mjs');
const { maybeRunTier15 } = await import('../../scripts/lib/tier15.mjs');
const { LEASE_RETRY_COOLDOWN_MS, RAN_BY, markLeaseFailed, pruneTaskRuns, tryClaimLease } = await import('../../scripts/lib/task-runs.mjs');

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const DAY = 86_400_000;
function reset(db) {
  db.prepare('DELETE FROM task_runs').run();
  db.prepare('DELETE FROM tasks').run();
}
function insertLease(db, type, dateKey, { startedAt = Date.now(), status = 'running', ranBy = 'daemon', completedAt = null } = {}) {
  db.prepare(
    `INSERT INTO task_runs (type, date_key, started_at, completed_at, status, ran_by) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(type, dateKey, startedAt, completedAt, status, ranBy);
}
const lease = (db, type, dateKey) => db.prepare(
  'SELECT status, ran_by, started_at, completed_at FROM task_runs WHERE type = ? AND date_key = ?'
).get(type, dateKey);

test('retention prunes by age, whatever the key looks like: day, week and month keys alike', () => {
  const db = openDb();
  try {
    reset(db);
    const old = Date.now() - 40 * DAY;
    insertLease(db, 'contradiction_audit', '2026-W39', { startedAt: old, status: 'completed' });
    insertLease(db, 'monthly_meta_synthesis', '2026-11_global', { startedAt: old, status: 'completed' });
    insertLease(db, 'daily_maintenance', '2026-09-20', { startedAt: old, status: 'completed' });
    insertLease(db, 'weekly_synthesis', '2026-W48', { startedAt: Date.now() - DAY, status: 'completed' });
    // mutation: keep `date_key < dayKeyDaysAgo(30)` -> the week and month rows survive, red
    pruneTaskRuns(db, Date.now() - 30 * DAY, '2026-01-01');
    const left = db.prepare('SELECT date_key FROM task_runs ORDER BY date_key').all().map((row) => row.date_key);
    assert.deepEqual(left, ['2026-W48']);
  } finally { db.close(); }
});

test('tier-1.5 maintenance applies that retention to a week-keyed lease', () => {
  const db = openDb();
  try {
    reset(db);
    insertLease(db, 'contradiction_audit', '2026-W39', { startedAt: Date.now() - 40 * DAY, status: 'completed' });
    // mutation: tier15 keeps its own string comparison -> the W39 row survives, red
    assert.equal(maybeRunTier15(db).ran, true);
    assert.equal(lease(db, 'contradiction_audit', '2026-W39'), undefined);
  } finally { db.close(); }
});

test('a leased task that fails for good releases its lease as failed; one with a retry queued keeps it', async () => {
  const db = openDb();
  try {
    reset(db);
    const now = Date.now();
    assert.equal(tryClaimLease(db, 'contradiction_audit', '2026-W48', RAN_BY.DAEMON), true);
    // A non-retryable failure: no retry is queued, so the period's lease must not stay 'running'.
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('contradiction_audit', ?, ?, ?, 'queued')`
    ).run(JSON.stringify({ lease_key: '2026-W48' }), now - 1000, now - 1000);
    let stop = false;
    await raceLoop(mainLoop(db, () => stop, async () => { stop = true; throw new Error('schema migration required (21 -> 22)'); }));
    // mutation: no markLeaseFailed on the final-failure branch -> 'running', red
    assert.equal(lease(db, 'contradiction_audit', '2026-W48').status, 'failed');

    // A retryable failure with budget left queues a retry; the lease stays with it.
    assert.equal(tryClaimLease(db, 'weekly_synthesis', '2026-W48', RAN_BY.DAEMON), true);
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('weekly_synthesis', ?, ?, ?, 'queued')`
    ).run(JSON.stringify({ lease_key: '2026-W48' }), now - 1000, now - 1000);
    stop = false;
    await raceLoop(mainLoop(db, () => stop, async () => { stop = true; throw new Error('claude -p timeout after 50ms'); }));
    assert.equal(lease(db, 'weekly_synthesis', '2026-W48').status, 'running');
  } finally { db.close(); }
});

test('a failed lease can be claimed once more in its period after the cool-down, and not a third time', () => {
  const db = openDb();
  try {
    reset(db);
    const t0 = Date.now();
    assert.equal(tryClaimLease(db, 'security_audit', '2026-W48', RAN_BY.DAEMON, { now: t0 }), true);
    markLeaseFailed(db, 'security_audit', '2026-W48', { now: t0 });
    // Not straight away: a failure that persists must not turn every tick into a new task.
    assert.equal(tryClaimLease(db, 'security_audit', '2026-W48', RAN_BY.DAEMON, { now: t0 + 60_000 }), false);
    const later = t0 + LEASE_RETRY_COOLDOWN_MS + 1;
    // mutation: never re-claim a failed lease -> false, red
    assert.equal(tryClaimLease(db, 'security_audit', '2026-W48', RAN_BY.DAEMON, { now: later }), true);
    assert.deepEqual({ ...lease(db, 'security_audit', '2026-W48') }, { status: 'running', ran_by: 'daemon:retry', started_at: later, completed_at: null });
    // The retry fails too: the period is over for this job (bounded spend), and a running lease is never taken.
    markLeaseFailed(db, 'security_audit', '2026-W48', { now: later });
    // mutation: drop the one-retry bound -> true, red
    assert.equal(tryClaimLease(db, 'security_audit', '2026-W48', RAN_BY.DAEMON, { now: later + 2 * LEASE_RETRY_COOLDOWN_MS }), false);
    assert.equal(tryClaimLease(db, 'daily_maintenance', '2026-12-01', RAN_BY.DAEMON, { now: t0 }), true);
    assert.equal(tryClaimLease(db, 'daily_maintenance', '2026-12-01', RAN_BY.DAEMON, { now: later }), false);
  } finally { db.close(); }
});

test('startup reclaim fails the daemon leases no live task holds, and leaves the rest', () => {
  const db = openDb();
  try {
    reset(db);
    const now = Date.now();
    // The tester's residue: a W39 lease weeks old with no task at all.
    insertLease(db, 'contradiction_audit', '2026-W39', { startedAt: now - 70 * DAY });
    // A lease whose task was running when the daemon died: the task is reclaimed, so is the lease.
    insertLease(db, 'weekly_synthesis', '2026-W48');
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, started_at) VALUES ('weekly_synthesis', ?, ?, ?, 'running', ?)`
    ).run(JSON.stringify({ lease_key: '2026-W48' }), now, now, now);
    // A lease whose task is still queued keeps it; so does a lease another process (a hook) holds; so does a garbled payload's neighbour.
    insertLease(db, 'security_audit', '2026-W48');
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('security_audit', ?, ?, ?, 'queued')`
    ).run(JSON.stringify({ lease_key: '2026-W48' }), now, now);
    db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('security_audit', 'not json', ?, ?, 'queued')`
    ).run(now, now);
    insertLease(db, 'tier1_5_maintenance', '2026-12-01', { ranBy: 'opportunistic' });

    reclaimOrphanedTasks(db);

    // mutation: reclaim only the tasks table -> both 'running', red
    assert.equal(lease(db, 'contradiction_audit', '2026-W39').status, 'failed');
    assert.equal(lease(db, 'weekly_synthesis', '2026-W48').status, 'failed');
    assert.equal(lease(db, 'security_audit', '2026-W48').status, 'running');
    assert.equal(lease(db, 'tier1_5_maintenance', '2026-12-01').status, 'running');
  } finally { db.close(); }
});
