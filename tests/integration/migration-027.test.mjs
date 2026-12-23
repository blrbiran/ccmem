import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Spec 2026-12-23-cli-command-table-and-task-outcome-design.md B3/B4, R9/R10/R14/R18: migration 027 gives every row
// settled before the column existed the outcome the readers of that time worked out from its text, and changes nothing
// else. The v26 store is made by the rollback the migration's own header documents, so that rollback is exercised too.
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
const MIGRATION = path.join(scripts, 'migrations/027_task_outcome.sql');

function documentedRollback() {
  const block = readFileSync(MIGRATION, 'utf8').match(/^-- {3}BEGIN IMMEDIATE;\n[\s\S]*?^-- {3}COMMIT;$/m);
  assert.ok(block, 'the migration header documents a SQL rollback');
  return block[0].split('\n').map((line) => line.replace(/^-- {3}/, '')).join('\n');
}

const RECLAIMED = 'daemon exited while this task was running';
const legacy = (reason) => `skipped: ${reason} (this tasks.status CHECK cannot store 'skipped')`;

// [label, status, error_excerpt, reclaimed_ms, outcome]: the table the deleted text classifier was pinned by.
const ROWS = [
  ['marker-only reclaim', 'failed', RECLAIMED, null, 'reclaimed'],
  ['zero reclaim age', 'failed', 'provider exit 1', 0, 'reclaimed'],
  ['a reclaim beats the chunk text', 'skipped', 'skipped: chunk_retry: exit 1', 1, 'reclaimed'],
  ['real failure', 'failed', 'provider exit 1', null, 'failure'],
  ['backend timeout: the old store does not say it was one', 'failed', 'codex exec timeout after 300000ms', null, 'failure'],
  ['legacy skip near-match', 'failed', legacy('no-transcript').replace('CHECK', 'check'), null, 'failure'],
  ['legacy skip with other text after it', 'failed', `${legacy('no-transcript')}\0extra`, null, 'failure'],
  ['legacy skip empty reason', 'failed', legacy(''), null, 'failure'],
  ['failed, null excerpt', 'failed', null, null, 'failure'],
  ['failed, empty excerpt', 'failed', '', null, 'failure'],
  ['failed with a skip text and no suffix', 'failed', 'skipped: chunk_retry: exit 9', null, 'failure'],
  ['native skip', 'skipped', 'skipped: no-transcript', null, 'skip'],
  ['native skip, empty excerpt', 'skipped', '', null, 'skip'],
  ['native skip, null excerpt', 'skipped', null, null, 'skip'],
  ['native skip, no space', 'skipped', 'skipped:', null, 'skip'],
  ['native skip, empty reason', 'skipped', 'skipped: ', null, 'skip'],
  ['uppercase chunk reason', 'skipped', 'skipped: CHUNK_RETRY: exit', null, 'skip'],
  ['legacy skip', 'failed', legacy('no-transcript'), null, 'skip'],
  ['native chunk retry', 'skipped', 'skipped: chunk_retry: exit 1', null, 'chunk_retry'],
  ['legacy chunk retry', 'failed', legacy('chunk_retry: exit 1'), null, 'chunk_retry'],
  ['native gap', 'skipped', 'skipped: chunk_failed: exhausted', null, 'observation_gap'],
  ['legacy gap', 'failed', legacy('chunk_failed: exhausted'), null, 'observation_gap'],
  ['native deferred', 'skipped', 'skipped: deferred:short_chunk', null, 'deferred'],
  ['legacy deferred', 'failed', legacy('deferred:short_chunk'), null, 'deferred'],
  ['success', 'success', null, null, 'success'],
  ['completed (before #444)', 'completed', null, null, 'success'],
  // R14: not settled, or superseded, stays null -- also with a retry mark as its excerpt.
  ['queued', 'queued', 'backend_unavailable:2: spawn ENOENT', null, null],
  ['running', 'running', null, null, null],
  ['superseded', 'superseded', null, null, null],
  ['unknown status', 'weird', null, null, null]
];

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-mig027-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1', HOME: root,
    CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'),
    CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl')
  };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'cli.mjs'), ...args], { encoding: 'utf8', env, timeout: 20_000 });
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const open = (fn) => {
    const db = new DatabaseSync(path.join(root, 'global.db'));
    try { return fn(db); } finally { db.close(); }
  };
  open((db) => db.exec(documentedRollback()));
  return { cli, open };
}

const columns = (db) => db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name);
const version = (db) => db.prepare('SELECT version FROM schema_meta').get().version;
const plain = (rows) => rows.map((row) => ({ ...row }));

function addRows(db) {
  const insert = db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, started_at, finished_at, status, attempts, error_excerpt, duration_ms, reclaimed_ms)
    VALUES ('weekly_synthesis', ?, 1, 2, 3, 4, ?, 5, ?, 6, ?)`);
  for (const [label, status, error, reclaimedMs] of ROWS) insert.run(label, status, error, reclaimedMs);
}

test('027 stores the outcome the old readers gave each settled row, and changes no other column (B-I3)', (t) => {
  const { cli, open } = fixture(t);
  const before = open((db) => {
    assert.equal(version(db), 26);
    assert.equal(columns(db).includes('outcome'), false, 'the documented rollback removes the column');
    addRows(db);
    return plain(db.prepare('SELECT * FROM tasks ORDER BY id').all());
  });
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  open((db) => {
    assert.equal(version(db), 27);
    const after = plain(db.prepare('SELECT * FROM tasks ORDER BY id').all());
    // mutation: drop any WHEN of the backfill -> its labelled rows differ, red
    assert.deepEqual(after.map(({ payload, outcome }) => [payload, outcome]), ROWS.map(([label, , , , outcome]) => [label, outcome]));
    assert.deepEqual(after.map(({ outcome, ...rest }) => rest), before);
  });
});

test('027 leaves an outcome that is already there alone (R9)', (t) => {
  const { cli, open } = fixture(t);
  open((db) => {
    // Another lineage's store: the column exists, so the runner drops the ALTER and only the backfill runs.
    db.exec('ALTER TABLE tasks ADD COLUMN outcome TEXT');
    db.exec(`INSERT INTO tasks (type, scheduled_for, enqueued_at, status, error_excerpt, outcome) VALUES ('x', 1, 1, 'failed', 'exit 1', 'backend_retry')`);
  });
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  // mutation: drop `outcome IS NULL` -> 'failure', red
  assert.equal(open((db) => db.prepare('SELECT outcome FROM tasks').get().outcome), 'backend_retry');
});

test('a store with the legacy status CHECK is still a known legacy shape after 027 (R18)', (t) => {
  const { cli, open } = fixture(t);
  open((db) => {
    const indexes = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'tasks' AND sql IS NOT NULL").all();
    const legacySql = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'tasks'").get().sql
      .replace(/\)$/, ", CHECK (status IN ('queued', 'running', 'success', 'failed', 'superseded')))");
    db.exec('DROP TABLE tasks');
    db.exec(legacySql);
    for (const { sql } of indexes) db.exec(sql);
  });
  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(cli('admin', 'diagnose', '--migrations', '--json').stdout);
  // mutation: leave the frozen shape without the column -> 'mismatch', red
  assert.equal(report.tasks_schema.status, 'known_legacy', JSON.stringify(report.tasks_schema));
});
