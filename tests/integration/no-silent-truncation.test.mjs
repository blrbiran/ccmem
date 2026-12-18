import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-no-trunc-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
// Any LLM call these tests forget to mock must fail, never reach a real model.
process.env.CCMEM_CLAUDE_P_COMMAND = '/usr/bin/false';
delete process.env.CCMEM_CLAUDE_P_ARGS_JSON;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const { callClaudeP } = await import('../../scripts/daemon/claude-p.mjs');
const { runTask } = await import('../../scripts/daemon/loop.mjs');
const { insertMemory } = await import('../../scripts/lib/cmd/save.mjs');

/**
 * Spec A2: what the summarizer produced must reach memory whole, or not at
 * all with the full text audited. A silent slice (the old 200-char cut on the
 * summary fields, or the word-boundary fallback after a failed refine) stores
 * a fragment nobody asked for and nobody can see was cut. These tests drive the
 * real task end to end and read back what was stored, so a slice re-added
 * anywhere on the path turns them red.
 */
const SENTENCE = 'Verification runs stay unfiltered so that exit codes survive the pipeline. ';

function longText(marker, chars) {
  const body = `${marker} ${SENTENCE.repeat(Math.ceil(chars / SENTENCE.length))}`;
  return body.slice(0, chars).trimEnd().padEnd(chars, 'x');
}

function seedTask(db, { sessionId, synthesized, refinerOutputs }) {
  // Each test starts from no memories, so dedup against a row an earlier test
  // left behind can never hide (or fake) what this test stores.
  db.prepare('DELETE FROM memories').run();
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: SENTENCE.repeat(10) }] } })}\n` +
      `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'acknowledged' }] } })}\n`
  );
  // Transcript cursor: the session's transcript and target live on session_context; the queued row names the session.
  db.prepare(
    `INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at,
       transcript_path, transcript_agent, target_byte, observed_byte)
     VALUES (?, 'demo/repo', 0, 3, 0, 2, ?, ?, 'claude-code', ?, 0)`
  ).run(sessionId, Date.now(), transcriptPath, statSync(transcriptPath).size);
  db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
     VALUES ('summarize_pending', ?, ?, ?, 'queued')`
  ).run(JSON.stringify({ session_id: sessionId }), Date.now(), Date.now());
  const task = db.prepare(`SELECT * FROM tasks WHERE type = 'summarize_pending' ORDER BY id DESC LIMIT 1`).get();
  // R5.9: the model seam answers the extraction, then the refiner's calls in order. With refiner outputs given, running
  // out of them is a failure; without, the refiner reaches the real bridge (an exhausted backend in one test).
  const answers = [JSON.stringify({ synthesized }), ...(refinerOutputs ?? [])];
  task.deps = {
    callModel: async (prompt, opts) => {
      if (answers.length) return answers.shift();
      if (refinerOutputs) throw new Error('mock outputs exhausted');
      return callClaudeP(prompt, opts);
    }
  };
  return task;
}

async function withConfig(summarizeOverrides, fn) {
  const previous = process.env.CCMEM_CONFIG_PATH;
  const configPath = path.join(dataRoot, `config-${Math.random().toString(36).slice(2)}.json`);
  // The quality gate is off so that a missing row can only mean the refine
  // path kept it out, never that the gate happened to reject the fragment.
  writeFileSync(configPath, JSON.stringify({
    embedding: { enabled: false },
    summarize: {
      min_transcript_after_clean: 1,
      quality_gate: { enabled: false },
      content_refiner: { enabled: false },
      ...summarizeOverrides
    },
    save: { max_chars_per_memory: 500 }
  }));
  process.env.CCMEM_CONFIG_PATH = configPath;
  try {
    return await fn();
  } finally {
    if (previous == null) delete process.env.CCMEM_CONFIG_PATH;
    else process.env.CCMEM_CONFIG_PATH = previous;
  }
}

function rowsContaining(db, marker) {
  return db.prepare(`SELECT content, summary_meta FROM memories WHERE content LIKE ?`).all(`%${marker}%`);
}

function rejectAudits(db, sessionId) {
  return db.prepare(
    `SELECT details FROM audit_log
     WHERE action = 'summarize_refine_rejected'
       AND json_extract(details, '$.session_id') = ?`
  ).all(sessionId).map((row) => JSON.parse(row.details));
}

test('summary fields are not sliced', async () => {
  const db = openDb();
  try {
    await withConfig({}, async () => {
      const learned = longText('learned-field', 450);
      // Precondition on the fixture only (it cannot fail on product code): the
      // field must be longer than the old 200-char cut. What the product kept
      // is measured after the run, on the stored row.
      assert.equal(learned.length, 450);
      const task = seedTask(db, {
        sessionId: 's-fields',
        synthesized: [{
          content: 'marker-fields: this project keeps verification runs unfiltered.',
          type: 'rule',
          scope: 'project',
          tags: [],
          learned
        }]
      });
      await runSummarizePending(db, task, task.deps);

      const rows = rowsContaining(db, 'marker-fields');
      assert.equal(rows.length, 1);
      assert.equal(JSON.parse(rows[0].summary_meta).learned.length, 450);
      assert.equal(JSON.parse(rows[0].summary_meta).learned, learned);
    });
  } finally {
    db.close();
  }
});

test('refine failure keeps the memory out and audits the full text', async () => {
  const db = openDb();
  try {
    await withConfig({ content_refiner: { enabled: true } }, async () => {
      const content = longText('marker-refine', 900);
      const tooLong = longText('marker-refine', 700);
      const task = seedTask(db, {
        sessionId: 's-refine',
        synthesized: [{ content, type: 'rule', scope: 'project', tags: [] }],
        refinerOutputs: [JSON.stringify({ content: tooLong }), JSON.stringify({ content: tooLong })]
      });
      await runSummarizePending(db, task, task.deps);

      assert.deepEqual(rowsContaining(db, 'marker-refine'), [], 'no truncated fragment may be stored');
      const audits = rejectAudits(db, 's-refine');
      assert.equal(audits.length, 1);
      assert.equal(audits[0].reason, 'still_too_long');
      assert.equal(audits[0].content.length, 900);
      assert.equal(audits[0].content, content);
    });
  } finally {
    db.close();
  }
});

test('a too-long first rewrite is re-asked once and the fitting rewrite is stored', async () => {
  const db = openDb();
  try {
    await withConfig({ content_refiner: { enabled: true } }, async () => {
      const content = longText('marker-retry', 900);
      const tooLong = longText('marker-retry', 700);
      const fits = longText('marker-retry', 300);
      const task = seedTask(db, {
        sessionId: 's-retry',
        synthesized: [{ content, type: 'rule', scope: 'project', tags: [] }],
        refinerOutputs: [JSON.stringify({ content: tooLong }), JSON.stringify({ content: fits })]
      });
      await runSummarizePending(db, task, task.deps);

      const rows = rowsContaining(db, 'marker-retry');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content, fits);
      assert.deepEqual(rejectAudits(db, 's-retry'), []);
    });
  } finally {
    db.close();
  }
});

test('refiner disabled stores nothing truncated', async () => {
  const db = openDb();
  try {
    await withConfig({ content_refiner: { enabled: false } }, async () => {
      const content = longText('marker-disabled', 900);
      const task = seedTask(db, {
        sessionId: 's-disabled',
        synthesized: [{ content, type: 'rule', scope: 'project', tags: [] }]
      });
      await runSummarizePending(db, task, task.deps);

      assert.deepEqual(rowsContaining(db, 'marker-disabled'), [], 'no truncated fragment may be stored');
      const audits = rejectAudits(db, 's-disabled');
      assert.equal(audits.length, 1);
      assert.equal(audits[0].reason, 'refiner_disabled');
      assert.equal(audits[0].content, content);
    });
  } finally {
    db.close();
  }
});

test('json-string content is unwrapped', async () => {
  const db = openDb();
  try {
    await withConfig({}, async () => {
      const task = seedTask(db, {
        sessionId: 's-unwrap',
        synthesized: [{ content: '{"content":"Only clean up X"}', type: 'rule', scope: 'project', tags: [] }]
      });
      await runSummarizePending(db, task, task.deps);

      const rows = rowsContaining(db, 'Only clean up X');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content, 'Only clean up X');
    });
  } finally {
    db.close();
  }
});

// A backend that answers every real call with a usage-limit error, the way
// Claude reports an exhausted subscription. Only the refiner makes a real call
// here (the task's own LLM output is mocked).
async function withExhaustedLlm(fn) {
  const stub = path.join(dataRoot, `exhausted-llm-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(stub, "process.stderr.write('Claude usage limit reached. Your limit resets 5pm\\n');\nprocess.exit(1);\n");
  const previous = { command: process.env.CCMEM_CLAUDE_P_COMMAND, args: process.env.CCMEM_CLAUDE_P_ARGS_JSON };
  process.env.CCMEM_CLAUDE_P_COMMAND = process.execPath;
  process.env.CCMEM_CLAUDE_P_ARGS_JSON = JSON.stringify([stub]);
  try {
    return await fn();
  } finally {
    process.env.CCMEM_CLAUDE_P_COMMAND = previous.command;
    if (previous.args == null) delete process.env.CCMEM_CLAUDE_P_ARGS_JSON;
    else process.env.CCMEM_CLAUDE_P_ARGS_JSON = previous.args;
    const db = openDb();
    try {
      db.prepare('DELETE FROM llm_backend_state').run();
      db.prepare('DELETE FROM llm_switch_proposals').run();
    } finally {
      db.close();
    }
  }
}

test('SQLite insert failures fail the task and audit only safe error codes', async () => {
  const db = openDb();
  try {
    await withConfig({}, async () => {
      const content = 'marker-sqlite-failure: database write failure must stay visible.';
      const task = seedTask(db, {
        sessionId: 's-sqlite-failure',
        synthesized: [{ content, type: 'rule', scope: 'project', tags: [] }]
      });
      db.exec(`CREATE TRIGGER reject_summary_insert BEFORE INSERT ON memories
        BEGIN SELECT RAISE(ABORT, 'synthetic sqlite failure'); END`);

      await runTask(db, task, (loopDb, row) => runSummarizePending(loopDb, row, task.deps));
      const taskFailure = db.prepare('SELECT status, error_excerpt FROM tasks WHERE id = ?').get(task.id);
      // Transcript cursor R5.2b: a fault while applying a chunk is counted against it (the task re-queues the session);
      // the row settles 'skipped' with the safe error, which the health read counts as a failure.
      assert.equal(taskFailure.status, 'skipped');
      assert.match(taskFailure.error_excerpt, /^skipped: chunk_retry: .*sqlite_code=ERR_SQLITE_ERROR.*sqlite_errcode=1811/);
      assert.equal(taskFailure.error_excerpt.includes(content), false);
      assert.equal(taskFailure.error_excerpt.includes('synthetic sqlite failure'), false);
      const failure = db.prepare(
        `SELECT details FROM audit_log WHERE action = 'summarize_pending_insert_failed' ORDER BY id DESC LIMIT 1`
      ).get();
      assert.ok(failure);
      const details = JSON.parse(failure.details);
      assert.equal(details.sqlite_code, 'ERR_SQLITE_ERROR');
      assert.equal(details.sqlite_errcode, 1811);
      assert.equal(JSON.stringify(details).includes(content), false);
      assert.equal(JSON.stringify(details).includes('synthetic sqlite failure'), false);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'summarize_pending_applied' AND json_extract(details, '$.session_id') = 's-sqlite-failure'").get().n, 0);
    });
  } finally {
    db.exec('DROP TRIGGER IF EXISTS reject_summary_insert');
    db.close();
  }
});

test('a summarize dedupe remains an ordinary skipped item', async () => {
  const db = openDb();
  try {
    await withConfig({}, async () => {
      const content = 'marker-summary-dedupe: this memory already exists.';
      const task = seedTask(db, {
        sessionId: 's-summary-dedupe',
        synthesized: [{ content, type: 'rule', scope: 'project', tags: [] }]
      });
      await insertMemory(db, {
        cwd: process.cwd(), content, scope: 'project', projectKey: 'demo/repo',
        source: 'auto_inferred', embedSync: false
      });
      await runSummarizePending(db, task, task.deps);

      const audit = db.prepare(
        `SELECT details FROM audit_log WHERE action = 'summarize_pending_applied'
          AND json_extract(details, '$.session_id') = 's-summary-dedupe' ORDER BY id DESC LIMIT 1`
      ).get();
      assert.ok(audit);
      assert.equal(JSON.parse(audit.details).inserted_count, 0);
      assert.equal(JSON.parse(audit.details).skipped_count, 1);
      assert.equal(db.prepare(
        `SELECT COUNT(*) AS n FROM audit_log WHERE action = 'summarize_pending_insert_failed'
          AND json_extract(details, '$.session_id') = 's-summary-dedupe'`
      ).get().n, 0);
    });
  } finally {
    db.close();
  }
});

test('a SQLite insert ignored by a trigger is a no-write skip, not an inserted memory', async () => {
  const db = openDb();
  try {
    await withConfig({}, async () => {
      const content = 'marker-summary-no-write: a trigger ignored this insert.';
      const task = seedTask(db, {
        sessionId: 's-summary-no-write',
        synthesized: [{ content, type: 'rule', scope: 'project', tags: [] }]
      });
      db.exec(`CREATE TRIGGER ignore_summary_insert BEFORE INSERT ON memories
        BEGIN SELECT RAISE(IGNORE); END`);
      await runSummarizePending(db, task, task.deps);

      const audit = db.prepare(
        `SELECT details FROM audit_log WHERE action = 'summarize_pending_applied'
          AND json_extract(details, '$.session_id') = 's-summary-no-write' ORDER BY id DESC LIMIT 1`
      ).get();
      assert.ok(audit);
      assert.equal(JSON.parse(audit.details).inserted_count, 0);
      assert.equal(JSON.parse(audit.details).skipped_count, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE content = ?').get(content).n, 0);
    });
  } finally {
    db.exec('DROP TRIGGER IF EXISTS ignore_summary_insert');
    db.close();
  }
});

test('an exhausted backend during the refine leaves the task to be retried, not the memory rejected', async () => {
  const db = openDb();
  try {
    await withConfig({ content_refiner: { enabled: true } }, async () => {
      await withExhaustedLlm(async () => {
        const content = longText('marker-exhausted', 900);
        const task = seedTask(db, {
          sessionId: 's-exhausted',
          synthesized: [{ content, type: 'rule', scope: 'project', tags: [] }]
        });
        await runTask(db, task, (loopDb, row) => runSummarizePending(loopDb, row, task.deps));

        assert.deepEqual(rejectAudits(db, 's-exhausted'), [], 'an unanswered refine is not a rejection');
        assert.deepEqual(rowsContaining(db, 'marker-exhausted'), []);
        assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id).status, 'failed');
        const retries = db.prepare(
          `SELECT payload FROM tasks WHERE type = 'summarize_pending' AND status = 'queued' AND id > ?`
        ).all(task.id);
        assert.equal(retries.length, 1, 'the loop queues the session again (spec G5)');
        // Transcript cursor R3.1: the retry is the session's one queued row; what to extract is on session_context.
        assert.deepEqual(JSON.parse(retries[0].payload), { session_id: 's-exhausted' });
      });
    });
  } finally {
    db.prepare(`DELETE FROM tasks WHERE type = 'summarize_pending'`).run();
    db.close();
  }
});
