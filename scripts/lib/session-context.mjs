/**
 * Transcript cursor Rev7 (spec 2026-12-18-transcript-cursor-design.md, Rev7 + review): every hook says where the
 * session's transcript is; the daemon is its only reader by cursor, and Stop is only a "look now" hint. A dropped hook
 * write then delays extraction instead of losing it: the lost-Stop sweep (Rev6) finds any registered session whose file
 * grew past its target.
 */

/**
 * The one rule for the path columns in a session_context upsert's conflict clause (Rev7 R7.R1): a hook that carried a
 * path replaces it (with the parser that reads it); a hook without one never clears it. Used by `registerSession` and by
 * Stop's own upsert. The statement must name its inserted values `transcript_path` and `transcript_agent`.
 */
export const TRANSCRIPT_PATH_ASSIGN = `transcript_path = CASE WHEN excluded.transcript_path IS NULL THEN session_context.transcript_path
        ELSE excluded.transcript_path END,
      transcript_agent = CASE WHEN excluded.transcript_path IS NULL THEN session_context.transcript_agent
        ELSE excluded.transcript_agent END`;

/** A usable transcript path from a hook's input, or null. */
export function transcriptPathOf(hookData) {
  const value = hookData?.transcript_path;
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * SessionStart and UserPromptSubmit: the session's identity and, when the hook carried one, its transcript (R7.1).
 * Never touches `target_byte` or any `observed_*` column (those belong to Stop, the sweep and the task).
 */
export function registerSession(db, { sessionId, projectKey, attribution, transcriptPath, parser }) {
  if (!sessionId) {
    return;
  }
  const path = typeof transcriptPath === 'string' && transcriptPath !== '' ? transcriptPath : null;
  db.prepare(
    `INSERT INTO session_context (
      session_id,
      project_key,
      tool_calls,
      message_count,
      duration_ms,
      last_seq,
      updated_at,
      agent,
      transcript_path,
      transcript_agent
    ) VALUES (?, ?, 0, 0, 0, 0, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      project_key = excluded.project_key,
      updated_at = excluded.updated_at,
      agent = excluded.agent,
      ${TRANSCRIPT_PATH_ASSIGN}`
  ).run(sessionId, projectKey, Date.now(), attribution, path, path === null ? null : parser);
}

/** What a hook registers, from its input: the one place that names the parser (`--agent`, default Claude Code). */
export function sessionOf(hookData, projectKey, attribution) {
  return {
    sessionId: hookData?.session_id,
    projectKey,
    attribution,
    transcriptPath: transcriptPathOf(hookData),
    parser: hookData?.ccmem_agent ?? 'claude-code'
  };
}
