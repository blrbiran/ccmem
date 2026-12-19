import * as fs from 'node:fs';
import { writeAudit } from '../../lib/audit.mjs';
import { runInTransaction } from '../../lib/db.mjs';
import { lastCompleteLineEnd } from '../../lib/transcript.mjs';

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

// Transcript cursor R5.5/R6.1: the one rule that moves session_context.target_byte, used inside Stop's upsert and the
// lost-Stop sweep's update (bind :complete_end, the transcript's last complete-line end or NULL, and :size, its size).
// No complete line leaves the target as it was; a file now shorter than the target was rewritten, so the target
// follows it down (the task's reset signal); otherwise the target only grows.
export const NEXT_TARGET_BYTE_SQL = `CASE
        WHEN :complete_end IS NULL THEN session_context.target_byte
        WHEN :size IS NOT NULL AND :size < session_context.target_byte THEN :complete_end
        ELSE max(coalesce(session_context.target_byte, 0), :complete_end)
      END`;

/**
 * R6.1: there is work exactly when the session has a target and its cursor is not at it (behind it, a legacy cursor
 * still to seed, or past a target that followed a rewritten file down -- the task's reset). Returns whether it queued.
 */
export function queueIfBehindTarget(db, sessionId, options) {
  const cursor = db.prepare('SELECT target_byte, observed_byte FROM session_context WHERE session_id = ?').get(String(sessionId));
  if (!cursor || cursor.target_byte === null || cursor.observed_byte === cursor.target_byte) return false;
  ensureSummarizeQueued(db, sessionId, options);
  return true;
}

export const STOP_SWEEP_DEFAULTS = Object.freeze({ quiet_ms: 60 * 60_000, lookback_ms: 72 * 60 * 60_000 });

function positiveMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Transcript cursor Rev6: a session whose last Stop was lost (its write dropped on a locked database, or a turn that
 * ended without one) has text after its target that nothing would ever queue. For each session quiet for `quiet_ms`
 * (no hook, and the transcript itself unwritten that long) within `lookback_ms`, whose transcript grew past its
 * target, this does what that Stop would have: the target moves by NEXT_TARGET_BYTE_SQL and the session is queued.
 * The update holds only while `updated_at` is still the value read, so a hook that ran meanwhile (a live Stop) wins.
 * Every hook registers the transcript (Rev7), so this also finds a session none of whose Stops ran; a legacy row
 * (no cursor yet) is swept like any other and its task seeds it as for a first Stop (Rev7 R7.R5).
 * Returns { candidates, advanced }.
 */
export function sweepLostStops(db, { now = Date.now(), quietMs, lookbackMs, io = fs } = {}) {
  const quiet = positiveMs(quietMs, STOP_SWEEP_DEFAULTS.quiet_ms);
  const lookback = positiveMs(lookbackMs, STOP_SWEEP_DEFAULTS.lookback_ms);
  const candidates = db.prepare(
    `SELECT session_id, transcript_path, target_byte, updated_at FROM session_context
     WHERE updated_at >= ? AND updated_at <= ?
       AND transcript_path IS NOT NULL AND transcript_path <> ''`
  ).all(now - lookback, now - quiet);
  let advanced = 0;
  for (const row of candidates) {
    let completeEnd;
    let size;
    try {
      const stat = io.statSync(row.transcript_path);
      size = stat.size;
      // Unchanged since its target, or still being written (a long turn, not a lost Stop).
      if (size === row.target_byte || now - stat.mtimeMs < quiet) continue;
      completeEnd = lastCompleteLineEnd(row.transcript_path, size, { io });
    } catch {
      continue; // gone or unreadable: the task reports a missing file if it is ever queued
    }
    if (completeEnd === null || completeEnd === row.target_byte) continue;
    const moved = runInTransaction(db, () => {
      const updated = db.prepare(
        `UPDATE session_context SET target_byte = ${NEXT_TARGET_BYTE_SQL}
         WHERE session_id = :sid AND updated_at = :seen
         RETURNING target_byte`
      ).get({ sid: row.session_id, seen: row.updated_at, complete_end: completeEnd, size });
      if (!updated || updated.target_byte === row.target_byte) return false;
      writeAudit(db, 'summarize_stop_swept', null, {
        session_id: row.session_id, from_byte: row.target_byte, to_byte: updated.target_byte, size
      });
      queueIfBehindTarget(db, row.session_id, { now });
      return true;
    });
    if (moved) advanced += 1;
  }
  return { candidates: candidates.length, advanced };
}
