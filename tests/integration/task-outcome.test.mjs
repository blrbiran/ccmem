import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// Spec 2026-12-23-cli-command-table-and-task-outcome-design.md, Part B: the process that settles a task stores what
// happened (tasks.outcome); every health read uses the stored word and never the wording of error_excerpt.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-task-outcome-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
process.env.CCMEM_LAUNCHAGENT_DIR = path.join(dataRoot, 'no-launchagents');
process.env.CCMEM_LAUNCHCTL_BIN = path.join(dataRoot, 'no-launchctl');
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { getDbPath, openDb } = await import('../../scripts/lib/db.mjs');
const { runTask } = await import('../../scripts/daemon/loop.mjs');
const { cmdAdminCron } = await import('../../scripts/lib/admin/cron.mjs');
const { describeExtractionHealth } = await import('../../scripts/lib/admin/daemon.mjs');
const { writeMetricsDailyRollup } = await import('../../scripts/lib/metrics-rollup.mjs');
const { frozenStore } = await import('../helpers/frozen-store.mjs');

const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const cli = (root, ...args) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], {
  encoding: 'utf8', timeout: 30_000, cwd: root, env: { ...process.env, CCMEM_DATA_ROOT: root }
});

const timeout = () => Object.assign(new Error('codex exec timeout after 300000ms'), { timedOut: true, callFailed: true });
const throwing = (error) => async () => { throw error; };

function open(t) {
  const db = openDb();
  t.after(() => db.close());
  db.exec('DELETE FROM tasks; DELETE FROM task_runs; DELETE FROM metrics_daily_rollup');
  return db;
}

function enqueue(db, { type = 'summarize_pending', payload = { session_id: 's' }, attempts = 0 } = {}) {
  const now = Date.now();
  db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, attempts) VALUES (?, ?, ?, ?, 'queued', ?)`)
    .run(type, JSON.stringify(payload), now, now, attempts);
}

const queuedRows = (db) => db.prepare(`SELECT * FROM tasks WHERE status = 'queued' ORDER BY id`).all();
const outcomes = (db) => db.prepare('SELECT outcome FROM tasks ORDER BY id').all().map((row) => row.outcome);

/** Runs the one queued row, whatever its backoff, and returns it as settled. */
async function runNext(db, dispatch) {
  const [task] = queuedRows(db);
  await runTask(db, task, dispatch);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
}

async function backendDownThenUp(db) {
  enqueue(db);
  for (let i = 0; i < 3; i += 1) await runNext(db, throwing(timeout()));
  await runNext(db, async () => {});
}

test('B5.1: three calls the backend never answered, then a success, are three backend retries and no failure', async (t) => {
  const db = open(t);
  await backendDownThenUp(db);
  const health = describeExtractionHealth(db);
  // mutation: store 'failure' for every thrown dispatch -> failed_24h 3, red
  assert.equal(health.failed_24h, 0);
  assert.equal(health.last_error, null);
  assert.equal(health.backend_retry_24h, 3);
  assert.equal(health.last_backend_error, 'codex exec timeout after 300000ms');
  assert.deepEqual(outcomes(db), ['backend_retry', 'backend_retry', 'backend_retry', 'success']);
});

test('B5.2/B5.3: a real failure beside them is the one failure health, cron issues and the rollup all report', async (t) => {
  const db = open(t);
  await backendDownThenUp(db);
  enqueue(db);
  // R12: an error that is not the backend's is a failure even though a summarize task queues its retry.
  await runNext(db, throwing(new Error('disk image is malformed')));
  assert.equal(queuedRows(db).length, 1);

  const health = describeExtractionHealth(db);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.last_error, 'disk image is malformed');
  assert.equal(health.backend_retry_24h, 3);

  const { issues } = await cmdAdminCron(db, { verb: 'list', issues: true });
  const of = (kind) => issues.filter((issue) => issue.type === 'summarize_pending' && issue.kind === kind);
  assert.deepEqual(of('failed_24h').map(({ failed, last_error }) => ({ failed, last_error })), [{ failed: 1, last_error: 'disk image is malformed' }]);
  assert.deepEqual(of('backend_retry_24h').map(({ backend_retry, last_error }) => ({ backend_retry, last_error })),
    [{ backend_retry: 3, last_error: 'codex exec timeout after 300000ms' }]);

  // R16: a backend retry is still a call, never a failure. The rollup reads yesterday (UTC).
  const now = new Date();
  const yesterday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 3_600_000;
  db.prepare(`UPDATE tasks SET started_at = ?, finished_at = ? WHERE status <> 'queued'`).run(yesterday, yesterday + 10);
  writeMetricsDailyRollup(db);
  const rollup = db.prepare('SELECT llm_calls, llm_failures FROM metrics_daily_rollup').get();
  assert.deepEqual({ ...rollup }, { llm_calls: 5, llm_failures: 1 });
});

test('a day of backend retries only is visible in daemon status and cron issues, and is not called a failure', async (t) => {
  const db = open(t);
  enqueue(db);
  for (let i = 0; i < 2; i += 1) await runNext(db, throwing(timeout()));

  const status = cli(dataRoot, 'admin', 'daemon', 'status');
  assert.match(status.stdout, /^ccmem: memory extraction last_success=never .*failed_24h=0 .*last_error=none$/m, status.stderr);
  // mutation: drop the readout in cli.mjs -> a backend down for hours reads as a healthy day, red
  assert.match(status.stdout, /^ccmem: memory extraction recovery backend_retry_24h=2 last_backend_error=codex exec timeout after 300000ms$/m);
  const issues = cli(dataRoot, 'admin', 'cron', 'list', '--issues');
  assert.match(issues.stdout, /^backend_retry_24h summarize_pending count=2 last=\S+ error=codex exec timeout after 300000ms$/m, issues.stderr);
  assert.doesNotMatch(issues.stdout, /^failed/m, 'waiting for a backend is not a failed latest run');
});

test('R12: backend_retry needs an error that is the backend\'s and a queued retry; anything else is a failure', async (t) => {
  const db = open(t);
  const error = (fields) => Object.assign(new Error('x'), fields);
  const weekly = { type: 'weekly_synthesis', payload: {} };
  for (const [label, task, fields, outcome, retries] of [
    ['a backend that could not be spawned', weekly, { backendUnavailable: { backend: 'codex' } }, 'backend_retry', 1],
    ['an exhausted backend', weekly, { exhaustion: { backend: 'codex' }, retryAfter: 60_000 }, 'backend_retry', 1],
    ['a timed out call', weekly, { timedOut: true, callFailed: true }, 'backend_retry', 1],
    // mutation: ignore whether a retry was queued -> 'backend_retry' for work that is over, red
    ['a timed out call with no attempt left', { ...weekly, attempts: 3 }, { timedOut: true, callFailed: true }, 'failure', 0],
    ['a call that exited non-zero, not retried', weekly, { callFailed: true }, 'failure', 0],
    // mutation: call every retried error the backend's -> red
    ['a retried error that is not a backend\'s', weekly, { retryAfter: 60_000 }, 'failure', 1],
    ['a busy database', {}, { errcode: 5 }, 'failure', 1],
    // mutation: have insertRetryTask answer true when it queued nothing -> red
    ['a summarize row naming no session', { payload: {} }, { callFailed: true }, 'failure', 0]
  ]) {
    db.exec('DELETE FROM tasks');
    enqueue(db, task);
    const settled = await runNext(db, throwing(error(fields)));
    assert.equal(settled.status, 'failed', label);
    assert.equal(settled.outcome, outcome, label);
    assert.equal(queuedRows(db).length, retries, label);
  }
});

test('R11: the settlement and its retry are one transaction', async (t) => {
  const db = open(t);
  enqueue(db);
  db.exec(`CREATE TRIGGER fail_settle BEFORE UPDATE ON tasks WHEN NEW.status = 'failed'
           BEGIN SELECT RAISE(ABORT, 'settle refused'); END`);
  try {
    await assert.rejects(runNext(db, throwing(timeout())), /settle refused/);
    // mutation: run the two writes outside a transaction -> a retry beside a row that never settled, red
    assert.deepEqual(db.prepare('SELECT status, outcome FROM tasks').all().map((row) => ({ ...row })), [{ status: 'running', outcome: null }]);
  } finally {
    db.exec('DROP TRIGGER fail_settle');
  }
});

test('R11: a settlement that meets a busy database leaves the row running, never failed without its retry', async (t) => {
  const db = open(t);
  enqueue(db);
  db.exec('PRAGMA busy_timeout = 0');
  const other = new DatabaseSync(getDbPath());
  try {
    const settled = await runNext(db, async () => { other.exec('BEGIN IMMEDIATE'); throw timeout(); });
    assert.equal(settled.status, 'running');
    assert.equal(settled.outcome, null);
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
  assert.equal(queuedRows(db).length, 0);
});

test('B-I1: a skip stores the outcome its dispatch names; the wording of the reason decides nothing', async (t) => {
  const db = open(t);
  for (const [answer, outcome] of [
    [{ skipped: 'no-transcript' }, 'skip'],
    // mutation: derive the outcome from the reason's first word -> red
    [{ skipped: 'chunk_retry: a reason that only looks like one' }, 'skip'],
    [{ skipped: 'worded freely', outcome: 'chunk_retry' }, 'chunk_retry'],
    [{ skipped: 'worded freely', outcome: 'observation_gap' }, 'observation_gap'],
    [{ skipped: 'worded freely', outcome: 'deferred' }, 'deferred']
  ]) {
    db.exec('DELETE FROM tasks');
    enqueue(db);
    const settled = await runNext(db, async () => answer);
    assert.equal(settled.status, 'skipped');
    assert.equal(settled.outcome, outcome, JSON.stringify(answer));
  }
});

test('B-I1: health counts the stored outcome, not the text beside it', (t) => {
  const db = open(t);
  const now = Date.now();
  const insert = db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
    VALUES ('summarize_pending', '{}', ?, ?, ?, ?, 'failed', ?, ?)`);
  insert.run(now, now, now, now, 'daemon exited while this task was running', 'failure');
  insert.run(now, now, now, now, 'provider exit 1', 'reclaimed');
  insert.run(now, now, now, now, 'provider exit 1', null); // R14: null is not settled, so it is nothing to count
  const health = describeExtractionHealth(db, now);
  assert.equal(health.failed_24h, 1);
  assert.equal(health.reclaimed_24h, 1);
  assert.equal(health.last_error, 'daemon exited while this task was running');
});

test('R19: on a store that does not have the column yet, daemon status says the counts are unavailable', (t) => {
  const { root } = frozenStore(t, { seed: (db, { now }) => {
    db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt)
      VALUES ('summarize_pending', '{}', ?, ?, ?, ?, 'failed', 'provider exit 1')`).run(now, now, now, now);
    db.exec(`ALTER TABLE tasks DROP COLUMN outcome; DELETE FROM schema_migrations WHERE to_version = 27; UPDATE schema_meta SET version = 26`);
  } });
  const status = cli(root, 'admin', 'daemon', 'status');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /the schema is behind the code \(26 → 27\)/);
  // mutation: read a missing column as zero -> an old store looks healthy, red
  assert.match(status.stdout, /^ccmem: memory extraction last_success=never skipped_24h=unavailable failed_24h=unavailable timeouts_24h=0 last_error=unavailable$/m);
});
