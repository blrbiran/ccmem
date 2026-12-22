import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-pre021-classification-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { describeExtractionHealth } = await import('../../scripts/lib/admin/daemon.mjs');
const { cmdAdminCron } = await import('../../scripts/lib/admin/cron.mjs');

const HOUR = 60 * 60 * 1000;

test('extraction health and cron issues read a pre-021 tasks table without reclaimed_ms', async () => {
  const db = openDb();
  try {
    db.prepare('DELETE FROM daemon_lock').run();
    db.prepare('DELETE FROM task_runs').run();
    db.prepare('DELETE FROM tasks').run();
    db.exec('ALTER TABLE tasks DROP COLUMN reclaimed_ms');
    assert.equal(
      db.prepare('PRAGMA table_info(tasks)').all().some((column) => column.name === 'reclaimed_ms'),
      false
    );
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, error_excerpt)
       VALUES ('summarize_pending', '{}', ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run(now - 2 * HOUR, now - 2 * HOUR, now - 2 * HOUR, now - 2 * HOUR, 'failed', 3, 'provider exit 2');
    insert.run(now - HOUR, now - HOUR, now - HOUR, now - HOUR, 'failed', 1, 'daemon exited while this task was running');

    const health = describeExtractionHealth(db, now);
    assert.equal(health.failed_24h, 1);
    assert.equal(health.last_error, 'provider exit 2');
    assert.equal(health.reclaimed_24h, 1);
    assert.equal(health.chunk_retry_24h, 0);
    assert.equal(health.observation_gap_24h, 0);

    const state = await cmdAdminCron(db, { verb: 'list' });
    assert.ok(state.items.some((item) => item.type === 'summarize_pending'));

    const result = await cmdAdminCron(db, { verb: 'list', issues: true });
    const issues = result.issues.filter((issue) => issue.type === 'summarize_pending');
    assert.deepEqual(issues.filter((issue) => issue.kind === 'failed'), []);
    assert.ok(issues.some((issue) => issue.kind === 'reclaimed'));
    assert.ok(issues.some((issue) => issue.kind === 'reclaimed_24h' && issue.reclaimed === 1));
    assert.equal(issues.find((issue) => issue.kind === 'failed_24h')?.last_error, 'provider exit 2');
  } finally {
    db.close();
  }
});
