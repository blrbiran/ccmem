import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-task-status-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runTask } = await import('../../scripts/daemon/loop.mjs');
const { cmdAdminCron } = await import('../../scripts/lib/admin/cron.mjs');

test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

function enqueue(db, type = 'summarize_pending') {
  return Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
     VALUES (?, '{}', ?, ?, 'queued') RETURNING id`
  ).get(type, Date.now(), Date.now()).id);
}

function row(db, id) {
  return db.prepare('SELECT status, finished_at, error_excerpt, outcome FROM tasks WHERE id=?').get(id);
}

// #444: the success path wrote 'completed', a word the v0.1 spec's `tasks` CHECK never
// allowed (it allows 'success'), so on any database built with that constraint the
// UPDATE threw, fell into the catch, and a task that SUCCEEDED was recorded 'failed'
// with `error_excerpt = 'CHECK constraint failed…'`. Every health read ("did the
// daemon finish its work? why did the last run fail?") then reads success as failure.
test('a task that succeeded is recorded success, not completed', async () => {
  const db = openDb();
  const id = enqueue(db);
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  await runTask(db, task, async () => {});
  assert.equal(row(db, id).status, 'success');
});

// The failure must stay distinguishable from a bookkeeping failure: a dispatch that
// throws is 'failed' with its own message, never masked by the status write.
test('a task whose dispatch threw is recorded failed with its message', async () => {
  const db = openDb();
  const id = enqueue(db);
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  await runTask(db, task, async () => { throw new Error('dispatch blew up'); });
  const stored = row(db, id);
  assert.equal(stored.status, 'failed');
  assert.match(String(stored.error_excerpt), /dispatch blew up/);
});

// `admin cron list` shows the last run per type, and it reads the lease table
// (task_runs) — which summarize_pending never writes. A success that only exists in
// `tasks` must still be reported: otherwise the one job that extracts memories from
// transcripts reads `last=none` forever (tester #447).
test('cron list reports a last run for a task type that never takes a lease', async () => {
  const db = openDb();
  db.prepare(`DELETE FROM task_runs`).run();
  db.prepare(`DELETE FROM tasks`).run();
  const id = enqueue(db);
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  await runTask(db, task, async () => {});
  const answer = await cmdAdminCron(db, { verb: 'list' });
  const item = answer.items.find((entry) => entry.type === 'summarize_pending');
  assert.ok(item, 'summarize_pending is listed');
  assert.ok(item.last_run, 'its last run comes from tasks when no lease row exists');
  assert.equal(item.last_run.status, 'completed');
});

// Tester #750: a dispatch that answers `{skipped}` settles 'skipped' whatever the task type; the retired
// contradiction_audit (dispatch.mjs) and embed_latency_probe / monthly_meta_synthesis skips used to read 'success'.
test('any task type whose dispatch skipped is recorded skipped with its reason (#750)', async () => {
  const db = openDb();
  for (const [type, reason] of [['contradiction_audit', 'retired'], ['embed_latency_probe', 'disabled'], ['monthly_meta_synthesis', 'below_threshold']]) {
    const id = enqueue(db, type);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    await runTask(db, task, async () => ({ skipped: reason }));
    const stored = row(db, id);
    assert.equal(stored.status, 'skipped', type);
    assert.equal(stored.error_excerpt, `skipped: ${reason}`, type);
  }
});

// The real dispatcher: an old daemon's queued contradiction_audit row (#698 retirement) settles skipped, and the
// metrics report does not count it as an LLM call.
test('a queued retired contradiction_audit row settles skipped and is not an LLM call (#750)', async () => {
  const { dispatchTask } = await import('../../scripts/daemon/dispatch.mjs');
  const { getMetricsDiagnostics } = await import('../../scripts/lib/admin/metrics-report.mjs');
  const db = openDb();
  db.prepare('DELETE FROM tasks').run();
  const yesterday = Date.now() - 86_400_000;
  const id = enqueue(db, 'contradiction_audit');
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  await runTask(db, task, dispatchTask);
  assert.equal(row(db, id).status, 'skipped');
  db.prepare('UPDATE tasks SET started_at = ?, finished_at = ? WHERE id = ?').run(yesterday, yesterday + 1, id);
  // A summarize skip a legacy status CHECK stored as 'failed' is not a call or a failure either.
  db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
    VALUES ('summarize_pending', '{}', ?, ?, ?, ?, 'failed', ?, 'skip')`)
    .run(yesterday, yesterday, yesterday, yesterday + 1, "skipped: no-transcript (this tasks.status CHECK cannot store 'skipped')");
  db.prepare("INSERT INTO audit_log (ts, action, details) VALUES (?, 'fixture', '{}')").run(yesterday);
  const { total, failures } = getMetricsDiagnostics(db, { days: 2 }).llm;
  assert.deepEqual({ total, failures }, { total: 0, failures: 0 });
});

// On a store whose tasks.status CHECK predates 'skipped', every type keeps the compatible 'failed' with a suffix that says
// so; the stored outcome is what keeps it out of the failure reads.
test('a skip on a legacy status CHECK is a failed row whose outcome is the skip, for any type (#750)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { LEGACY_SKIP_SUFFIX } = await import('../../scripts/lib/task-runs.mjs');
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(`CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, payload TEXT, scheduled_for INTEGER NOT NULL,
    enqueued_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0, error_excerpt TEXT, duration_ms INTEGER NOT NULL DEFAULT 0, outcome TEXT,
    CHECK (status IN ('queued', 'running', 'success', 'failed', 'superseded')))`);
  const id = Number(legacy.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
    VALUES ('embed_latency_probe', '{}', 0, 0, 'queued') RETURNING id`).get().id);
  await runTask(legacy, legacy.prepare('SELECT * FROM tasks WHERE id = ?').get(id), async () => ({ skipped: 'no_api_key' }));
  const settled = legacy.prepare('SELECT status, error_excerpt, outcome FROM tasks WHERE id = ?').get(id);
  assert.equal(settled.status, 'failed');
  assert.equal(settled.error_excerpt, `skipped: no_api_key${LEGACY_SKIP_SUFFIX}`);
  // mutation: leave the outcome out of the fallback write -> null, red
  assert.equal(settled.outcome, 'skip');
  legacy.close();
});

test('`admin cron list --issues` does not report a skip stored as failed as a recent failure (#750)', async () => {
  const db = openDb();
  db.prepare('DELETE FROM tasks').run();
  const now = Date.now();
  db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
    VALUES ('monthly_meta_synthesis', '{}', ?, ?, ?, ?, 'failed', ?, 'skip')`)
    .run(now, now, now, now, "skipped: below_threshold (this tasks.status CHECK cannot store 'skipped')");
  const result = await cmdAdminCron(db, { verb: 'list', issues: true });
  assert.deepEqual(result.issues.filter((issue) => issue.kind === 'failed_24h'), []);
  db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, outcome)
    VALUES ('monthly_meta_synthesis', '{}', ?, ?, ?, ?, 'failed', 'boom', 'failure')`).run(now, now, now, now + 1);
  const failing = await cmdAdminCron(db, { verb: 'list', issues: true });
  assert.deepEqual(failing.issues.filter((issue) => issue.kind === 'failed_24h').map(({ failed, last_error }) => ({ failed, last_error })),
    [{ failed: 1, last_error: 'boom' }]);
});
