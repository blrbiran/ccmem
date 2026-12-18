// Transcript cursor spec R2.1/R3.1: the one writer of queued summarize_pending rows. A queued row says only "this
// session has work"; what the work is lives on session_context (target_byte vs observed_byte), so there is never a
// second queued row per session (the partial unique index of migration 025) and never a stale payload. Every path that
// wants a session summarized -- Stop, a retry, a task that yields or defers, `admin cron run`, the daemon's startup
// sweep -- calls this; none inserts a row or flips a status to 'queued' by itself.
//
// Merge policy (R3.1), decided here once:
//   - with a `mark` (a backoff: backend unavailable or exhausted, a counted chunk failure): scheduled_for = max,
//     attempts = max, error_excerpt = coalesce(new, old) -- a retry never runs earlier than its backoff;
//   - without one (a Stop, a yield, a deferral, a sweep): scheduled_for = min(existing, new) unless the queued row
//     already carries a backoff mark -- a Stop never shortens a backoff, and new text never waits behind a deferral.
const UPSERT_SQL = `
  INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status, attempts, error_excerpt)
  VALUES ('summarize_pending', json_object('session_id', :sid), :scheduled, :now, 'queued', :attempts, :mark)
  ON CONFLICT (json_extract(payload, '$.session_id')) WHERE type = 'summarize_pending' AND status = 'queued'
  DO UPDATE SET
    scheduled_for = CASE
      WHEN excluded.error_excerpt IS NOT NULL THEN max(tasks.scheduled_for, excluded.scheduled_for)
      WHEN tasks.error_excerpt IS NOT NULL THEN tasks.scheduled_for
      ELSE min(tasks.scheduled_for, excluded.scheduled_for)
    END,
    attempts = max(tasks.attempts, excluded.attempts),
    error_excerpt = coalesce(excluded.error_excerpt, tasks.error_excerpt)
  RETURNING id`;
const QUEUED_SQL = `
  SELECT id FROM tasks
  WHERE type = 'summarize_pending' AND status = 'queued' AND json_extract(payload, '$.session_id') = ?`;

/** Queue (or merge into) the one summarize_pending row of a session. Returns { taskId, inserted }. */
export function ensureSummarizeQueued(db, sessionId, { scheduledFor, attempts = 0, mark = null, now = Date.now() } = {}) {
  const existing = db.prepare(QUEUED_SQL).get(String(sessionId));
  const row = db.prepare(UPSERT_SQL).get({
    sid: String(sessionId),
    scheduled: Number.isFinite(scheduledFor) ? scheduledFor : now,
    now,
    attempts,
    mark
  });
  return { taskId: Number(row.id), inserted: !existing };
}

/**
 * R2.1: at daemon startup every session whose cursor is behind its target gets a queued row -- the reclaim of a task a
 * dead daemon left running, and any work whose row was lost, resume here. A legacy cursor (observed_byte NULL) with a
 * target -- migration 025 set one from the session's queued or running legacy row -- is queued so its first task seeds
 * it; a session with no target waits for its next Stop (R3.2).
 */
export function sweepSummarizeBacklog(db, now = Date.now()) {
  const sessions = db.prepare(
    `SELECT session_id FROM session_context
     WHERE (observed_byte < target_byte OR (observed_byte IS NULL AND target_byte IS NOT NULL))
       AND transcript_path IS NOT NULL AND transcript_path <> ''`
  ).all();
  for (const { session_id: sessionId } of sessions) ensureSummarizeQueued(db, sessionId, { now });
  return sessions.length;
}
