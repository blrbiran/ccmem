import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-excerpt-window-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { modelAnswering, seedSummarizeTask } = await import('../helpers/summarize-task.mjs');
const { DEFAULT_CONFIG } = await import('../../scripts/lib/config.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');

/**
 * These two tests exist because the window has to be honoured AT THE CALL SITE.
 * A unit test on the excerpt helper that passes the width in as an argument
 * would stay green even if the task kept slicing to a hard-coded constant --
 * which is exactly the bug being removed here. So both assertions read the
 * excerpt that was actually handed to the LLM, out of the audit row that
 * records its size.
 */
const LONG_LINE = 'The team keeps every verification run unfiltered so exit codes survive. ';

function seedSession(db, { sessionId, transcriptPath, joinedChars }) {
  // one user entry long enough that the joined transcript exceeds any window
  // under test, plus a second entry so the session clears the min-length gate
  const filler = LONG_LINE.repeat(Math.ceil(joinedChars / LONG_LINE.length));
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: filler }] } })}\n` +
      `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'acknowledged' }] } })}\n`
  );
  const task = seedSummarizeTask(db, { sessionId, transcriptPath, status: 'queued' });
  task.callModel = modelAnswering({
    synthesized: [{
      content: 'This project keeps verification runs unfiltered so exit codes survive.',
      type: 'rule',
      scope: 'project',
      tags: ['verification']
    }]
  });
  return task;
}

function charsSentFor(db, sessionId) {
  const row = db.prepare(
    `SELECT details FROM audit_log
     WHERE action = 'summarize_pending_applied'
       AND json_extract(details, '$.session_id') = ?
     ORDER BY id DESC LIMIT 1`
  ).get(sessionId);
  assert.ok(row, `no summarize_pending_applied audit row for ${sessionId}`);
  // Transcript cursor R5.7: the applied audit records the size of the new text it sent (one turn longer than a chunk
  // is cut head+tail to exactly the chunk size), not the text itself.
  return JSON.parse(row.details).chars;
}

async function withConfig(overrides, fn) {
  const previous = process.env.CCMEM_CONFIG_PATH;
  const configPath = path.join(dataRoot, `config-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(configPath, JSON.stringify({
    summarize: { min_transcript_after_clean: 1, content_refiner: { enabled: false }, ...overrides },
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

test('the excerpt handed to the LLM is as wide as the shipped default', async () => {
  const db = openDb();
  try {
    await withConfig({}, async () => {
      const sessionId = 's-excerpt-default';
      const task = seedSession(db, {
        sessionId,
        transcriptPath: path.join(dataRoot, 'excerpt-default.jsonl'),
        joinedChars: 40_000
      });
      await runSummarizePending(db, task, { callModel: task.callModel });

      assert.equal(charsSentFor(db, sessionId), DEFAULT_CONFIG.summarize.transcript_excerpt_max);
    });
  } finally {
    db.close();
  }
});

test('the excerpt width follows config, so a rollback needs no code change', async () => {
  const db = openDb();
  try {
    await withConfig({ transcript_excerpt_max: 1500 }, async () => {
      const sessionId = 's-excerpt-override';
      const task = seedSession(db, {
        sessionId,
        transcriptPath: path.join(dataRoot, 'excerpt-override.jsonl'),
        joinedChars: 40_000
      });
      await runSummarizePending(db, task, { callModel: task.callModel });

      assert.equal(charsSentFor(db, sessionId), 1500);
    });
  } finally {
    db.close();
  }
});
