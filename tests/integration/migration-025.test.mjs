import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { latestMigrationVersion as latestShippedMigration } from '../../scripts/lib/db.mjs';
const LATEST_SCHEMA = latestShippedMigration();

// Transcript cursor spec R2.3/R2.8/R3.6: migration 025 must convert a live store's queued legacy rows -- several per
// session, keyed by (session, last_message_seq) -- into one { session_id } row per session BEFORE the new unique
// index exists; otherwise the index build fails on the user's real data and the migration cannot run. The fixture is a
// real v24 store made by running the rollback written in the migration's own header, so that rollback is exercised too.
const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));
const MIGRATION = path.join(scripts, 'migrations/025_transcript_cursor.sql');

function documentedRollback() {
  const header = readFileSync(MIGRATION, 'utf8');
  const block = header.match(/^-- {3}BEGIN IMMEDIATE;\n[\s\S]*?^-- {3}COMMIT;$/m);
  assert.ok(block, 'the migration header documents a SQL rollback');
  return block[0].split('\n').map((line) => line.replace(/^-- {3}/, '')).join('\n');
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ccmem-mig025-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, CCMEM_DATA_ROOT: root, CCMEM_TEST_MODE: '1', HOME: root,
    CCMEM_LAUNCHAGENT_DIR: path.join(root, 'no-launchagents'),
    CCMEM_LAUNCHCTL_BIN: path.join(root, 'no-launchctl')
  };
  delete env.CCMEM_CONFIG_PATH;
  delete env.CCMEM_INTERNAL;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ embedding: { enabled: false } }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings', path.join(scripts, 'cli.mjs'), ...args], {
    encoding: 'utf8', env, timeout: 20_000
  });
  assert.equal(cli('stats').status, 0, 'initialize an isolated store');
  const open = () => new DatabaseSync(path.join(root, 'global.db'));
  const backups = () => readdirSync(root).filter((file) => /^global\.db\.bak\.\d+$/.test(file));
  return { cli, open, backups };
}

const legacyPayload = (session, seq, endByte, agent = 'claude-code') => JSON.stringify({
  session_id: session, transcript_path: `/t/${session}.jsonl`, last_message_seq: seq, snapshot_observed_at: seq,
  agent, origin_agent: agent,
  ...(endByte === undefined ? {} : { transcript_window: { startByte: 0, endByte, completeLinesOnly: false, complete: true } })
});

test('migration 025 keeps one queued row per session, sets its target, and only then builds the unique index', (t) => {
  const { cli, open, backups } = fixture(t);
  const db = open();
  db.exec(documentedRollback());
  assert.equal(db.prepare('SELECT version FROM schema_meta').get().version, 24);
  const context = db.prepare('INSERT INTO session_context (session_id, project_key, updated_at, transcript_path) VALUES (?, ?, 1, ?)');
  for (const session of ['s-a', 's-b', 's-idle', 's-run']) context.run(session, 'demo/repo', `/t/${session}.jsonl`);
  const task = db.prepare('INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES (?, ?, ?, ?, ?)');
  const ids = {
    aOld: task.run('summarize_pending', legacyPayload('s-a', 3, 100, 'codex'), 10, 10, 'queued').lastInsertRowid,
    aNew: task.run('summarize_pending', legacyPayload('s-a', 5, 300, 'codex'), 20, 20, 'queued').lastInsertRowid,
    aRunning: task.run('summarize_pending', legacyPayload('s-a', 4, 200), 15, 15, 'running').lastInsertRowid,
    bOld: task.run('summarize_pending', legacyPayload('s-b', 1, 50), 10, 10, 'queued').lastInsertRowid,
    bNew: task.run('summarize_pending', legacyPayload('s-b', 2), 30, 30, 'queued').lastInsertRowid,
    done: task.run('summarize_pending', legacyPayload('s-idle', 9, 900), 5, 5, 'success').lastInsertRowid,
    // A row that was running when the daemon stopped (SIGTERM does not wait): its session must keep a target.
    runOnly: task.run('summarize_pending', legacyPayload('s-run', 7, 700, 'omp'), 5, 5, 'running').lastInsertRowid,
    other: task.run('vec_backfill', '{}', 5, 5, 'queued').lastInsertRowid
  };
  db.close();
  assert.deepEqual(backups(), []);

  const result = cli('admin', 'migrate');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(backups().length, 1, 'the migration path took its backup');

  const after = open();
  t.after(() => after.close());
  assert.equal(after.prepare('SELECT version FROM schema_meta').get().version, LATEST_SCHEMA);
  assert.equal(after.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE from_version = 24 AND to_version = 25').get().n, 1);
  const statusOf = (id) => ({ ...after.prepare('SELECT status, payload, finished_at FROM tasks WHERE id = ?').get(id) });
  // The newest queued row of each session survives with a { session_id } payload; the others are settled.
  assert.deepEqual(JSON.parse(statusOf(ids.aNew).payload), { session_id: 's-a' });
  assert.equal(statusOf(ids.aNew).status, 'queued');
  assert.deepEqual(JSON.parse(statusOf(ids.bNew).payload), { session_id: 's-b' });
  for (const id of [ids.aOld, ids.bOld]) {
    assert.equal(statusOf(id).status, 'superseded');
    assert.ok(statusOf(id).finished_at > 0);
  }
  // A running row and settled rows are left as they were.
  assert.equal(statusOf(ids.aRunning).status, 'running');
  assert.equal(JSON.parse(statusOf(ids.aRunning).payload).last_message_seq, 4);
  assert.equal(statusOf(ids.done).status, 'success');
  assert.equal(statusOf(ids.other).status, 'queued');
  // The target is the newest row's window end (NULL meaning the end of the file at run time), with its parser.
  const cursor = (session) => ({ ...after.prepare(
    'SELECT target_byte, observed_byte, observed_fp, observed_tail, observed_failures, transcript_agent FROM session_context WHERE session_id = ?'
  ).get(session) });
  assert.deepEqual(cursor('s-a'), { target_byte: 300, observed_byte: null, observed_fp: null, observed_tail: null, observed_failures: 0, transcript_agent: 'codex' });
  assert.deepEqual(cursor('s-b'), { target_byte: null, observed_byte: null, observed_fp: null, observed_tail: null, observed_failures: 0, transcript_agent: 'claude-code' });
  // review SF2: the running row's window end is the target, so the startup sweep resumes the session.
  assert.deepEqual(cursor('s-run'), { target_byte: 700, observed_byte: null, observed_fp: null, observed_tail: null, observed_failures: 0, transcript_agent: 'omp' });
  assert.deepEqual(cursor('s-idle'), { target_byte: null, observed_byte: null, observed_fp: null, observed_tail: null, observed_failures: 0, transcript_agent: null });
  // Every existing session is legacy (NULL); a session created after the migration starts at 0.
  after.prepare("INSERT INTO session_context (session_id, updated_at) VALUES ('s-new', 1)").run();
  assert.equal(cursor('s-new').observed_byte, 0);
  // The old index is gone and the new one admits one queued row per session.
  const indexes = after.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks' AND name LIKE 'uniq_tasks_summarize%'").all().map((row) => row.name);
  assert.deepEqual(indexes, ['uniq_tasks_summarize_session_queued']);
  assert.throws(() => after.prepare(
    "INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, 1, 1, 'queued')"
  ).run(JSON.stringify({ session_id: 's-a' })), /UNIQUE constraint failed/);
  // A running row next to the queued one is allowed: a Stop during a run queues the next one.
  after.prepare(
    "INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, 1, 1, 'running')"
  ).run(JSON.stringify({ session_id: 's-a' }));
});

test('migration 025 blocks the hooks until migrated: it is not additive', async () => {
  const { isAdditiveMigration } = await import('../../scripts/lib/db.mjs');
  assert.equal(isAdditiveMigration('025_transcript_cursor.sql', readFileSync(MIGRATION, 'utf8')), false);
});
