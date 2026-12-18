import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// #568: the extraction schema asks the model for `expires_in_days` on a time-bound memory, and the summarize task passes
// it to insertMemory as the row's date (reason 'model'). The parser between them (llm-parse normalizeSynthesizedArray)
// rebuilt each item from a fixed field list without it, so every extracted time-bound row fell back to the default TTL
// (created_at + 30 d, reason 'default_ttl') whatever the model said. memory-expiry.test.mjs pins the clamp on the save
// path only; this pins the extraction path end to end.
const dataRoot = mkdtempSync(path.join(tmpdir(), 'ccmem-expires-in-days-'));
process.env.CCMEM_TEST_MODE = '1';
process.env.CCMEM_DATA_ROOT = dataRoot;
delete process.env.CCMEM_CONFIG_PATH;
writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
  embedding: { enabled: false },
  summarize: { min_transcript_after_clean: 1, quality_gate: { enabled: false }, content_refiner: { enabled: false } }
}));
test.after(() => rmSync(dataRoot, { recursive: true, force: true }));

const { openDb } = await import('../../scripts/lib/db.mjs');
const { runSummarizePending } = await import('../../scripts/daemon/tasks/summarize-pending.mjs');
const db = openDb();
test.after(() => db.close());
const DAY = 86400000;

async function extract(sessionId, items) {
  const transcriptPath = path.join(dataRoot, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'The freeze lasts until the release ships next week; hold every merge until then.' } })}\n` +
    `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Understood: no merges during the release freeze, which ends next week.' } })}\n`);
  db.prepare(
    `INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at)
     VALUES (?, 'demo/repo', 0, 3, 0, 2, ?)`
  ).run(sessionId, Date.now());
  const taskId = Number(db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status) VALUES ('summarize_pending', ?, ?, ?, 'running')`
  ).run(JSON.stringify({
    session_id: sessionId, transcript_path: transcriptPath, last_message_seq: 2, snapshot_observed_at: Date.now(),
    agent: 'claude-code', llm_output: JSON.stringify({ synthesized: items })
  }), Date.now(), Date.now()).lastInsertRowid);
  await runSummarizePending(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
  return db.prepare('SELECT content, expires_at, expire_reason, created_at FROM memories WHERE session_id = ? ORDER BY id').all(sessionId);
}

test('#568: an extracted time-bound memory is dated by the model\'s expires_in_days, not the default TTL', async () => {
  const [row] = await extract('s-model-date', [{
    content: 'Merges into main are frozen until the release ships.', type: 'rule', scope: 'project', tags: [],
    learned: 'release freeze', temporal_type: 'time-bound', expires_in_days: 7
  }]);
  // mutation: drop expires_in_days in normalizeSynthesizedArray -> 30 d, 'default_ttl'
  assert.deepEqual([row.expires_at - row.created_at, row.expire_reason], [7 * DAY, 'model']);
});

test('#568: a null or non-integer expires_in_days (a strict backend answers null) keeps the default TTL', async () => {
  const rows = await extract('s-null-date', [
    { content: 'The staging cluster is read-only during the migration window.', type: 'fact', scope: 'project', tags: [], learned: 'x', temporal_type: 'time-bound', expires_in_days: null },
    { content: 'Release notes for this cycle are drafted in the wiki, not the repo.', type: 'fact', scope: 'project', tags: [], learned: 'x', temporal_type: 'time-bound', expires_in_days: '7 days' }
  ]);
  for (const row of rows) {
    assert.deepEqual([row.expires_at - row.created_at, row.expire_reason], [30 * DAY, 'default_ttl'], row.content);
  }
});
