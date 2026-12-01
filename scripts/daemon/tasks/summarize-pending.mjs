import { storableAgent } from '../../lib/agents.mjs';
import { callClaudeP } from '../claude-p.mjs';
import { writeAudit } from '../../lib/audit.mjs';
import { dedupCheck } from '../../lib/dedup.mjs';
import { vecToBlob } from '../../lib/embedding/cosine.mjs';
import { getProvider } from '../../lib/embedding/provider.mjs';
import { cleanTranscript } from '../../lib/transcript-cleaner.mjs';
import { checkQuality } from '../../lib/quality-gate.mjs';
import { parseLlmJson } from '../../lib/llm-parse.mjs';
import { insertMemory } from '../../lib/cmd/save.mjs';
import { extractEntryText, parseTranscript, parseTranscriptByteRange } from '../../lib/transcript.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { refineContentToLimit } from '../../lib/content-refiner.mjs';

const TRANSCRIPT_EXCERPT_MAX_FALLBACK = 4000;
export const SUMMARIZE_PENDING_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['synthesized'],
  properties: {
    synthesized: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        // Tester #446: `learned` is what the memory established -- the field a calibration task
        // compares against the transcript. Requiring it is what makes summary_meta non-empty.
        required: ['content', 'type', 'scope', 'tags', 'learned'],
        properties: {
          content: { type: 'string' },
          type: { enum: ['rule', 'fact', 'episode'] },
          scope: { enum: ['project', 'global'] },
          tags: {
            type: 'array',
            items: { type: 'string' }
          },
          investigated: { type: 'string' },
          learned: { type: 'string' },
          completed: { type: 'string' },
          next_steps: { type: 'string' },
          temporal_type: { enum: ['permanent', 'temporary', 'time-bound'] },
          // #568: days from now until a time-bound memory stops being true; insertMemory clamps it to 1-365.
          expires_in_days: { type: 'integer' }
        }
      }
    }
  }
};

function readTranscriptExcerpt(transcriptPath, lastMessageSeq, maxChars, agent, transcriptWindow) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : TRANSCRIPT_EXCERPT_MAX_FALLBACK;
  // lastMessageSeq counts entries of this same parser's output (see
  // countTranscriptLines), so the slice lines up for every agent.
  const entries = (transcriptWindow
    ? parseTranscriptByteRange(
        transcriptPath,
        agent,
        transcriptWindow.startByte,
        transcriptWindow.endByte,
        transcriptWindow.completeLinesOnly
      )
    : parseTranscript(transcriptPath, agent)
  ).slice(0, lastMessageSeq);
  const lines = entries
    .map((entry) => {
      const text = extractEntryText(entry).trim();
      if (!text) {
        return null;
      }
      return `${entry.type ?? 'unknown'}: ${text}`;
    })
    .filter(Boolean);

  const joined = lines.join('\n');
  return {
    entryCount: entries.length,
    excerpt: joined.length <= limit ? joined : joined.slice(-limit)
  };
}

export function buildSummarizePrompt(transcript) {
  return [
    'You are a memory extraction assistant.',
    'Extract durable cross-session memories as JSON.',
    'Return an array or an object with a synthesized array.',
    'Before extracting each candidate, apply this cross-session test:',
    '  "Would a FRESH coding-agent session (no prior context) benefit from knowing this?"',
    '  - YES -> extract: user preferences, project conventions, recurring patterns, architectural decisions, tool chain choices, workflow rules',
    '  - NO  -> skip: one-time commands, debugging steps that led to a fix, test run results, version/schema numbers, commit messages, file edit sequences, build output summaries',
    'Additional DO NOT extract rules:',
    '  - Test pass/fail counts (for example "961/961 pass")',
    '  - Schema/version numbers',
    '  - Commit hashes or PR numbers',
    '  - "Fixed bug X by doing Y" unless Y reveals a durable convention',
    '  - Environment/setup failures (missing binary, command not found, not installed,',
    '    unconfigured tool). Record the FIX (what to install/configure) under an existing',
    '    convention instead — never record the failure itself.',
    '  - Negative assertions about tools ("X does not work", "X is unavailable").',
    '    These harden into refusals the agent cites against itself long after the',
    '    problem was fixed.',
    'Do NOT extract implementation churn, test-only results, commit info, version bumps, or one-off debugging notes.',
    'For each memory also say (both fields are short, one sentence each):',
    '  - "learned": what this session established that a fresh session should know (the durable claim).',
    '  - "investigated": what was looked at to establish it (files, commands, sources).',
    '    Both are stored beside the memory and are what lets it be checked later; they are not the memory text.',
    '',
    transcript
  ].join('\n');
}

function hasConfiguredClaudeBridge() {
  return typeof process.env.CCMEM_CLAUDE_P_COMMAND === 'string' || typeof process.env.CCMEM_CLAUDE_P_ARGS_JSON === 'string';
}

function shouldUseClaudeBridge(payload) {
  if (typeof payload.llm_output === 'string') {
    return true;
  }
  if (hasConfiguredClaudeBridge()) {
    return true;
  }
  return process.env.CCMEM_TEST_MODE !== '1';
}

function newerSnapshotClause(payload) {
  const observedAt = Number(payload.snapshot_observed_at);
  if (Number.isFinite(observedAt)) {
    return {
      sql: `(json_extract(payload, '$.snapshot_observed_at') > ?
        OR (json_extract(payload, '$.snapshot_observed_at') = ? AND id > ?))`,
      params: [observedAt, observedAt, payload.task_id]
    };
  }
  return {
    sql: `(json_extract(payload, '$.snapshot_observed_at') IS NOT NULL
      OR (json_extract(payload, '$.snapshot_observed_at') IS NULL
        AND (json_extract(payload, '$.last_message_seq') > ?
          OR (json_extract(payload, '$.last_message_seq') = ? AND id > ?))))`,
    params: [Number(payload.last_message_seq ?? 0), Number(payload.last_message_seq ?? 0), payload.task_id]
  };
}

function olderSnapshotClause(payload) {
  const observedAt = Number(payload.snapshot_observed_at);
  if (Number.isFinite(observedAt)) {
    return `(json_extract(payload, '$.snapshot_observed_at') IS NULL
      OR json_extract(payload, '$.snapshot_observed_at') < ?
      OR (json_extract(payload, '$.snapshot_observed_at') = ? AND id < ?))`;
  }
  return `(json_extract(payload, '$.snapshot_observed_at') IS NULL
    AND json_extract(payload, '$.last_message_seq') < ?)`;
}

function olderSnapshotParams(taskId, payload) {
  const observedAt = Number(payload.snapshot_observed_at);
  if (Number.isFinite(observedAt)) {
    return [observedAt, observedAt, taskId];
  }
  return [Number(payload.last_message_seq ?? 0)];
}

function supersedeIfNewerTaskExists(db, taskId, payload) {
  const sessionId = payload.session_id;
  const newer = newerSnapshotClause({ ...payload, task_id: taskId });
  const row = db.prepare(
    `SELECT id
     FROM tasks
     WHERE type = 'summarize_pending'
       AND status IN ('queued', 'running')
       AND json_extract(payload, '$.session_id') = ?
       AND ${newer.sql}
     LIMIT 1`
  ).get(sessionId, ...newer.params);

  if (!row) {
    return false;
  }

  db.prepare(
    `UPDATE tasks
     SET status = 'superseded', finished_at = ?
     WHERE id = ?`
  ).run(Date.now(), taskId);
  writeAudit(db, 'summarize_pending_superseded', null, {
    task_id: taskId,
    session_id: sessionId,
    last_message_seq: payload.last_message_seq,
    snapshot_observed_at: payload.snapshot_observed_at ?? null,
    newer_task_id: row.id
  });
  return true;
}

function uniqueTags(tags) {
  return [...new Set((tags ?? []).map((tag) => String(tag)))];
}

function buildSummaryMeta(item) {
  const meta = {};
  for (const [key, value] of [
    ['investigated', item?.investigated],
    ['learned', item?.learned],
    ['completed', item?.completed],
    ['next_steps', item?.next_steps]
  ]) {
    if (typeof value === 'string' && value.trim()) {
      meta[key] = value.trim();
    }
  }

  return Object.keys(meta).length ? JSON.stringify(meta) : null;
}

export async function runSummarizePending(db, task) {
  const payload = JSON.parse(task.payload ?? '{}');
  const sessionId = payload.session_id;
  const transcriptPath = payload.transcript_path;
  const lastMessageSeq = Number(payload.last_message_seq ?? 0);
  const now = Date.now();
  const cfg = loadConfig();

  if (!sessionId || !transcriptPath || !Number.isFinite(lastMessageSeq)) {
    // Tester #496: this used to return silently, and the daemon then recorded the
    // row 'success' -- counting an extraction that never happened. The sentinel is
    // what makes the settle say 'skipped'; the audit keeps the row diagnosable.
    writeAudit(db, 'summarize_pending_bad_payload', null, { task_id: task.id });
    return { skipped: 'no-transcript' };
  }

  db.prepare(
    `UPDATE tasks
     SET status = 'superseded', finished_at = ?
     WHERE type = 'summarize_pending'
       AND status IN ('queued', 'running')
       AND id <> ?
       AND json_extract(payload, '$.session_id') = ?
       AND ${olderSnapshotClause(payload)}`
  ).run(now, task.id, sessionId, ...olderSnapshotParams(task.id, payload));

  if (supersedeIfNewerTaskExists(db, task.id, payload)) {
    return;
  }

  const ctx = db.prepare(
    `SELECT project_key, message_count, tool_calls, agent
     FROM session_context
     WHERE session_id = ?`
  ).get(sessionId);

  if (ctx && ctx.message_count < 2) {
    writeAudit(db, 'summarize_pending_skipped', null, {
      task_id: task.id,
      session_id: sessionId,
      reason: 'short_session'
    });
    // Tester #496 (remaining): this used to return normally, so runTask recorded
    // the row 'success' -- an extraction that never happened. Input this task
    // could not use is a skip, and the sentinel is what makes the settle say so.
    return { skipped: 'short_session' };
  }

  const window = payload.transcript_window;
  if (window?.complete === false) {
    writeAudit(db, 'summarize_pending_skipped', null, {
      task_id: task.id,
      session_id: sessionId,
      reason: 'incomplete-snapshot'
    });
    // Tester #496 (remaining): the Stop hook could not read the whole snapshot it
    // queued, so this run saw an unusable input. Skipped, never success.
    return { skipped: 'incomplete-snapshot' };
  }

  // Tasks queued before the agent was recorded carry neither field: Claude Code.
  const agent = payload.agent ?? ctx?.agent ?? 'claude-code';
  // #577: the parser is `agent`; the memory's origin is the attribution the hook queued. A task from an older build has
  // no origin_agent key and keeps today's meaning. Either way only a value the origin_agent CHECK admits is written.
  const originAgent = storableAgent(Object.hasOwn(payload, 'origin_agent') ? payload.origin_agent : agent);
  const transcript = readTranscriptExcerpt(
    transcriptPath,
    lastMessageSeq,
    Number(cfg.summarize?.transcript_excerpt_max),
    agent,
    window
  );
  if (!transcript.excerpt) {
    writeAudit(db, 'summarize_pending_skipped', null, {
      task_id: task.id,
      session_id: sessionId,
      reason: 'empty_transcript'
    });
    // Tester #496 (remaining): an empty excerpt is missing input, not an
    // extraction -- it must settle skipped, not success.
    return { skipped: 'empty_transcript' };
  }

  const cleanerCfg = cfg.summarize?.transcript_cleaner ?? {};
  const cleanerEnabled = cleanerCfg.enabled !== false;
  const cleanedResult = cleanerEnabled
    ? cleanTranscript(transcript.excerpt, cleanerCfg)
    : {
        cleaned: transcript.excerpt,
        rules_hit: [],
        before: transcript.excerpt.length,
        after: transcript.excerpt.length
      };

  if (cleanedResult.rules_hit.length > 0) {
    writeAudit(db, 'transcript_cleaned', null, {
      session_id: sessionId,
      before_chars: cleanedResult.before,
      after_chars: cleanedResult.after,
      rules_hit: cleanedResult.rules_hit,
      stripped_pct: cleanedResult.before > 0
        ? Math.round((1 - (cleanedResult.after / cleanedResult.before)) * 100)
        : 0
    });
  }

  const minAfterClean = Number(cfg.summarize?.min_transcript_after_clean ?? 200);
  if (cleanedResult.cleaned.length < (Number.isFinite(minAfterClean) ? minAfterClean : 200)) {
    writeAudit(db, 'summarize_skipped_empty_after_clean', null, {
      session_id: sessionId,
      after_chars: cleanedResult.cleaned.length
    });
    // Tester #496 (remaining): the cleaner left too little to extract from; no
    // model call is made, so this is a skip with a named reason, not a success.
    return { skipped: 'empty-after-clean' };
  }

  let llmOutput = null;
  if (shouldUseClaudeBridge(payload)) {
    llmOutput = await callClaudeP(buildSummarizePrompt(cleanedResult.cleaned), {
      taskType: 'summarize_pending',
      jsonSchema: SUMMARIZE_PENDING_JSON_SCHEMA,
      mockOutput: payload.llm_output
    });
  }

  if (supersedeIfNewerTaskExists(db, task.id, payload)) {
    return;
  }

  if (!llmOutput) {
    writeAudit(db, 'summarize_pending_stub', null, {
      task_id: task.id,
      session_id: sessionId,
      last_message_seq: lastMessageSeq,
      project_key: ctx?.project_key ?? null,
      message_count: ctx?.message_count ?? null,
      tool_calls: ctx?.tool_calls ?? null,
      transcript_entry_count: transcript.entryCount,
      transcript_excerpt: cleanedResult.cleaned
    });
    return;
  }

  const parsedItems = parseLlmJson(llmOutput, { skipTruncate: true });
  const gateCfg = cfg.summarize?.quality_gate ?? {};
  const gateEnabled = gateCfg.enabled !== false;
  const items = [];

  for (const item of parsedItems) {
    const refined = await refineContentToLimit(item.content, {
      enabled: cfg.summarize?.content_refiner?.enabled !== false,
      maxChars: Number(cfg.save?.max_chars_per_memory ?? 500),
      taskType: 'summarize_pending',
      mockOutputs: payload.refiner_llm_outputs
    });
    if (!refined.ok) {
      // Too long and not rewritable: keep it out of memory rather than store a
      // slice, and keep the full text in the audit so nothing is lost (spec A2).
      writeAudit(db, 'summarize_refine_rejected', null, {
        session_id: sessionId,
        reason: refined.reason,
        content: refined.content
      });
      continue;
    }
    const normalizedItem = { ...item, content: refined.content };

    if (!gateEnabled) {
      items.push(normalizedItem);
      continue;
    }

    const verdict = checkQuality(normalizedItem.content, gateCfg);
    if (!verdict.pass) {
      writeAudit(db, 'quality_gate_reject', null, {
        reason: verdict.reason,
        content_excerpt: String(normalizedItem.content ?? '').slice(0, 80)
      });
      continue;
    }

    items.push(normalizedItem);
  }

  const provider = getProvider(cfg);
  if (provider) {
    try {
      await provider.load(cfg);
    } catch {}
  }

  const insertedIds = [];
  let skippedCount = 0;

  for (const item of items) {
    let contentVec = null;
    let embeddingBlob = null;

    if (provider?.isLoaded()) {
      try {
        [contentVec] = await provider.embed([item.content], cfg);
        embeddingBlob = contentVec ? vecToBlob(contentVec) : null;
      } catch {}
    }

    const scope = item.scope === 'global' ? 'global' : 'project';
    const projectKey = scope === 'global' ? null : (ctx?.project_key ?? null);
    const duplicate = dedupCheck(db, {
      content: item.content,
      scope,
      projectKey,
      contentVec
    }, cfg);
    if (duplicate.duplicate) {
      skippedCount += 1;
      continue;
    }

    try {
      const inserted = await insertMemory(db, {
        cwd: process.cwd(),
        content: item.content,
        scope,
        type: item.type,
        source: 'auto_inferred',
        projectKey,
        tags: uniqueTags(item.tags),
        embedSync: false,
        embeddingBlob,
        summaryMeta: buildSummaryMeta(item),
        temporalType: item.temporal_type ?? null,
        // #568: the model's day count dates a time-bound row only; for any other type it means nothing.
        ...(item.temporal_type === 'time-bound' && item.expires_in_days != null ? { expiresInDays: item.expires_in_days } : {}),
        originAgent,
        // Tester #446: the row names the session and transcript it came from, so a later calibration
        // task can check it against what was actually said (and say so when the transcript is gone).
        provenance: { sessionId, transcriptPath }
      });
      insertedIds.push(inserted.id);
    } catch (error) {
      if (error?.code === 'CCMEM_NO_INSERT') {
        skippedCount += 1;
        continue;
      }
      if (error?.ccmemInsertFailure === true && Number.isInteger(error.errcode) && error.errcode > 0) {
        const sqliteCode = typeof error.code === 'string' ? error.code : 'unknown';
        const safeError = Object.assign(
          new Error(`SQLite insert failed (sqlite_code=${sqliteCode}, sqlite_errcode=${error.errcode})`),
          { code: sqliteCode, errcode: error.errcode }
        );
        try {
          writeAudit(db, 'summarize_pending_insert_failed', null, {
            task_id: task.id,
            session_id: sessionId,
            sqlite_code: sqliteCode,
            sqlite_errcode: error.errcode
          });
        } catch {
          throw safeError;
        }
        throw safeError;
      }
      skippedCount += 1;
    }
  }

  writeAudit(db, 'summarize_pending_applied', null, {
    task_id: task.id,
    session_id: sessionId,
    last_message_seq: lastMessageSeq,
    inserted_count: insertedIds.length,
    skipped_count: skippedCount,
    transcript_entry_count: transcript.entryCount,
    transcript_excerpt: cleanedResult.cleaned
  });
}
