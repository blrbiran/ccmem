import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tester #635: on the tester's store, memory_feedback had been hand-built from the design doc
// (docs/ccmem-design.md §memory_feedback), whose CHECK allows injection_source only 'user_prompt_submit' or
// 'session_start'. No migration ever wrote that CHECK, but every #570 judgment write ('summarize_pending') hit it, and
// because recordJudgment's error escaped, every summarize_pending task with a judgment ended `failed` after its
// memories were already saved (#444: bookkeeping must never fail the task). Nothing named the table as the cause.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-635-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
// Any LLM call this test forgets to mock must fail, never reach a real model.
process.env.CCMEM_CLAUDE_P_COMMAND = '/usr/bin/false';
delete process.env.CCMEM_CLAUDE_P_ARGS_JSON;
const configPath = path.join(dataRoot, 'config.json');
writeFileSync(configPath, JSON.stringify({
  embedding: { enabled: false },
  summarize: { min_transcript_after_clean: 1, quality_gate: { enabled: false }, content_refiner: { enabled: false } }
}));
process.env.CCMEM_CONFIG_PATH = configPath;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { getDbPath, openDb, ensureSchema } = await import('../../scripts/lib/db.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');

// The tester's table: the design doc's DDL, comments included, plus the agent column migration 024 leaves at the end.
const HAND_BUILT_MEMORY_FEEDBACK = `CREATE TABLE memory_feedback (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      TEXT NOT NULL,
  injection_source TEXT NOT NULL,             -- 'user_prompt_submit' | 'session_start'
  injected_ids    TEXT NOT NULL,              -- JSON array of memories.id
  outcome         TEXT NOT NULL DEFAULT 'unknown',
  outcome_locked  INTEGER NOT NULL DEFAULT 0, -- 1 = L4 reviewed; the doc's check (L1/L2) cannot overwrite it
  evidence        TEXT,                       -- e.g. "neg_keyword m_id_ref"
  recorded_at     INTEGER NOT NULL,
  agent TEXT CHECK (agent IS NULL OR agent IN ('claude-code','codex','omp','pi')),
  CHECK (injection_source IN ('user_prompt_submit', 'session_start')),
  CHECK (outcome IN ('unknown',
                     'helpful', 'helpful_implicit',
                     'unhelpful', 'unhelpful_partial', 'unhelpful_unattributed'))
)`;

let seq = 0;
async function extractWithJudgment(db, sessionId) {
  seq += 1;
  const now = Date.now();
  const memId = Number(db.prepare(
    `INSERT INTO memories (scope, project_key, type, content, source, trust_score, status, decay_status, pinned,
       last_touched_at, created_at, updated_at, tags)
     VALUES ('global', NULL, 'rule', ?, 'auto_inferred', 0.5, 'active', 'active', 0, ?, ?, ?, '[]')`
  ).run(`marker-635 injected memory ${seq}`, now, now, now).lastInsertRowid);
  db.prepare(`INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, created_at, agent)
              VALUES (?, 1, 'user_prompt_submit', ?, ?, 'codex')`).run(sessionId, JSON.stringify([memId]), now - 1000);
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath,
    `${JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'Keep verification runs unfiltered. '.repeat(10) }] } })}\n` +
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'acknowledged' }] } })}\n`);
  db.prepare(`INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at)
              VALUES (?, 'demo/repo', 0, 3, 0, 2, ?)`).run(sessionId, now);
  const llmOutput = JSON.stringify({
    synthesized: [{ content: `marker-635 a memory the extraction saves ${seq}`, type: 'rule', scope: 'project', tags: [], learned: 'x' }],
    used_memory_ids: [memId]
  });
  const taskId = Number(db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'running')`).run(
    JSON.stringify({ session_id: sessionId, transcript_path: transcriptPath, last_message_seq: 2, snapshot_observed_at: now, origin_agent: 'codex', llm_output: llmOutput }),
    now, now).lastInsertRowid);
  // Resolving is what the daemon loop turns into `success`; a throw is `failed` (a CHECK error is not retryable).
  await runSummarizePending(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  return { taskId, memId };
}

const audits = (db, action, sessionId) => db.prepare(
  `SELECT details FROM audit_log WHERE action = ? AND json_extract(details, '$.session_id') = ?`
).all(action, sessionId).map((row) => JSON.parse(row.details));

test('#635 a judgment the table refuses leaves the task successful, its memories saved, and the failure audited by class', async () => {
  const db = openDb();
  try {
    db.exec('DROP TABLE memory_feedback');
    db.exec(HAND_BUILT_MEMORY_FEEDBACK);
    const { taskId } = await extractWithJudgment(db, 's-635-a');
    // mutation: drop the try/catch around recordJudgment -> runSummarizePending rejects, red here
    const applied = audits(db, 'summarize_pending_applied', 's-635-a');
    assert.equal(applied.length, 1, 'the task reached its end');
    assert.equal(applied[0].inserted_count, 1, 'the memory was saved');
    assert.equal(db.prepare("SELECT count(*) AS n FROM memories WHERE content LIKE 'marker-635 a memory the extraction saves%'").get().n, 1);
    // mutation: drop the writeAudit in the catch -> no row, red
    assert.deepEqual(audits(db, 'summarize_pending_judgment_failed', 's-635-a'),
      [{ task_id: taskId, session_id: 's-635-a', error_class: 'Error', sqlite_code: 'ERR_SQLITE_ERROR', sqlite_errcode: 275 }]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM memory_feedback WHERE injection_source = 'summarize_pending'").get().n, 0,
      'nothing half-written: the judgment transaction rolled back');
  } finally {
    db.close();
  }
});

function diagnose() {
  const before = readFileSync(getDbPath());
  const result = spawnSync(process.execPath, [CLI, 'admin', 'diagnose', '--migrations', '--json'],
    { cwd: dataRoot, env: process.env, encoding: 'utf8' });
  assert.deepEqual(readFileSync(getDbPath()), before, 'diagnose must not even change the journal mode of a current store');
  return { status: result.status, report: JSON.parse(result.stdout) };
}

function deleteJournal(db) {
  assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  db.close();
}

test('#635 diagnoses a hand-built feedback CHECK without changing the current DELETE-mode store', () => {
  const db = openDb();
  db.exec('DROP TABLE memory_feedback');
  db.exec(HAND_BUILT_MEMORY_FEEDBACK);
  deleteJournal(db);
  const { status, report } = diagnose();
  assert.equal(status, 1);
  assert.equal(report.memory_feedback_schema.status, 'mismatch');
  assert.match(report.memory_feedback_schema.message, /memory_feedback.*columns or CHECK.*back up.*maintainer/i);
  const text = spawnSync(process.execPath, [CLI, 'admin', 'diagnose', '--migrations'],
    { cwd: dataRoot, env: process.env, encoding: 'utf8' });
  assert.match(text.stdout, /memory_feedback.*columns or CHECK.*back up.*maintainer/i);
});

test('#635 a migrated feedback table matches, but changing only a CHECK literal’s case is drift', () => {
  const reference = new DatabaseSync(':memory:');
  let sql;
  try {
    ensureSchema(reference);
    sql = reference.prepare("SELECT sql FROM sqlite_schema WHERE name = 'memory_feedback'").get().sql;
  } finally {
    reference.close();
  }
  const rebuild = (definition) => {
    const db = openDb();
    db.exec('DROP TABLE memory_feedback');
    db.exec(definition);
    deleteJournal(db);
  };
  rebuild(sql);
  assert.equal(diagnose().report.memory_feedback_schema.status, 'match');
  rebuild(sql.replace("'pi'", "'PI'"));
  assert.equal(diagnose().report.memory_feedback_schema.status, 'mismatch');
});

test('#635 migration diagnosis refuses options that would bypass its read-only path', () => {
  deleteJournal(openDb());
  const before = readFileSync(getDbPath());
  for (const flags of [['--feedback'], ['--cost'], ['--embedding-circuit', 'open']]) {
    const result = spawnSync(process.execPath, [CLI, 'admin', 'diagnose', '--migrations', ...flags],
      { cwd: dataRoot, env: process.env, encoding: 'utf8' });
    assert.equal(result.status, 64, result.stderr);
    assert.deepEqual(readFileSync(getDbPath()), before);
  }
});

test('#635 migration diagnosis refuses JSON retrieval before it can open the current DELETE-mode store for writes', () => {
  deleteJournal(openDb());
  const before = readFileSync(getDbPath());
  const run = (...flags) => spawnSync(process.execPath, [CLI, 'admin', 'diagnose', ...flags],
    { cwd: dataRoot, env: process.env, encoding: 'utf8' });
  const mixed = run('--migrations', '--json', '--retrieval');
  assert.deepEqual(readFileSync(getDbPath()), before, 'retrieval’s provider lookup must not switch the store to WAL');
  assert.equal(mixed.status, 64, mixed.stderr);
  assert.match(mixed.stderr, /run `ccmem admin diagnose --migrations` and `ccmem admin diagnose --retrieval` separately/);
  assert.equal(mixed.stdout, '');
  const plain = run('--retrieval', '--json');
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(JSON.parse(plain.stdout).retrieval);
});
