import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { storableAgent } from '../../lib/agents.mjs';
import { callClaudeP } from '../claude-p.mjs';
import { writeAudit } from '../../lib/audit.mjs';
import { dedupCheck } from '../../lib/dedup.mjs';
import { recordRejected } from '../../lib/eval-rejected.mjs';
import { vecToBlob } from '../../lib/embedding/cosine.mjs';
import { getProvider } from '../../lib/embedding/provider.mjs';
import { cleanTranscript } from '../../lib/transcript-cleaner.mjs';
import { checkQuality } from '../../lib/quality-gate.mjs';
import { parseLlmJson, parseRawLlmOutput } from '../../lib/llm-parse.mjs';
import { insertMemory, prepareMemory } from '../../lib/cmd/save.mjs';
import { fingerprintBefore, readTranscriptRange } from '../../lib/transcript.mjs';
import { conversationText } from '../../lib/transcripts/conversation.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { isDatabaseBusy } from '../../lib/db.mjs';
import { refineContentToLimit } from '../../lib/content-refiner.mjs';
import { classifyOp, convergeMode, readShownSet, recordRestatement, replaceTarget, writeShadowAudit } from '../../lib/converge.mjs';
import { currentEmbeddingSig } from '../../lib/embedding/signature.mjs';
import { TASK_OUTCOME } from '../../lib/task-outcome.mjs';
import { ensureSummarizeQueued } from './summarize-queue.mjs';
import { parseIdList } from '../../lib/recent-injections.mjs';

// Transcript cursor spec (2026-12-18, rev1 as amended by Rev2-Rev5): the sizes every decision below is made in.
const CHUNK_CHARS_FALLBACK = 16000; // R4.3: summarize.transcript_excerpt_max, conversation characters per chunk
const CONTEXT_TAIL_MAX = 1000; // R4.4: the stored context of the next chunk
const SEED_WINDOW_BYTES = 8 * 1024 * 1024; // R4.5: the legacy/reset seed walk reads at most this much once
const CHUNK_FAILURE_LIMIT = 3; // R5.2: failed attempts at one cursor before the chunk becomes a recorded gap
const CHUNK_RETRY_BASE_MS = 60_000; // R5.2b: 60 s x 2^(failures-1)
const QUIET_FLUSH_MS = 10 * 60_000; // R2.4/R3.2: a short chunk waits for more text this long after the last hook
const CONTEXT_LABEL = 'CONTEXT (already processed; do not extract from it)';
const PARSERS = new Set(['claude-code', 'codex', 'omp', 'pi']);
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

function extractionRow(db, sessionId, outcome) {
  return db.prepare(
    `SELECT id, injected_ids, recorded_at
     FROM memory_feedback
     WHERE session_id = ? AND injection_source = 'summarize_pending' AND outcome = ?
     ORDER BY id ASC
     LIMIT 1`
  ).get(sessionId, outcome);
}

// A memory is delivered once and stays in the conversation, so it can be used long after: every row delivered up to the
// chunk's time is offered, not only those since the last judgment. Newest injection first,
// distinct ids that still exist in memories, capped.
function readUsedCandidates(db, sessionId, snapshotAt) {
  const injections = db.prepare(
    `SELECT mem_ids
     FROM recent_injections
     WHERE session_id = ? AND created_at <= ?
     ORDER BY created_at DESC, id DESC`
  ).all(sessionId, snapshotAt);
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

// I2: a single entry longer than a chunk keeps its head and its tail around a marker (the #699 head+tail shape), never
// split inside a surrogate pair.
function headTail(text, max) {
  if (text.length <= max) return text;
  const omitted = text.length - max;
  const marker = `\n[… ${omitted} chars omitted …]\n`;
  const keep = Math.max(0, max - marker.length);
  let headEnd = Math.ceil(keep / 2);
  let tailStart = text.length - Math.floor(keep / 2);
  if (/[\uD800-\uDBFF]/.test(text[headEnd - 1] ?? '')) headEnd -= 1;
  if (/[\uDC00-\uDFFF]/.test(text[tailStart] ?? '')) tailStart += 1;
  return `${text.slice(0, headEnd)}${marker}${text.slice(tailStart)}`;
}

const renderTurn = (turn) => `${turn.role}: ${turn.text}`;

/**
 * I2/R4.1/R4.2: the next chunk -- the complete entries from `from` onward, rendered through conversationText and cut at
 * an entry boundary once the next turn would pass `limit` characters. Lines that are not conversation (tool calls and
 * results, hook context, ...) are consumed into the chunk that precedes the next turn, so a chunk's byte range always
 * ends where the next one starts. One turn longer than `limit` is a chunk on its own, cut head+tail.
 */
function readChunk(path, parser, from, end, limit) {
  const turns = [];
  let chars = 0;
  let full = false;
  let lastTimestamp = null;
  const read = readTranscriptRange(path, parser, from, end, {
    onLine: ({ entry, timestamp }) => {
      const turn = entry ? conversationText(entry, parser) : null;
      if (!turn) return true;
      if (full) return false;
      const rendered = renderTurn(turn);
      const added = rendered.length + (turns.length ? 1 : 0);
      if (turns.length && chars + added > limit) {
        // The next turn does not fit: more text exists before the target, so this chunk is complete (never deferred).
        full = true;
        return false;
      }
      turns.push(rendered);
      chars += added;
      if (timestamp !== null) lastTimestamp = timestamp;
      if (chars >= limit) full = true;
      return true;
    }
  });
  const joined = turns.join('\n');
  return {
    text: turns.length === 1 ? headTail(joined, limit) : joined,
    turns: turns.length,
    full,
    to: read.endByte,
    lastTimestamp,
    oversizedLines: read.oversizedLines,
    missing: read.missing
  };
}

/**
 * R2.3/R4.5/R5.5: where a session with no usable cursor starts -- the start of the longest trailing span of
 * [target - 8 MiB, target) whose rendered text is still one chunk (what the old tail window read); the window's first
 * line boundary when the whole window fits. Returns the byte
 * and the text just before it (the context a legacy seed keeps; a reset clears it).
 */
function seedCursor(path, parser, target, limit) {
  const windowStart = Math.max(0, target - SEED_WINDOW_BYTES);
  const turns = [];
  let boundary = windowStart === 0 ? 0 : null;
  readTranscriptRange(path, parser, windowStart, target, {
    onLine: ({ entry, startByte, endByte }) => {
      if (boundary === null) {
        // The window may open mid-line: the first line is only a boundary.
        boundary = endByte;
        return true;
      }
      const turn = entry ? conversationText(entry, parser) : null;
      if (turn) turns.push({ rendered: renderTurn(turn), startByte });
      return true;
    }
  });
  // The longest trailing span that is still one chunk (at least the last turn).
  let chars = 0;
  let first = turns.length;
  while (first > 0 && (first === turns.length || chars + turns[first - 1].rendered.length + 1 <= limit)) {
    first -= 1;
    chars += turns[first].rendered.length + 1;
  }
  if (first === 0) return { byte: boundary ?? target, tail: '' };
  const before = turns.slice(0, first).map((turn) => turn.rendered).join('\n');
  return { byte: turns[first].startByte, tail: before.slice(-CONTEXT_TAIL_MAX) };
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const errorMessage = (error) => String(error?.message ?? error).replace(/\s+/g, ' ').trim().slice(0, 150);

// R5.2: what is the backend's state rather than the chunk's -- the loop's backoff marks handle it and it never counts.
function isBackendState(error) {
  return error?.backendUnavailable != null || error?.exhaustion != null || Number(error?.retryAfter) > 0;
}

function inTransaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

/** I1: the only write that moves a cursor, always in the transaction of the audit that records why. */
function moveCursor(db, sessionId, { to, path, tail }) {
  db.prepare(
    `UPDATE session_context
     SET observed_byte = ?, observed_fp = ?, observed_tail = ?, observed_failures = 0
     WHERE session_id = ?`
  ).run(to, fingerprintBefore(path, to), tail, sessionId);
}

// `converge` (any mode but off, non-empty shown set only): { sessionEntries } -- this session's own rows, listed in full.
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

export function buildSummarizePrompt(transcript, usedCandidates = [], converge = null, context = '') {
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
    ...(context
      ? [
          '',
          `Text under ${CONTEXT_LABEL} was extracted from already; it is shown only so the new text reads in context.`,
          'Extract nothing from it; extract only from the text under NEW TEXT.',
          '',
          `${CONTEXT_LABEL}:`,
          context,
          '',
          'NEW TEXT:'
        ]
      : ['']),
    transcript
  ].join('\n');
}

function hasConfiguredClaudeBridge() {
  return typeof process.env.CCMEM_CLAUDE_P_COMMAND === 'string' || typeof process.env.CCMEM_CLAUDE_P_ARGS_JSON === 'string';
}

// R5.9: the model is a seam (tests pass `callModel`); without one the daemon calls claude -p unless it runs in test mode
// with no bridge configured, which records a stub instead.
function defaultModel() {
  return hasConfiguredClaudeBridge() || process.env.CCMEM_TEST_MODE !== '1' ? callClaudeP : null;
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

// `insert` is a seam for the failure tests (#496); `classifyOp` / `readShownSet` for the fail-open tests of convergence
// (C7); `callModel` replaces the model (R5.9); `now` the clock. The daemon leaves them at their defaults.
export async function runSummarizePending(db, task, {
  insert = insertMemory,
  classifyOp: classify = classifyOp,
  readShownSet: readShown = readShownSet,
  callModel = undefined,
  now = Date.now
} = {}) {
  const payload = JSON.parse(task.payload ?? '{}');
  const sessionId = payload.session_id;
  const nowMs = now();
  const cfg = loadConfig();
  const ctx = typeof sessionId === 'string' && sessionId !== ''
    ? db.prepare(
      `SELECT project_key, agent, updated_at, transcript_path, transcript_agent,
              target_byte, observed_byte, observed_fp, observed_tail, observed_failures
       FROM session_context WHERE session_id = ?`
    ).get(sessionId)
    : null;
  if (!ctx || typeof ctx.transcript_path !== 'string' || ctx.transcript_path === '') {
    // Tester #496: a row this task cannot read settles 'skipped' (never the success the health read counts) and the
    // audit keeps it diagnosable.
    writeAudit(db, 'summarize_pending_bad_payload', null, { task_id: task.id });
    return { skipped: 'no-transcript' };
  }
  const path = ctx.transcript_path;
  const parser = PARSERS.has(ctx.transcript_agent) ? ctx.transcript_agent : 'claude-code';
  // #577: the memory's origin is the session's attribution; only a value the origin_agent CHECK admits is written.
  const originAgent = storableAgent(ctx.agent);
  const configuredLimit = Number(cfg.summarize?.transcript_excerpt_max);
  const limit = Number.isFinite(configuredLimit) && configuredLimit > 0 ? configuredLimit : CHUNK_CHARS_FALLBACK;

  const model = callModel === undefined ? defaultModel() : callModel;
  // What a counted failure records (R5.2): the range this attempt was working on, as far as it got before failing.
  const attempt = { from: ctx.observed_byte ?? 0, to: Number.isSafeInteger(ctx.target_byte) ? ctx.target_byte : null, end: null, tail: ctx.observed_tail ?? '' };
  try {
    return await extractNextChunk();
  } catch (error) {
    // The backend's state and a busy store are the loop's to retry (R3.1); everything else is this range's failure,
    // counted -- including one before the chunk is known (an unreadable file, a failed seed), so nothing retries forever.
    // A call that gave no answer (a timeout, a non-zero exit) blames the range only when the backend answered another one
    // while this one waited; until then it is the backend's state too, and the cursor stays where it is (Rev8).
    if (isBackendState(error) || isDatabaseBusy(error) || (error?.callFailed === true && !backendAnsweredSince(task.enqueued_at))) throw error;
    return countFailure(error);
  }

  async function extractNextChunk() {
    // R3.3: a range that can never be read ends as a recorded gap, so the session cannot wait on it forever.
    let size = null;
    try {
      size = statSync(path).size;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const unreadable = parser === 'codex' && path.endsWith('.zst') ? 'zst' : (size === null ? 'missing_file' : null);
    const target = Number.isSafeInteger(ctx.target_byte) ? ctx.target_byte : (size ?? 0);
    attempt.to = target;
    attempt.end = Math.min(target, size ?? target);
    if (unreadable) {
      const from = ctx.observed_byte ?? 0;
      if (target > from) {
        inTransaction(db, () => {
          writeAudit(db, 'observation_gap', null, { task_id: task.id, session_id: sessionId, reason: unreadable, from_byte: from, to_byte: target });
          db.prepare(
            `UPDATE session_context SET observed_byte = ?, observed_fp = NULL, observed_tail = NULL, observed_failures = 0
             WHERE session_id = ?`
          ).run(target, sessionId);
        });
      }
      return { skipped: unreadable };
    }

    // The cursor: seeded for a legacy session (R2.3), reset for a rewritten file (I6/R5.5), else as stored.
    let observed = ctx.observed_byte;
    let tail = ctx.observed_tail ?? '';
    if (observed === null) {
      const seed = seedCursor(path, parser, Math.min(target, size), limit);
      inTransaction(db, () => {
        // Everything before the seed counts as extracted by the old tail window (R2.3); the move is audited.
        writeAudit(db, 'summarize_pending_seeded', null, { task_id: task.id, session_id: sessionId, from_byte: 0, to_byte: seed.byte });
        moveCursor(db, sessionId, { to: seed.byte, path, tail: seed.tail || null });
      });
      observed = seed.byte;
      tail = seed.tail;
    } else {
      const reason = size < observed ? 'file_shorter'
        : target < observed ? 'target_below_cursor'
          : ctx.observed_fp && fingerprintBefore(path, observed) !== ctx.observed_fp ? 'fingerprint'
            : null;
      if (reason) {
        const seed = seedCursor(path, parser, Math.min(target, size), limit);
        inTransaction(db, () => {
          writeAudit(db, 'transcript_reset', null, { task_id: task.id, session_id: sessionId, reason, from_byte: observed, to_byte: seed.byte });
          moveCursor(db, sessionId, { to: seed.byte, path, tail: null });
        });
        observed = seed.byte;
        tail = '';
      }
    }

    const end = Math.min(target, size);
    if (observed >= end) {
      return { skipped: 'caught_up' };
    }
    attempt.from = observed;
    attempt.tail = tail;
    const chunk = readChunk(path, parser, observed, end, limit);
    const range = { from_byte: observed, to_byte: chunk.to };
    attempt.to = chunk.to;
    attempt.tail = chunk.text;
    if (chunk.to <= observed) {
      // No complete line in the range yet: nothing to do until the file grows.
      return { skipped: 'caught_up' };
    }
    // A cursor behind its range end is queued again (one chunk per task, R5.8); the loop interleaves other sessions.
    const yieldRest = () => {
      if (chunk.to < end) ensureSummarizeQueued(db, sessionId, { now: nowMs });
    };
    const advance = (action, details, nextTail = tail) => {
      inTransaction(db, () => {
        writeAudit(db, action, null, { task_id: task.id, session_id: sessionId, ...range, ...details });
        moveCursor(db, sessionId, { to: chunk.to, path, tail: nextTail ? nextTail.slice(-CONTEXT_TAIL_MAX) : null });
      });
      yieldRest();
    };

    const cleanerCfg = cfg.summarize?.transcript_cleaner ?? {};
    const cleanedResult = chunk.text && cleanerCfg.enabled !== false
      ? cleanTranscript(chunk.text, cleanerCfg)
      : { cleaned: chunk.text, rules_hit: [], before: chunk.text.length, after: chunk.text.length };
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
    if (!cleanedResult.cleaned.trim()) {
      // I3/R3.3: no conversation in the range (tool traffic only, or text the cleaner removed): skip it explicitly.
      advance('summarize_pending_skipped', { reason: 'empty_range', oversized_lines: chunk.oversizedLines }, tail);
      return { skipped: 'empty_range' };
    }
    const minAfterClean = Number(cfg.summarize?.min_transcript_after_clean ?? 200);
    const minimum = Number.isFinite(minAfterClean) ? minAfterClean : 200;
    const lastHookAt = Number(ctx.updated_at) || 0;
    if (cleanedResult.cleaned.length < minimum && !chunk.full && nowMs - lastHookAt < QUIET_FLUSH_MS) {
      // R2.4/R3.2: a short turn waits for more text; once the session has been quiet for 10 minutes it is extracted as it
      // is, so a one-line preference is never lost. Settled 'deferred', which the health read does not count.
      ensureSummarizeQueued(db, sessionId, { scheduledFor: lastHookAt + QUIET_FLUSH_MS, now: nowMs });
      writeAudit(db, 'summarize_pending_deferred', null, {
        task_id: task.id, session_id: sessionId, reason: 'short_chunk', ...range, chars: cleanedResult.cleaned.length
      });
      return { skipped: 'deferred:short_chunk', outcome: TASK_OUTCOME.DEFERRED };
    }

    // I5/R2.6: the chunk's time is its content's (its last entry's timestamp); the last hook's time is the fallback.
    const snapshotAt = chunk.lastTimestamp ?? (lastHookAt || nowMs);
    const nextTail = chunk.text.slice(-CONTEXT_TAIL_MAX);
    {
      const usedCandidates = readUsedCandidates(db, sessionId, snapshotAt);
      // Write-time convergence (§3.1/§3.4). `off` leaves this task exactly as it was; so does any mode with nothing shown.
      const converge = convergeMode(cfg);
      let shownSet = { shown: new Map(), sessionEntries: [] };
      if (converge.mode !== 'off') {
        try {
          shownSet = readShown(db, { sessionId, usedCandidates, cfg });
        } catch {
          // C7: convergence never fails the task; with nothing shown the call is today's.
        }
      }
      const converging = shownSet.shown.size > 0;
      let llmOutput = null;
      if (model) {
        const judgedSchema = usedCandidates.length ? SUMMARIZE_PENDING_JUDGED_JSON_SCHEMA : SUMMARIZE_PENDING_JSON_SCHEMA;
        const convergeSchema = usedCandidates.length ? SUMMARIZE_PENDING_JUDGED_CONVERGE_JSON_SCHEMA : SUMMARIZE_PENDING_CONVERGE_JSON_SCHEMA;
        // R3.4: the context block is never part of a size decision; it comes from the same filtered render.
        llmOutput = await model(
          buildSummarizePrompt(cleanedResult.cleaned, usedCandidates, converging ? { sessionEntries: shownSet.sessionEntries } : null, tail),
          { taskType: 'summarize_pending', jsonSchema: converging ? convergeSchema : judgedSchema }
        );
      }
      if (!llmOutput) {
        // R5.9: no model configured -- the excerpt is kept in the stub audit and the cursor moves on.
        advance('summarize_pending_stub', { project_key: ctx.project_key ?? null, transcript_excerpt: cleanedResult.cleaned }, nextTail);
        return undefined;
      }
      const counts = await applyItems({ llmOutput, usedCandidates, converge, shownSet, snapshotAt });
      // R2.2/R5.7: after the items, one small transaction records the chunk and moves the cursor. The excerpt itself is
      // not stored again; its hash names it.
      advance('summarize_pending_applied', {
        chars: chunk.text.length,
        context_chars: tail.length,
        excerpt_sha256: sha256(cleanedResult.cleaned),
        oversized_lines: chunk.oversizedLines,
        ...counts
      }, nextTail);
      return undefined;
    }
  }

  // Rev8: a retry is queued when its last attempt failed, so an extraction that succeeded after `since` ran in between.
  function backendAnsweredSince(since) {
    return db.prepare(
      `SELECT 1 FROM tasks WHERE type = 'summarize_pending' AND status = 'success' AND finished_at > ? LIMIT 1`
    ).get(Number(since) || 0) !== undefined;
  }

  // R5.2/R5.2a/R5.2b: a failure that is the range's own (a bad answer, a fault while reading or applying, a call that
  // failed while the backend was answering others) is
  // counted at this cursor. Below the limit the session is queued again with a backoff mark; at the limit the range
  // becomes a recorded gap and the session moves on. Never rethrown, so the loop adds no retry of its own.
  function countFailure(error) {
    const failures = Number(db.prepare('SELECT observed_failures FROM session_context WHERE session_id = ?').get(sessionId)?.observed_failures ?? 0) + 1;
    const message = errorMessage(error);
    if (failures >= CHUNK_FAILURE_LIMIT) {
      const to = Number.isSafeInteger(attempt.to) && attempt.to > attempt.from ? attempt.to : attempt.from;
      inTransaction(db, () => {
        writeAudit(db, 'observation_gap', null, {
          task_id: task.id, session_id: sessionId, reason: 'chunk_failed', from_byte: attempt.from, to_byte: to,
          failures, error_class: error?.constructor?.name ?? typeof error
        });
        let fp = null;
        try { fp = fingerprintBefore(path, to); } catch {}
        db.prepare(
          `UPDATE session_context SET observed_byte = ?, observed_fp = ?, observed_tail = ?, observed_failures = 0
           WHERE session_id = ?`
        ).run(to, fp, attempt.tail ? attempt.tail.slice(-CONTEXT_TAIL_MAX) : null, sessionId);
      });
      if (attempt.end !== null && to < attempt.end) ensureSummarizeQueued(db, sessionId, { now: nowMs });
      return { skipped: `chunk_failed: ${message}`, outcome: TASK_OUTCOME.OBSERVATION_GAP };
    }
    db.prepare('UPDATE session_context SET observed_failures = ? WHERE session_id = ?').run(failures, sessionId);
    ensureSummarizeQueued(db, sessionId, {
      scheduledFor: nowMs + CHUNK_RETRY_BASE_MS * 2 ** (failures - 1),
      attempts: Number(task.attempts ?? 0) + 1,
      mark: `chunk_retry:${failures}: ${message}`,
      now: nowMs
    });
    return { skipped: `chunk_retry: ${message}`, outcome: TASK_OUTCOME.CHUNK_RETRY };
  }

  async function applyItems({ llmOutput, usedCandidates, converge, shownSet, snapshotAt }) {
    const transcriptPath = path;
    const parsedItems = parseLlmJson(llmOutput, { skipTruncate: true });
    const gateCfg = cfg.summarize?.quality_gate ?? {};
    const gateEnabled = gateCfg.enabled !== false;
    const items = [];

    for (const item of parsedItems) {
      const refined = await refineContentToLimit(item.content, {
        enabled: cfg.summarize?.content_refiner?.enabled !== false,
        maxChars: Number(cfg.save?.max_chars_per_memory ?? 500),
        taskType: 'summarize_pending',
        call: model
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
        recordRejected(cfg, { reason: `quality:${verdict.reason}`, session_id: sessionId, type: normalizedItem.type, scope: normalizedItem.scope, content: normalizedItem.content });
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
    let replacedCount = 0;
    const converging = converge.mode !== 'off';
    const sig = converging && provider?.isLoaded() ? currentEmbeddingSig(provider, cfg) : null;
    // §3.4: one converge_shadow audit per item that reaches this loop, naming its op, the checks and its one outcome.
    // `nearest` is the best same-scope neighbour from dedup's own scan (Q5's histogram); null when there was none.
    const recordShadow = (item, decision, outcome, { nearest = null, insertedId = null } = {}) => {
      if (!converging) {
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
      if (converging) {
        try {
          decision = classify(db, item, { shown: shownSet.shown, contentVec, sig, cfg, scope, projectKey, sessionId, processedAt: nowMs });
        } catch {
          // C7: a classification fault puts the item on today's path; the shadow audit names it.
          decision = { op: 'add', valid: false, reason: 'classify_error' };
        }
        if (decision.op === 'same' && decision.valid) {
          // §3.4: a validated restatement is audit-only -- the prompt asks the model to return restatements it may have
          // omitted before, so inserting them would write more rows than off.
          const refused = recordRestatement(db, {
            targetId: decision.target_id,
            digest: decision.digest,
            item: { ...item, scope },
            mode: converge.mode,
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
      const memory = {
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
      };
      if (converge.mode === 'apply' && decision.op === 'replace' && decision.valid && decision.gate === 'pass') {
        // The later statement of this session wins (spec 2026-12-24 §4). Not through dedup: the item's nearest neighbour
        // is the row it corrects. A rule stays a rule: the item's type is a guess, and a fact leaves the stable section.
        let result;
        try {
          result = replaceTarget(db, prepareMemory({ ...memory, type: decision.target_type === 'rule' ? 'rule' : item.type }), {
            targetId: decision.target_id, digest: decision.digest
          });
        } catch {
          result = { refused: 'replace_error' }; // a save gate said no; today's path records which
        }
        if (result.inserted) {
          insertedIds.push(result.inserted.id);
          replacedCount += 1;
          recordShadow(item, decision, 'replaced', { insertedId: result.inserted.id });
          continue;
        }
        decision = { ...decision, gate: result.refused };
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
        recordRejected(cfg, { reason: 'duplicate', duplicate_of: duplicate.existingId, session_id: sessionId, type: item.type, scope, content: item.content });
        continue;
      }

      try {
        const inserted = await insert(db, memory);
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

    return {
      inserted_count: insertedIds.length,
      skipped_count: skippedCount,
      // Only when convergence ran: an `off` task writes today's fields exactly.
      ...(converging ? { restated_count: restatedCount, replaced_count: replacedCount } : {})
    };
  }
}
