import { touchWakeFile } from '../daemon/wake.mjs';
import { inferFromTranscript, inferL25FromTranscript, recordL25Probe } from '../lib/feedback.mjs';
import { loadConfig } from '../lib/config.mjs';
import { getMode } from '../lib/mode.mjs';
import { attributionOf } from '../lib/agents.mjs';
import { resolveProjectKey } from '../lib/project-key.mjs';
import { computeSessionStatsOf, parseTranscriptWindow } from '../lib/transcript.mjs';
import { ensureSummarizeQueued } from '../daemon/tasks/summarize-queue.mjs';

const SHADOW_NOTICE = 'ccmem: mode=shadow (read-only diagnostic — no writes, no inject)\n';

export async function handleStop(db, hookData, deps = {}) {
  const mode = getMode(db);
  if (mode === 'off') {
    return { additionalContext: '' };
  }

  if (mode === 'shadow') {
    process.stderr.write(SHADOW_NOTICE);
    return { additionalContext: '' };
  }

  const agent = hookData.ccmem_agent ?? 'claude-code';
  // #577: the parser choice stays `agent`; what the row and the memory are attributed to is separate.
  const attribution = attributionOf(hookData);
  // #395: one read of the transcript for the whole Stop hook. The stats, the cursor target, both inferences and the
  // L2.5 probe all consume the same tail window (<= 2 MiB); nothing reads the whole file (transcript cursor I7).
  const transcriptWindow = deps.parseTranscript
    ? { entries: deps.parseTranscript(hookData.transcript_path, agent), completeEnd: null, size: null }
    : parseTranscriptWindow(hookData.transcript_path, agent, undefined, deps.io);
  const entries = transcriptWindow.entries;
  // Diagnostics only (spec R5.8): counted over the window; nothing decides on them any more.
  const stats = computeSessionStatsOf(entries);
  const completeEnd = Number.isSafeInteger(transcriptWindow.completeEnd) ? transcriptWindow.completeEnd : null;
  const size = Number.isSafeInteger(transcriptWindow.size) ? transcriptWindow.size : null;

  // The cursor columns (observed_*) belong to the summarize task; Stop moves only the target (R4.6/R5.5):
  // a file now shorter than the target was rewritten, so the target follows it down (the task's reset signal);
  // otherwise the target only grows; a window with no complete line leaves it as it was.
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
      transcript_agent,
      target_byte
    ) VALUES (:sid, :project, :tools, :messages, 0, :messages, :now, :agent, :path, :parser, :complete_end)
    ON CONFLICT(session_id) DO UPDATE SET
      project_key = excluded.project_key,
      tool_calls = excluded.tool_calls,
      message_count = excluded.message_count,
      duration_ms = excluded.duration_ms,
      last_seq = excluded.last_seq,
      updated_at = excluded.updated_at,
      agent = excluded.agent,
      transcript_path = excluded.transcript_path,
      transcript_agent = excluded.transcript_agent,
      target_byte = CASE
        WHEN :complete_end IS NULL THEN session_context.target_byte
        WHEN :size IS NOT NULL AND :size < session_context.target_byte THEN :complete_end
        ELSE max(coalesce(session_context.target_byte, 0), :complete_end)
      END`
  ).run({
    sid: hookData.session_id,
    project: resolveProjectKey(hookData.cwd),
    tools: stats.toolCalls,
    messages: stats.messageCount,
    now: Date.now(),
    agent: attribution ?? null,
    path: hookData.transcript_path ?? null,
    parser: agent,
    complete_end: completeEnd,
    size
  });

  // Tester #496: a Stop carrying no transcript_path cannot ever produce an extraction; the hook is the earliest place
  // that knows, so it queues nothing. Otherwise there is work exactly when the cursor is not at the target (behind it,
  // a legacy cursor still to seed, or past a target that followed a rewritten file down -- the task's reset).
  if (typeof hookData.transcript_path === 'string' && hookData.transcript_path !== '') {
    const cursor = db.prepare('SELECT target_byte, observed_byte FROM session_context WHERE session_id = ?').get(hookData.session_id);
    if (cursor.target_byte !== null && (cursor.observed_byte === null || cursor.observed_byte !== cursor.target_byte)) {
      ensureSummarizeQueued(db, hookData.session_id);
    }
  }

  inferFromTranscript(db, hookData.session_id, hookData.transcript_path, agent, entries);
  inferL25FromTranscript(db, hookData.session_id, hookData.transcript_path, agent, entries);

  try {
    recordL25Probe(db, hookData.session_id, hookData.transcript_path, loadConfig(), agent, entries);
  } catch (e) {
    // Pure observation — never let it affect the Stop hook's real work.
    process.stderr.write(`ccmem: l25 probe skipped (${e.message})\n`);
  }

  touchWakeFile();

  // #576: the agent on the metrics line (the stop hook writes no recent_injections/memory_feedback row).
  return { additionalContext: '' };
}
