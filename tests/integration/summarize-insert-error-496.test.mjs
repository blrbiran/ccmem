import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #496 residual: summarize_pending's per-item insert had a generic `catch { skippedCount += 1 }`, so an unexpected
// error (a bug) dropped the memory and looked exactly like a duplicate skip. Now each such item writes an audit row
// naming the error class (never the message, which can quote the memory), and `admin diagnose` counts them.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'scripts/cli.mjs');
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-496-'));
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

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');

const SECRET = 'marker-496 the content must never reach the audit row';

function seedTask(db, sessionId, synthesized) {
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Keep verification runs unfiltered. '.repeat(10) }] } })}\n` +
    `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'acknowledged' }] } })}\n`);
  db.prepare(`INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at)
              VALUES (?, 'demo/repo', 0, 3, 0, 2, ?)`).run(sessionId, Date.now());
  db.prepare(`INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'queued')`).run(
    JSON.stringify({ session_id: sessionId, transcript_path: transcriptPath, last_message_seq: 2, llm_output: JSON.stringify({ synthesized }) }),
    Date.now(), Date.now());
  return db.prepare(`SELECT * FROM tasks WHERE type = 'summarize_pending' ORDER BY id DESC LIMIT 1`).get();
}

test('a refusal by a save gate is audited as refused, not as a fault (#496)', async () => {
  const db = openDb();
  try {
    const task = seedTask(db, 's-496-refused', [{ content: 'marker-496 refused item', type: 'rule', scope: 'project', tags: [], learned: 'z' }]);
    const insert = async () => { throw Object.assign(new Error('ccmem: rejected save (tier1)'), { exitCode: 64 }); };
    await runSummarizePending(db, task, { insert });
    const row = JSON.parse(db.prepare(`SELECT details FROM audit_log WHERE action = 'summarize_pending_insert_error' AND json_extract(details, '$.session_id') = 's-496-refused'`).get().details);
    // mutation: always write kind 'error' -> red
    assert.equal(row.kind, 'refused');
    assert.equal(row.error_class, 'Error');
  } finally {
    db.close();
  }
});

test('an unexpected insert error is audited by class, kept apart from skips, and named by diagnose (#496)', async () => {
  const db = openDb();
  try {
    const task = seedTask(db, 's-496', [
      { content: SECRET, type: 'rule', scope: 'project', tags: [], learned: 'x' },
      { content: 'marker-496 a second item that inserts fine', type: 'rule', scope: 'project', tags: [], learned: 'y' }
    ]);
    // A bug in the insert step, for the first item only: the real insert for everything else.
    const insert = async (database, args) => {
      if (args.content === SECRET) throw new TypeError(`cannot read properties of undefined (${SECRET})`);
      return insertMemory(database, args);
    };
    await runSummarizePending(db, task, { insert });

    const rows = db.prepare(`SELECT details FROM audit_log WHERE action = 'summarize_pending_insert_error' AND json_extract(details, '$.session_id') = 's-496'`).all().map((row) => JSON.parse(row.details));
    // mutation: drop the writeAudit in the generic catch -> no row, red
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], { task_id: task.id, session_id: 's-496', kind: 'error', error_class: 'TypeError', error_code: null });
    assert.equal(JSON.stringify(rows).includes('marker-496'), false, 'no content in the audit row');
    // The other item still lands, and the task still counts the dropped one as skipped.
    const applied = JSON.parse(db.prepare(`SELECT details FROM audit_log WHERE action = 'summarize_pending_applied' AND json_extract(details, '$.session_id') = 's-496'`).get().details);
    assert.equal(applied.inserted_count, 1);
    assert.equal(applied.skipped_count, 1);
  } finally {
    db.close();
  }

  const result = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', CLI, 'admin', '--', 'diagnose'],
    { cwd: dataRoot, env: { ...process.env }, encoding: 'utf8' });
  // mutation: drop the diagnose line (or count kind 'refused' as errors) -> no / wrong line, red
  assert.match(result.stdout, /^ccmem: 1 summarize_pending memories were dropped by unexpected insert errors in the last 24 h \(TypeError 1\); audit action summarize_pending_insert_error has the task and session$/m);
  // The refusal from the first test is reported apart from faults.
  assert.match(result.stdout, /^ccmem: 1 summarize_pending memories were refused by the save gates in the last 24 h \(Error 1\);/m);
});
