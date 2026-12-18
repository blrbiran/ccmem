import { storableAgent } from '../../lib/agents.mjs';
import { callClaudeP } from '../claude-p.mjs';
import { writeAudit } from '../../lib/audit.mjs';
import { dedupCheck } from '../../lib/dedup.mjs';
import { vecToBlob } from '../../lib/embedding/cosine.mjs';
import { getProvider } from '../../lib/embedding/provider.mjs';
import { cleanTranscript } from '../../lib/transcript-cleaner.mjs';
import { checkQuality } from '../../lib/quality-gate.mjs';
import { parseLlmJson, parseRawLlmOutput } from '../../lib/llm-parse.mjs';
import { insertMemory } from '../../lib/cmd/save.mjs';
import { parseTranscript, parseTranscriptByteRange } from '../../lib/transcript.mjs';
import { conversationText } from '../../lib/transcripts/conversation.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { refineContentToLimit } from '../../lib/content-refiner.mjs';
import { classifyOp, convergeMode, readShownSet, restateInShadow, writeShadowAudit } from '../../lib/converge.mjs';
import { currentEmbeddingSig } from '../../lib/embedding/signature.mjs';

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

// #570 (spec 2026-12-02-extraction-judged-usage-design.md, Revision 1): the same extraction call also says which
// injected memories the agent applied. Only passed when there are candidates (R1.2: codex's strict schema makes every
// optional field required, so a call without candidates keeps today's schema byte for byte).
export const SUMMARIZE_PENDING_JUDGED_JSON_SCHEMA = {
  ...SUMMARIZE_PENDING_JSON_SCHEMA,
  properties: {
    ...SUMMARIZE_PENDING_JSON_SCHEMA.properties,
    used_memory_ids: { type: 'array', items: { type: 'integer' } }
  }
};
// Write-time convergence (spec 2026-12-18-write-time-convergence-design.md §3.1): with a non-empty shown set (shadow
// mode only) each item may name a shown memory it restates or replaces. Without one the schema stays today's, byte for
// byte, as R1.2 does for the judgment field.
function withConvergeFields(schema) {
  const items = schema.properties.synthesized.items;
  return {
    ...schema,
    properties: {
      ...schema.properties,
      synthesized: {
        ...schema.properties.synthesized,
        items: {
          ...items,
          properties: {
            ...items.properties,
            same_as: { type: 'integer' },
            replaces: { type: 'integer' },
            kind: { enum: ['refine', 'contradict'] }
          }
        }
      }
    }
  };
}
export const SUMMARIZE_PENDING_CONVERGE_JSON_SCHEMA = withConvergeFields(SUMMARIZE_PENDING_JSON_SCHEMA);
export const SUMMARIZE_PENDING_JUDGED_CONVERGE_JSON_SCHEMA = withConvergeFields(SUMMARIZE_PENDING_JUDGED_JSON_SCHEMA);
export const SUMMARIZE_USED_CANDIDATES_MAX = 50;
const USED_CANDIDATE_TEXT_MAX = 200;
const JUDGED = 'judged_by_extraction';
const USED = 'used_by_extraction';

function parseIdList(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.map(Number).filter(Number.isInteger) : [];
  } catch {
    return [];
  }
}

function extractionRow(db, sessionId, outcome) {
  return db.prepare(
    `SELECT id, injected_ids, recorded_at
     FROM memory_feedback
     WHERE session_id = ? AND injection_source = 'summarize_pending' AND outcome = ?
     ORDER BY id ASC
     LIMIT 1`
  ).get(sessionId, outcome);
}

/**
 * R1.1: the excerpt is the last ~4,000 chars, so only injections made since this session's previous judgment (the
 * judged row's recorded_at) and at or before this task's snapshot are judged -- "used" means applied in the turns the
 * extractor saw. Newest injection first, distinct ids that still exist in memories, capped.
 */
function readUsedCandidates(db, sessionId, snapshotAt) {
  const judgedThrough = Number(extractionRow(db, sessionId, JUDGED)?.recorded_at ?? -Infinity);
  const injections = db.prepare(
    `SELECT mem_ids
     FROM recent_injections
     WHERE session_id = ? AND created_at > ? AND created_at <= ?
     ORDER BY created_at DESC, id DESC`
  ).all(sessionId, judgedThrough, snapshotAt);
  const exists = db.prepare('SELECT content FROM memories WHERE id = ?');
  const candidates = [];
  const seen = new Set();
  for (const injection of injections) {
    for (const id of parseIdList(injection.mem_ids)) {
      if (candidates.length >= SUMMARIZE_USED_CANDIDATES_MAX) {
        return candidates;
      }
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      const memory = exists.get(id);
      if (memory) {
        const fullContent = String(memory.content ?? '');
        // fullContent is never put in the prompt; convergence digests it (C4) and knows the shown text was cut.
        candidates.push({ id, content: fullContent.slice(0, USED_CANDIDATE_TEXT_MAX), fullContent });
      }
    }
  }
  return candidates;
}

// The judged ids the model returned, kept only when the answer is an object carrying the field as an array (R1.2:
// null is absent; R1.3: a bare array carries no field). null = no judgment, never "judged unused".
function readUsedIds(llmOutput, candidates) {
  const parsed = parseRawLlmOutput(llmOutput);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.used_memory_ids)) {
    return null;
  }
  const allowed = new Set(candidates.map((candidate) => candidate.id));
  return [...new Set(parsed.used_memory_ids.filter((id) => Number.isInteger(id) && allowed.has(id)))];
}

// R1.5/R1.6: one judged row (the ids asked about) and one used row per session, merged by union in one transaction;
// recorded_at moves to the snapshot the judgment covered, which is also where the next judgment starts.
function recordJudgment(db, { sessionId, agent, snapshotAt, judgedIds, usedIds }) {
  const merge = (outcome, ids) => {
    const existing = extractionRow(db, sessionId, outcome);
    if (existing) {
      const union = [...new Set([...parseIdList(existing.injected_ids), ...ids])];
      db.prepare('UPDATE memory_feedback SET injected_ids = ?, recorded_at = ? WHERE id = ?')
        .run(JSON.stringify(union), Math.max(Number(existing.recorded_at), snapshotAt), existing.id);
      return;
    }
    db.prepare(
      `INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, outcome_locked, evidence, agent, recorded_at)
       VALUES (?, 'summarize_pending', ?, ?, 1, 'extraction', ?, ?)`
    ).run(sessionId, JSON.stringify(ids), outcome, agent, snapshotAt);
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    merge(JUDGED, judgedIds);
    if (usedIds.length) {
      merge(USED, usedIds);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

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
      // #746: only the user's prompts and the agent's prose are extraction input (one boundary per host).
      const turn = conversationText(entry, agent);
      return turn ? `${turn.role}: ${turn.text}` : null;
    })
    .filter(Boolean);

  const joined = lines.join('\n');
  return {
    entryCount: entries.length,
    excerpt: joined.length <= limit ? joined : joined.slice(-limit)
  };
}

// `converge` (shadow mode, non-empty shown set only): { sessionEntries } -- this session's own rows, listed in full.
function convergeSection(converge) {
  if (!converge) {
    return [];
  }
  const entries = converge.sessionEntries ?? [];
  return [
    ...(entries.length
      ? ['', 'Memories this session already saved (id: text):', ...entries.map((entry) => `m${entry.id}: ${entry.text.replace(/\s+/g, ' ')}`)]
      : []),
    '',
    'Every m<id> listed above is a memory that is already stored. For each memory you extract:',
    '  - if it says what a listed memory already says, still return it, with "same_as" set to that id;',
    '  - "same_as" only when nothing in it is new: if it adds detail to, narrows or corrects a listed memory, do not set "same_as";',
    ...(entries.length
      ? [
          '  - if it is a newer, more complete or corrected version of a memory this session already saved, set "replaces"',
          '    to that id and "kind" to "refine" (adds or narrows detail) or "contradict" (changes the claim), and write',
          '    "content" as the complete updated memory, keeping every still-true detail of the old one;'
        ]
      : []),
    '  - otherwise leave these fields out. Never use an id that is not listed above.'
  ];
}

export function buildSummarizePrompt(transcript, usedCandidates = [], converge = null) {
  const judging = usedCandidates.length > 0;
  return [
    'You are a memory extraction assistant.',
    'Extract durable cross-session memories as JSON.',
    judging
      ? 'Return an object with a synthesized array and a used_memory_ids array.'
      : 'Return an array or an object with a synthesized array.',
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
    ...(judging
      ? [
          '',
          'Memories that were shown to the agent earlier in this session (id: text). In "used_memory_ids" list the ids',
          'whose content the transcript shows the agent actually applied -- followed, relied on, or cited. Not ones that',
          'were merely shown or are on the same topic. [] if none or unsure.',
          ...usedCandidates.map((candidate) => `m${candidate.id}: ${candidate.content.replace(/\s+/g, ' ')}`)
        ]
      : []),
    ...convergeSection(converge),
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

// `insert` is a seam for the failure tests (#496); the daemon leaves it at the default.
// `classifyOp` / `readShownSet` are seams for the fail-open tests of convergence (C7), like `insert`.
export async function runSummarizePending(db, task, {
  insert = insertMemory,
  classifyOp: classify = classifyOp,
  readShownSet: readShown = readShownSet
} = {}) {
  const parsedPayload = JSON.parse(task.payload ?? '{}');
  // Transcript cursor (migration 025): a queued row carries { session_id } only; the transcript, its parser and the
  // target live on session_context. Until the cursor task lands, the old excerpt reads the 2 MiB before the target.
  const cursor = parsedPayload.session_id
    ? db.prepare('SELECT transcript_path, transcript_agent, target_byte FROM session_context WHERE session_id = ?').get(parsedPayload.session_id)
    : null;
  const payload = {
    ...parsedPayload,
    transcript_path: parsedPayload.transcript_path ?? cursor?.transcript_path,
    agent: parsedPayload.agent ?? cursor?.transcript_agent ?? undefined,
    ...(parsedPayload.transcript_window || !Number.isSafeInteger(cursor?.target_byte) ? {} : {
      transcript_window: { startByte: Math.max(0, cursor.target_byte - 2 * 1024 * 1024), endByte: cursor.target_byte, completeLinesOnly: true }
    })
  };
  const sessionId = payload.session_id;
  const transcriptPath = payload.transcript_path;
  const lastMessageSeq = Number(payload.last_message_seq ?? Number.MAX_SAFE_INTEGER);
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
  const originAgent = storableAgent(Object.hasOwn(payload, 'origin_agent') ? payload.origin_agent : (parsedPayload.transcript_path ? agent : (ctx?.agent ?? agent)));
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

  const observedAt = Number(payload.snapshot_observed_at);
  const snapshotAt = Number.isFinite(observedAt) ? observedAt : now;
  const usedCandidates = readUsedCandidates(db, sessionId, snapshotAt);
  // Write-time convergence (§3.1/§3.4). `off` leaves this task exactly as it was; so does shadow with nothing shown.
  const converge = convergeMode(cfg);
  let shownSet = { shown: new Map(), sessionEntries: [] };
  if (converge.mode === 'shadow') {
    try {
      shownSet = readShown(db, { sessionId, usedCandidates, cfg });
    } catch {
      // C7: convergence never fails the task; with nothing shown the call is today's.
    }
  }
  const converging = shownSet.shown.size > 0;
  let llmOutput = null;
  if (shouldUseClaudeBridge(payload)) {
    const judgedSchema = usedCandidates.length ? SUMMARIZE_PENDING_JUDGED_JSON_SCHEMA : SUMMARIZE_PENDING_JSON_SCHEMA;
    const convergeSchema = usedCandidates.length ? SUMMARIZE_PENDING_JUDGED_CONVERGE_JSON_SCHEMA : SUMMARIZE_PENDING_CONVERGE_JSON_SCHEMA;
    llmOutput = await callClaudeP(
      buildSummarizePrompt(cleanedResult.cleaned, usedCandidates, converging ? { sessionEntries: shownSet.sessionEntries } : null),
      {
        taskType: 'summarize_pending',
        jsonSchema: converging ? convergeSchema : judgedSchema,
        mockOutput: payload.llm_output
      }
    );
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
  let restatedCount = 0;
  const shadow = converge.mode === 'shadow';
  const sig = shadow && provider?.isLoaded() ? currentEmbeddingSig(provider, cfg) : null;
  const snapshotObservedAt = Number(payload.snapshot_observed_at);
  // §3.4: one converge_shadow audit per item that reaches this loop, naming its op, the checks and its one outcome.
  // `nearest` is the best same-scope neighbour from dedup's own scan (Q5's histogram); null when there was none.
  const recordShadow = (item, decision, outcome, { nearest = null, insertedId = null } = {}) => {
    if (!shadow) {
      return;
    }
    const { digest: _digest, ...op } = decision;
    writeShadowAudit(db, {
      task_id: task.id,
      session_id: sessionId,
      mode: converge.mode,
      ...(converge.requested !== converge.mode ? { requested_mode: converge.requested } : {}),
      shown_count: shownSet.shown.size,
      item_type: item.type,
      ...op,
      outcome,
      ...(insertedId !== null ? { inserted_id: insertedId } : {}),
      nearest: nearest
        ? { id: nearest.id, cosine: nearest.cosine, jaccard: nearest.jaccard, shown: shownSet.shown.has(nearest.id) }
        : null
    });
  };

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
    let decision = { op: 'add', valid: true };
    if (shadow) {
      try {
        decision = classify(db, item, { shown: shownSet.shown, contentVec, sig, cfg, scope, projectKey, snapshotObservedAt });
      } catch {
        // C7: a classification fault puts the item on today's path; the shadow audit names it.
        decision = { op: 'add', valid: false, reason: 'classify_error' };
      }
      if (decision.op === 'same' && decision.valid) {
        // §3.4: a validated restatement is audit-only in shadow -- the new prompt asks the model to return restatements
        // it may have omitted before, so inserting them would make shadow write more rows than off.
        const refused = restateInShadow(db, {
          targetId: decision.target_id,
          digest: decision.digest,
          item: { ...item, scope },
          provenance: {
            task_id: task.id,
            session_id: sessionId,
            transcript_path: transcriptPath,
            snapshot_observed_at: snapshotAt
          }
        });
        if (refused === null) {
          restatedCount += 1;
          recordShadow(item, decision, 'restated');
          continue;
        }
        decision = { ...decision, valid: false, reason: refused };
      }
    }
    const duplicate = dedupCheck(db, {
      content: item.content,
      scope,
      projectKey,
      contentVec
    }, cfg);
    if (duplicate.duplicate) {
      skippedCount += 1;
      recordShadow(item, decision, 'skipped_duplicate', { nearest: duplicate.nearest });
      continue;
    }

    try {
      const inserted = await insert(db, {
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
      recordShadow(item, decision, 'inserted', { nearest: duplicate.nearest, insertedId: inserted.id });
    } catch (error) {
      if (error?.code === 'CCMEM_NO_INSERT') {
        skippedCount += 1;
        recordShadow(item, decision, 'insert_refused', { nearest: duplicate.nearest });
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
      // #496 residual: any other error used to be counted as a skip and nothing else -- a bug here lost memories with no
      // trace. The row names the error class and code only (a message can quote the memory); diagnose counts them.
      // `refused` is a save gate saying no (exit code 64: tier-1 content gate, permanent-with-expiry); `error` is
      // anything else, i.e. a fault.
      try {
        writeAudit(db, 'summarize_pending_insert_error', null, {
          task_id: task.id,
          session_id: sessionId,
          kind: error?.exitCode === 64 ? 'refused' : 'error',
          error_class: error?.constructor?.name ?? typeof error,
          error_code: typeof error?.code === 'string' ? error.code : null
        });
      } catch {
        // The skip is still counted below; an audit write that fails must not fail the task's other items.
      }
      skippedCount += 1;
      recordShadow(item, decision, error?.exitCode === 64 ? 'insert_refused' : 'insert_error', { nearest: duplicate.nearest });
    }
  }

  const usedIds = usedCandidates.length ? readUsedIds(llmOutput, usedCandidates) : null;
  if (usedIds) {
    // #635: the judgment is bookkeeping about memories already saved above. Its write failing (a store whose
    // memory_feedback carries a CHECK no migration wrote refused every one) must not fail the task those memories came
    // from (#444). The audit records the error class and codes, not the error message.
    try {
      recordJudgment(db, {
        sessionId,
        agent: originAgent,
        snapshotAt,
        judgedIds: usedCandidates.map((candidate) => candidate.id),
        usedIds
      });
    } catch (error) {
      try {
        writeAudit(db, 'summarize_pending_judgment_failed', null, {
          task_id: task.id,
          session_id: sessionId,
          error_class: error?.constructor?.name ?? typeof error,
          sqlite_code: typeof error?.code === 'string' ? error.code : null,
          sqlite_errcode: Number.isInteger(error?.errcode) ? error.errcode : null
        });
      } catch {
        // An audit write that fails as well leaves the task's outcome to the inserts, as above.
      }
    }
  }

  writeAudit(db, 'summarize_pending_applied', null, {
    task_id: task.id,
    session_id: sessionId,
    last_message_seq: lastMessageSeq,
    inserted_count: insertedIds.length,
    skipped_count: skippedCount,
    // Only when convergence ran: an `off` task writes today's fields exactly.
    ...(shadow ? { restated_count: restatedCount } : {}),
    transcript_entry_count: transcript.entryCount,
    transcript_excerpt: cleanedResult.cleaned
  });
}
