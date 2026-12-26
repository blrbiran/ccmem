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

const { getDbPath, openDb, ensureSchema, latestMigrationVersion } = await import('../../scripts/lib/db.mjs');
const { modelAnswering, seedSummarizeTask } = await import('../helpers/summarize-task.mjs');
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

// #661 tester's archived status CHECK on the shipped column layout (attempts stays NOT NULL; the design document's
// nullable variant is not the observed shape and must stay unknown -- spec 2026-12-12 §9.3).
const LEGACY_TASKS_STATUS_CHECK = `CREATE TABLE tasks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  type            TEXT NOT NULL,
  payload         TEXT,
  scheduled_for   INTEGER NOT NULL,
  enqueued_at     INTEGER NOT NULL,
  started_at      INTEGER,
  finished_at     INTEGER,
  status          TEXT NOT NULL DEFAULT 'queued',
  attempts        INTEGER NOT NULL DEFAULT 0,
  error_excerpt   TEXT,
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  reclaimed_ms    INTEGER,
  outcome         TEXT,
  CHECK (status IN ('queued', 'running', 'success', 'failed', 'superseded'))
)`;

function shippedDefinition(table) {
  const reference = new DatabaseSync(':memory:');
  try {
    ensureSchema(reference);
    return reference.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table).sql;
  } finally {
    reference.close();
  }
}

// Rebuild both diagnosed tables from the requested DDL (null leaves the table absent), then settle the journal mode so
// diagnose()'s byte comparison measures only the CLI call.
function shippedIndexes(table) {
  const reference = new DatabaseSync(':memory:');
  try {
    ensureSchema(reference);
    return reference.prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table).map(({ sql }) => sql);
  } finally {
    reference.close();
  }
}

function setSchema({ feedback = shippedDefinition('memory_feedback'), tasks = shippedDefinition('tasks') } = {}) {
  const db = openDb();
  // A table drop takes its indexes with it; a current store has the shipped ones (rev4 R4.1 checks them).
  for (const [table, ddl] of [['memory_feedback', feedback], ['tasks', tasks]]) {
    db.exec(`DROP TABLE IF EXISTS ${table}`);
    if (ddl == null) continue;
    db.exec(ddl);
    for (const sql of shippedIndexes(table)) db.exec(sql);
  }
  deleteJournal(db);
}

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
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Keep verification runs unfiltered. '.repeat(10) }] } })}\n` +
    `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'acknowledged' }] } })}\n`);
  const llmOutput = JSON.stringify({
    synthesized: [{ content: `marker-635 a memory the extraction saves ${seq}`, type: 'rule', scope: 'project', tags: [], learned: 'x' }],
    used_memory_ids: [memId]
  });
  const task = seedSummarizeTask(db, { sessionId, transcriptPath, agent: 'codex', parser: 'claude-code', updatedAt: now });
  const taskId = task.id;
  // Resolving is what the daemon loop turns into `success`; a throw is `failed` (a CHECK error is not retryable).
  await runSummarizePending(db, task, { callModel: modelAnswering(llmOutput) });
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

function diagnoseText() {
  const before = readFileSync(getDbPath());
  const result = spawnSync(process.execPath, [CLI, 'admin', 'diagnose', '--migrations'],
    { cwd: dataRoot, env: process.env, encoding: 'utf8' });
  assert.deepEqual(readFileSync(getDbPath()), before, 'the text diagnosis must not change the store either');
  return result;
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
  // Independent review disposition §9.3 keeps only this observed shape in the catalogue; the ruling permitting this
  // narrower assertion (Orca session `1c853cf1`) covers the prior `mismatch` expectation's status wording only.
  assert.equal(report.memory_feedback_schema.status, 'known_legacy');
  assert.match(report.memory_feedback_schema.message, /injection_source CHECK.*summarize_pending.*migrate.*daemon can rebuild.*--dry-run/is);
  assert.equal(report.tasks_schema.status, 'match');
  const text = diagnoseText();
  assert.equal(text.status, 1);
  assert.match(text.stdout, /^ccmem: memory_feedback .*injection_source CHECK.*refuses summarize_pending judgment writes.*daemon can rebuild.*--dry-run/m);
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
  assert.equal(JSON.parse(mixed.stdout).status, 'invalid_arguments');
  const plain = run('--retrieval', '--json');
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(JSON.parse(plain.stdout).retrieval);
});

test('#635/#661 a current healthy store matches both diagnosed tables and exits 0', () => {
  setSchema();
  const { status, report } = diagnose();
  assert.equal(status, 0);
  // Rev4 R4.3: the diagnosis declares the indexes equal to the shipped ones.
  assert.deepEqual(report.memory_feedback_schema, { status: 'match', indexes: { missing: [], extra: [], changed: [] } });
  assert.deepEqual(report.tasks_schema, { status: 'match', indexes: { missing: [], extra: [], changed: [] } });
  const text = diagnoseText();
  assert.equal(text.status, 0);
  assert.doesNotMatch(text.stdout, /matches the v0\.(1\/v0\.)?2 design document/);
});

test('#661 a legacy tasks status CHECK alone is named and makes the command nonzero', () => {
  setSchema({ tasks: LEGACY_TASKS_STATUS_CHECK });
  const { status, report } = diagnose();
  // tasks-only: memory_feedback is the shipped shape, so the nonzero exit can only come from tasks_schema.
  assert.equal(status, 1);
  assert.deepEqual(report.memory_feedback_schema, { status: 'match', indexes: { missing: [], extra: [], changed: [] } });
  assert.equal(report.tasks_schema.status, 'known_legacy');
  assert.match(report.tasks_schema.message,
    /status CHECK.*'skipped'.*'failed'.*error_excerpt.*migrate.*daemon can rebuild.*--dry-run/is);
  const text = diagnoseText();
  assert.equal(text.status, 1);
  assert.match(text.stdout, /^ccmem: tasks .*status CHECK.*'skipped'.*'failed'.*error_excerpt.*daemon can rebuild.*--dry-run/m);
});

test('#635/#661 exact catalogue equality keeps near misses unknown', () => {
  const cases = [
    ['an extra CHECK', 'memory_feedback_schema', {
      feedback: HAND_BUILT_MEMORY_FEEDBACK.replace('CHECK (injection_source', "CHECK (session_id <> ''),\n  CHECK (injection_source")
    }],
    ['the design document’s nullable attempts', 'tasks_schema', {
      tasks: LEGACY_TASKS_STATUS_CHECK.replace('attempts        INTEGER NOT NULL DEFAULT 0', 'attempts        INTEGER DEFAULT 0')
    }],
    // SQLite accepts U+00A0 inside a column name; JavaScript's \s would have skipped it as layout.
    ['an NBSP inside a column name', 'memory_feedback_schema', {
      feedback: HAND_BUILT_MEMORY_FEEDBACK.replace('evidence        TEXT', 'evidence TEXT')
    }]
  ];
  for (const [label, field, schema] of cases) {
    setSchema(schema);
    const { status, report } = diagnose();
    assert.equal(status, 1, label);
    assert.equal(report[field].status, 'mismatch', `${label} must stay unknown, not known_legacy`);
    const other = field === 'tasks_schema' ? 'memory_feedback_schema' : 'tasks_schema';
    assert.equal(report[other].status, 'match', `${label} leaves the other table alone`);
  }
});

test('#661 the timeout count does not depend on the shape of the tasks table', () => {
  // The count comes from the cost log (spec 2026-12-23 R17), so a drifted or missing table neither breaks it nor diagnose.
  const withoutErrorExcerpt = shippedDefinition('tasks').replace(/,\n  error_excerpt TEXT/, '');
  setSchema({ tasks: withoutErrorExcerpt });
  const { status, report } = diagnose();
  assert.equal(status, 1);
  assert.equal(report.tasks_schema.status, 'mismatch');
  assert.equal(report.extraction_timeouts_24h, 0);

  setSchema({ tasks: null });
  const missing = diagnose();
  assert.equal(missing.status, 1);
  assert.equal(missing.report.tasks_schema.status, 'mismatch');
  assert.equal(missing.report.extraction_timeouts_24h, 0);

  setSchema();
});

test('#635/#661 a pending migration keeps even catalogue-exact tables not_checked and exits 0', () => {
  try {
    const db = openDb();
    db.exec('DROP TABLE memory_feedback');
    db.exec(HAND_BUILT_MEMORY_FEEDBACK);
    db.exec('DROP TABLE tasks');
    db.exec(LEGACY_TASKS_STATUS_CHECK);
    db.prepare('UPDATE schema_meta SET version = 23').run();
    deleteJournal(db);
    const { status, report } = diagnose();
    assert.equal(status, 0);
    assert.equal(report.memory_feedback_schema.status, 'not_checked');
    assert.equal(report.tasks_schema.status, 'not_checked');
  } finally {
    // Restore a current-version store for the tests that follow, even when an assertion above failed.
    const raw = new DatabaseSync(getDbPath());
    raw.prepare('UPDATE schema_meta SET version = ?').run(latestMigrationVersion());
    raw.close();
    setSchema();
  }
});

// Rewritten 2026-12-26 (rev5, approved that day): it kept a null memory_feedback_schema, the one table the check then had.
test('#635 the ordinary JSON diagnosis has no table verdicts', () => {
  setSchema();
  const result = spawnSync(process.execPath, [CLI, 'admin', 'diagnose', '--json'],
    { cwd: dataRoot, env: process.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(report).filter((key) => key.endsWith('_schema')), [], 'verdicts come with --migrations');
});
