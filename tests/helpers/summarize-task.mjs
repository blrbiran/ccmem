// Transcript cursor (spec 2026-12-18, rev5): a summarize_pending row names only its session; the transcript, its parser,
// the attribution and the target live on session_context. Arrange only: nothing here asserts, and nothing is imported
// from scripts/, so a test still sets CCMEM_DATA_ROOT before the code under test loads.
import { statSync } from 'node:fs';

// Points the session at `transcriptPath` with a fresh cursor (observed 0, target = the file's size) and inserts one
// summarize_pending row for it. Re-seeding a session starts it over, so a test can extract the same transcript again.
export function seedSummarizeTask(db, {
  sessionId,
  transcriptPath,
  agent = 'claude-code',
  parser = agent,
  projectKey = 'demo/repo',
  updatedAt = Date.now(),
  status = 'running',
  id = null
}) {
  db.prepare(
    `INSERT INTO session_context (session_id, project_key, tool_calls, message_count, duration_ms, last_seq, updated_at,
       agent, transcript_path, transcript_agent, target_byte, observed_byte)
     VALUES (?, ?, 0, 3, 0, 2, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(session_id) DO UPDATE SET project_key = excluded.project_key, updated_at = excluded.updated_at,
       agent = excluded.agent, transcript_path = excluded.transcript_path, transcript_agent = excluded.transcript_agent,
       target_byte = excluded.target_byte, observed_byte = 0, observed_fp = NULL, observed_tail = NULL, observed_failures = 0`
  ).run(sessionId, projectKey, updatedAt, agent, transcriptPath, parser, statSync(transcriptPath).size);
  const inserted = db.prepare(
    `INSERT INTO tasks (id, type, payload, scheduled_for, enqueued_at, status) VALUES (?, 'summarize_pending', ?, ?, ?, ?)`
  ).run(id, JSON.stringify({ session_id: sessionId }), Date.now(), Date.now(), status);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id ?? inserted.lastInsertRowid);
}

// A callModel seam (R5.9) answering `outputs` in order (objects as JSON), recording every prompt in `.prompts`.
export function modelAnswering(...outputs) {
  const prompts = [];
  const callModel = async (prompt) => {
    prompts.push(prompt);
    if (!outputs.length) throw new Error('model answers exhausted');
    const next = outputs.shift();
    return typeof next === 'string' ? next : JSON.stringify(next);
  };
  callModel.prompts = prompts;
  return callModel;
}
