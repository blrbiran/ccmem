import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-task-classification-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const {
  RECLAIMED_MARKER,
  TASK_OUTCOME,
  classifyTaskRow,
  isTaskFailureRow,
  RECLAIMED_SQL,
  CHUNK_RETRY_SQL,
  OBSERVATION_GAP_SQL,
  DEFERRED_SQL,
  SKIP_SQL,
  TASK_FAILURE_SQL,
  taskClassificationSql
} = await import('../../scripts/lib/task-failure-classification.mjs');
const { LEGACY_SKIP_SUFFIX } = await import('../../scripts/lib/task-runs.mjs');

const legacy = (reason) => `skipped: ${reason}${LEGACY_SKIP_SUFFIX}`;

const CASES = [
  { label: 'marker-only reclaim', row: { status: 'failed', error_excerpt: RECLAIMED_MARKER }, outcome: TASK_OUTCOME.RECLAIMED, failure: false },
  { label: 'zero reclaim timestamp', row: { status: 'failed', error_excerpt: 'provider exit 1', reclaimed_ms: 0 }, outcome: TASK_OUTCOME.RECLAIMED, failure: false },
  { label: 'reclaim marker beats chunk text', row: { status: 'skipped', error_excerpt: 'skipped: chunk_retry: exit 1', reclaimed_ms: 1 }, outcome: TASK_OUTCOME.RECLAIMED, failure: false },
  { label: 'real failure', row: { status: 'failed', error_excerpt: 'provider exit 1', reclaimed_ms: null }, outcome: TASK_OUTCOME.FAILURE, failure: true },
  { label: 'legacy skip near-match', row: { status: 'failed', error_excerpt: legacy('no-transcript').replace('CHECK', 'check'), reclaimed_ms: null }, outcome: TASK_OUTCOME.FAILURE, failure: true },
  { label: 'legacy skip empty reason', row: { status: 'failed', error_excerpt: legacy(''), reclaimed_ms: null }, outcome: TASK_OUTCOME.FAILURE, failure: true },
  { label: 'native ordinary skip', row: { status: 'skipped', error_excerpt: 'skipped: no-transcript' }, outcome: TASK_OUTCOME.SKIP, failure: false },
  { label: 'native skipped empty excerpt', row: { status: 'skipped', error_excerpt: '' }, outcome: TASK_OUTCOME.SKIP, failure: false },
  { label: 'native skipped null excerpt', row: { status: 'skipped', error_excerpt: null }, outcome: TASK_OUTCOME.SKIP, failure: false },
  { label: 'native skipped missing prefix space', row: { status: 'skipped', error_excerpt: 'skipped:' }, outcome: TASK_OUTCOME.SKIP, failure: false },
  { label: 'native skipped empty reason', row: { status: 'skipped', error_excerpt: 'skipped: ' }, outcome: TASK_OUTCOME.SKIP, failure: false },
  { label: 'native uppercase chunk reason stays skip', row: { status: 'skipped', error_excerpt: 'skipped: CHUNK_RETRY: exit' }, outcome: TASK_OUTCOME.SKIP, failure: false },
  { label: 'legacy ordinary skip', row: { status: 'failed', error_excerpt: legacy('no-transcript') }, outcome: TASK_OUTCOME.SKIP, failure: false },
  { label: 'failed empty excerpt', row: { status: 'failed', error_excerpt: '' }, outcome: TASK_OUTCOME.FAILURE, failure: true },
  { label: 'failed unprefixed chunk reason', row: { status: 'failed', error_excerpt: 'skipped: chunk_retry: exit 9' }, outcome: TASK_OUTCOME.FAILURE, failure: true },
  { label: 'native chunk retry', row: { status: 'skipped', error_excerpt: 'skipped: chunk_retry: exit 1' }, outcome: TASK_OUTCOME.CHUNK_RETRY, failure: true },
  { label: 'legacy chunk retry', row: { status: 'failed', error_excerpt: legacy('chunk_retry: exit 1') }, outcome: TASK_OUTCOME.CHUNK_RETRY, failure: true },
  { label: 'native observation gap', row: { status: 'skipped', error_excerpt: 'skipped: chunk_failed: exhausted' }, outcome: TASK_OUTCOME.OBSERVATION_GAP, failure: true },
  { label: 'legacy observation gap', row: { status: 'failed', error_excerpt: legacy('chunk_failed: exhausted') }, outcome: TASK_OUTCOME.OBSERVATION_GAP, failure: true },
  { label: 'native deferred', row: { status: 'skipped', error_excerpt: 'skipped: deferred:short_chunk' }, outcome: TASK_OUTCOME.DEFERRED, failure: false },
  { label: 'legacy deferred', row: { status: 'failed', error_excerpt: legacy('deferred:short_chunk') }, outcome: TASK_OUTCOME.DEFERRED, failure: false },
  { label: 'success', row: { status: 'success', error_excerpt: null }, outcome: TASK_OUTCOME.SUCCESS, failure: false },
  { label: 'completed', row: { status: 'completed', error_excerpt: null }, outcome: TASK_OUTCOME.SUCCESS, failure: false },
  { label: 'queued', row: { status: 'queued', error_excerpt: null }, outcome: TASK_OUTCOME.OTHER, failure: false },
  { label: 'running', row: { status: 'running', error_excerpt: null }, outcome: TASK_OUTCOME.OTHER, failure: false },
  { label: 'superseded', row: { status: 'superseded', error_excerpt: null }, outcome: TASK_OUTCOME.OTHER, failure: false },
  { label: 'unknown status', row: { status: 'weird', error_excerpt: null }, outcome: TASK_OUTCOME.OTHER, failure: false },
  { label: 'empty status', row: { status: '', error_excerpt: null }, outcome: TASK_OUTCOME.OTHER, failure: false }
];

test('the pure classifier uses DB fields and gives native and legacy forms the same class', () => {
  for (const { label, row, outcome, failure } of CASES) {
    assert.equal(classifyTaskRow(row), outcome, label);
    assert.equal(isTaskFailureRow(row), failure, label);
  }
});

test('the SQL predicates agree with the pure classifier on the shipped task schema', (t) => {
  const db = openDb();
  t.after(() => db.close());
  db.prepare('DELETE FROM tasks').run();
  const insert = db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt, reclaimed_ms)
     VALUES ('summarize_pending', ?, 0, 0, 0, 0, ?, ?, ?)`
  );
  for (const { label, row } of CASES) {
    insert.run(JSON.stringify({ label }), row.status, row.error_excerpt, row.reclaimed_ms ?? null);
  }
  const labelsWhere = (sql) => db.prepare(`SELECT json_extract(payload, '$.label') AS label FROM tasks WHERE ${sql} ORDER BY id`).all().map((row) => row.label);
  const expected = (predicate) => CASES.filter(predicate).map(({ label }) => label);

  assert.deepEqual(labelsWhere(TASK_FAILURE_SQL), expected(({ failure }) => failure));
  assert.deepEqual(labelsWhere(RECLAIMED_SQL), expected(({ outcome }) => outcome === TASK_OUTCOME.RECLAIMED));
  assert.deepEqual(labelsWhere(CHUNK_RETRY_SQL), expected(({ outcome }) => outcome === TASK_OUTCOME.CHUNK_RETRY));
  assert.deepEqual(labelsWhere(OBSERVATION_GAP_SQL), expected(({ outcome }) => outcome === TASK_OUTCOME.OBSERVATION_GAP));
  assert.deepEqual(labelsWhere(DEFERRED_SQL), expected(({ outcome }) => outcome === TASK_OUTCOME.DEFERRED));
  assert.deepEqual(labelsWhere(SKIP_SQL), expected(({ outcome }) => outcome === TASK_OUTCOME.SKIP));
});

test('taskClassificationSql falls back to marker-only predicates when reclaimed_ms is absent', () => {
  const old = new DatabaseSync(':memory:');
  try {
    old.exec(`CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, payload TEXT, scheduled_for INTEGER NOT NULL,
      enqueued_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, error_excerpt TEXT, duration_ms INTEGER NOT NULL DEFAULT 0
    )`);
    const classification = taskClassificationSql(old);
    assert.equal(classification.hasReclaimedMs, false);
    assert.equal(classification.RECLAIMED_SQL.includes('reclaimed_ms'), false);
    const insert = old.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, error_excerpt)
       VALUES ('summarize_pending', ?, 0, 0, 0, 0, ?, ?)`
    );
    for (const { label, row } of CASES) {
      insert.run(JSON.stringify({ label }), row.status, row.error_excerpt);
    }
    const labelsWhere = (sql) => old.prepare(
      `SELECT json_extract(payload, '$.label') AS label FROM tasks WHERE ${sql} ORDER BY id`
    ).all().map((row) => row.label);
    const failureLabels = CASES
      .filter(({ label, failure }) => failure || label === 'zero reclaim timestamp' || label === 'reclaim marker beats chunk text')
      .map(({ label }) => label);
    const retryLabels = CASES
      .filter(({ label, outcome }) => outcome === TASK_OUTCOME.CHUNK_RETRY || label === 'reclaim marker beats chunk text')
      .map(({ label }) => label);
    assert.deepEqual(labelsWhere(classification.TASK_FAILURE_SQL), failureLabels);
    assert.deepEqual(labelsWhere(classification.CHUNK_RETRY_SQL), retryLabels);
    assert.deepEqual(labelsWhere(classification.RECLAIMED_SQL), ['marker-only reclaim']);
  } finally {
    old.close();
  }
});
