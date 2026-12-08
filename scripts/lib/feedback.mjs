import { parseTranscript, extractAssistantText } from './transcript.mjs';
import { loadConfig } from './config.mjs';
import { blobToVec, cosineSimilarity } from './embedding/cosine.mjs';
import { applyOutcomeToSubset } from './trust.mjs';
import { recordDecisionMetric } from './metrics.mjs';

const NEGATIVE_FEEDBACK = /不对|重做|错了|wrong|redo|undo|revert/i;
const SELF_CORRECT = /(actually|on second thought|i was wrong|更准确地说|我之前.*错了)/i;
const AFFIRMATIVE = /^(对|好|嗯|是的|没错|正确|对的|好的|就这样|可以|行|ok|yes|yeah|right|correct|exactly|perfect|great|good|that's right|that works)/i;
const AFFIRMATIVE_NEGATED = /^(对|好|嗯|是的|ok|yes|yeah).{0,5}(但是|不过|可是|然而|but|however|though|except)/i;

function getLastAssistantText(transcriptPath, agent = 'claude-code', entries = undefined) {
  const source = entries ?? parseTranscript(transcriptPath, agent);
  const lastAssistant = [...source]
    .reverse()
    .find((entry) => entry.type === 'assistant');

  return lastAssistant ? extractAssistantText(lastAssistant) : '';
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getLastUnknownFeedback(db, sessionId) {
  return db.prepare(
    `SELECT id, injected_ids
     FROM memory_feedback
     WHERE session_id = ?
       AND outcome = 'unknown'
     ORDER BY recorded_at DESC
     LIMIT 1`
  ).get(sessionId);
}

function getRecentMemories(db, sessionId) {
  const injection = db.prepare(
    `SELECT mem_ids
     FROM recent_injections
     WHERE session_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 1`
  ).get(sessionId);
  const ids = parseJsonArray(injection?.mem_ids).filter((id) => Number.isFinite(Number(id)));

  if (!ids.length) {
    return [];
  }

  return db.prepare(
    `SELECT id, content
     FROM memories
     WHERE id IN (${ids.map(() => '?').join(',')})`
  ).all(...ids);
}

function noteFeedback(db, feedbackId, outcome, evidence) {
  db.prepare(
    `UPDATE memory_feedback
     SET outcome = ?, evidence = ?
     WHERE id = ?`
  ).run(outcome, evidence, feedbackId);
}

function matchesImplicitReference(assistantText, memory) {
  const text = assistantText.trim().toLowerCase();
  const content = String(memory.content ?? '').trim().toLowerCase();

  if (!text || !content) {
    return false;
  }

  return text.includes(content) || text.includes(`m${memory.id}`);
}

function isSelfCorrection(text) {
  return SELF_CORRECT.test(text);
}

function isNegativeFeedback(text) {
  return NEGATIVE_FEEDBACK.test(text);
}

function hasUnknownFeedback(feedback) {
  return Boolean(feedback?.id);
}

function recentMemoriesReferenced(assistantText, memories) {
  return memories.filter((memory) => matchesImplicitReference(assistantText, memory));
}

function lastUnknownFeedbackOrNull(db, sessionId) {
  return getLastUnknownFeedback(db, sessionId) ?? null;
}

function lastAssistantTextOrEmpty(transcriptPath, agent = 'claude-code', entries = undefined) {
  return getLastAssistantText(transcriptPath, agent, entries);
}

function recentSessionMemories(db, sessionId) {
  return getRecentMemories(db, sessionId);
}

function updateUnknownFeedback(db, feedback, outcome, evidence) {
  if (hasUnknownFeedback(feedback)) {
    noteFeedback(db, feedback.id, outcome, evidence);
  }
}

function referencedMemories(db, sessionId, assistantText) {
  return recentMemoriesReferenced(assistantText, recentSessionMemories(db, sessionId));
}

function lastFeedback(db, sessionId) {
  return lastUnknownFeedbackOrNull(db, sessionId);
}

function isAlreadyBoostedInSession(db, sessionId, memId) {
  return Boolean(db.prepare(
    `SELECT 1
     FROM memory_feedback
     WHERE session_id = ?
       AND outcome IN ('helpful_implicit', 'helpful_implicit_partial')
       AND EXISTS (
         SELECT 1
         FROM json_each(injected_ids)
         WHERE CAST(value AS INTEGER) = ?
       )
     LIMIT 1`
  ).get(sessionId, memId));
}

function updateImplicitHelpful(db, sessionId, assistantText) {
  const feedback = lastFeedback(db, sessionId);
  const memories = referencedMemories(db, sessionId, assistantText)
    .filter((memory) => !isAlreadyBoostedInSession(db, sessionId, memory.id));
  if (!memories.length) {
    return;
  }

  // #570: the outcome is recorded on the feedback row only; the memories rows (trust, counters) are not touched.
  updateUnknownFeedback(db, feedback, 'helpful_implicit', 'assistant_reference');
}

function updateSelfCorrection(db, sessionId) {
  const feedback = lastFeedback(db, sessionId);
  if (!feedback) {
    return;
  }

  updateUnknownFeedback(db, feedback, 'unhelpful', 'assistant_self_correction');
}

function updateNegativePrompt(db, sessionId) {
  const feedback = db.prepare(
    `SELECT id, injected_ids
     FROM memory_feedback
     WHERE session_id = ?
       AND outcome = 'unknown'
       AND injection_source = 'user_prompt_submit'
     ORDER BY recorded_at DESC
     LIMIT 1`
  ).get(sessionId);

  if (!feedback) {
    return;
  }

  updateUnknownFeedback(db, feedback, 'unhelpful', 'neg_keyword');
}

function currentAssistantText(transcriptPath, agent, entries = undefined) {
  return getLastAssistantText(transcriptPath, agent, entries);
}

function canInferFromAssistant(text) {
  return Boolean(text);
}

function inferImplicitReference(db, sessionId, transcriptPath, agent, entries = undefined) {
  const text = currentAssistantText(transcriptPath, agent, entries);
  if (!canInferFromAssistant(text) || isSelfCorrection(text)) {
    return;
  }

  updateImplicitHelpful(db, sessionId, text);
}

function inferAssistantSelfCorrection(db, sessionId, transcriptPath, agent, entries = undefined) {
  const text = currentAssistantText(transcriptPath, agent, entries);
  if (!canInferFromAssistant(text) || !isSelfCorrection(text)) {
    return;
  }

  updateSelfCorrection(db, sessionId);
}

function inferNegativeCurrentPrompt(db, sessionId, currentPrompt) {
  if (!isNegativeFeedback(currentPrompt)) {
    return;
  }

  updateNegativePrompt(db, sessionId);
}

export function inferPrevTurnOutcome(db, sessionId, currentPrompt) {
  inferNegativeCurrentPrompt(db, sessionId, currentPrompt);
}

export function inferFromTranscript(db, sessionId, transcriptPath, agent = 'claude-code', entries = undefined) {
  inferAssistantSelfCorrection(db, sessionId, transcriptPath, agent, entries);
}

export function inferL25FromTranscript(db, sessionId, transcriptPath, agent = 'claude-code', entries = undefined) {
  inferImplicitReference(db, sessionId, transcriptPath, agent, entries);
}

/**
 * `embeddingSig` is the signature the caller's queryVec was produced under, and
 * it is REQUIRED whenever queryVec is: this cosine consumer records an outcome
 * against a memory (applyOutcomeToSubset below; #570: the feedback row only),
 * so a vector from an incomparable embedding space must not be allowed to win. retrieveMemories() returns the
 * two together for exactly this reason — deriving the signature here instead
 * would mean a second getProvider() on the hook path, each one reopening the
 * database to read config_kv.
 */
export function inferPositiveFeedback(db, sessionId, prompt, queryVec, embeddingSig) {
  if (!queryVec || !embeddingSig) {
    return;
  }

  const cfg = loadConfig().feedback?.l1_positive ?? {};
  const text = String(prompt ?? '').trim();
  if (!AFFIRMATIVE.test(text) || AFFIRMATIVE_NEGATED.test(text)) {
    return;
  }

  const row = db.prepare(
    `SELECT id, injected_ids
     FROM memory_feedback
     WHERE session_id = ?
       AND outcome = 'unknown'
       AND outcome_locked = 0
       AND injection_source = 'user_prompt_submit'
     ORDER BY recorded_at DESC
     LIMIT 1`
  ).get(sessionId);
  if (!row) {
    return;
  }

  const injectedIds = parseJsonArray(row.injected_ids)
    .map((id) => Number(id))
    .filter(Number.isFinite);
  if (!injectedIds.length) {
    return;
  }

  // Same predicate as retrieval.mjs's cosine lane: a vector stored under a
  // different provider/model/dim is not comparable to this queryVec, and
  // comparing it anyway yields silent garbage — here, a garbage recorded outcome.
  const memories = db.prepare(
    `SELECT id, embedding
     FROM memories
     WHERE id IN (${injectedIds.map(() => '?').join(',')})
       AND embedding IS NOT NULL
       AND embedding_sig = ?
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).all(...injectedIds, embeddingSig);
  if (!memories.length) {
    return;
  }

  let bestId = null;
  let bestCosine = -1;
  for (const memory of memories) {
    const score = cosineSimilarity(queryVec, blobToVec(memory.embedding));
    if (score > bestCosine) {
      bestCosine = score;
      bestId = memory.id;
    }
  }

  const threshold = Number(cfg.cosine_threshold ?? 0.65);
  if (bestId == null || bestCosine < threshold || isAlreadyBoostedInSession(db, sessionId, bestId)) {
    return;
  }

  applyOutcomeToSubset(db, row.id, [bestId], 'helpful_implicit', `l1_positive_cosine:${bestCosine.toFixed(3)}`);
}

const CJK_OR_WORD = /[\p{L}\p{N}]+/gu;

/** Normalize to a token set: lowercase, alphanumeric runs, drop 1-char tokens. */
export function featureTokens(text) {
  const out = new Set();
  for (const m of String(text ?? '').toLowerCase().matchAll(CJK_OR_WORD)) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  return out;
}

/** Fraction of this memory's tokens that appear in the reply. */
export function memoryCoverage(memTokens, replyTokens) {
  if (memTokens.size === 0) return 0;
  let hit = 0;
  for (const t of memTokens) if (replyTokens.has(t)) hit += 1;
  return hit / memTokens.size;
}

/**
 * Normalize free text to the same shape memWords is in: lowercased
 * alphanumeric runs joined by single spaces. Idempotent — normalizing an
 * already-normalized string returns it unchanged.
 */
function phraseNormalize(text) {
  return [...String(text ?? '').toLowerCase().matchAll(CJK_OR_WORD)].map((m) => m[0]).join(' ');
}

/**
 * Length (in words) of the longest verbatim word-run shared with the reply.
 *
 * The reply is normalized here, not at the call site: memWords arrives already
 * normalized to alphanumeric runs, and searching a RAW reply for that needle
 * made every punctuation mark a hard stop — a verbatim quote of
 * "Use pnpm, not npm, for installing dependencies" scored 3/7 because of two
 * commas. That truncation is content-dependent and worst for exactly the
 * comma-separated convention memories ccmem's extractor produces most, so the
 * feature read as non-discriminating when the measurement, not the signal, was
 * what was broken. Normalizing inside the function means no future caller can
 * reintroduce the asymmetry.
 */
export function longestCommonPhrase(memWords, replyText) {
  const reply = phraseNormalize(replyText);
  let best = 0;
  for (let i = 0; i < memWords.length; i += 1) {
    // Only extend while there is still a chance to beat the current record.
    for (let len = best + 1; i + len <= memWords.length; len += 1) {
      if (!reply.includes(memWords.slice(i, i + len).join(' '))) break;
      best = len;
    }
  }
  return best;
}

/**
 * Fetch memories for the probe. The existing getRecentMemories() selects only
 * (id, content) and resolves ids its own way, so it is not reusable here.
 */
function probeMemoriesByIds(db, ids) {
  if (!ids.length) return [];
  return db.prepare(
    `SELECT id, content, type, source
     FROM memories
     WHERE id IN (${ids.map(() => '?').join(',')})`
  ).all(...ids);
}

/**
 * K random active memories that have NOT been injected at any point in this
 * session — the genuine noise floor.
 *
 * The pre-existing turn_aligned=false rows are NOT that floor: ccmem injects
 * via additionalContext at UserPromptSubmit, which persists in the model's
 * context for every later turn of the session, so those rows measure a STALE
 * INJECTION (still in context, just not retrieved for this turn), not an absent
 * one. They also never fire in practice — retrieval's LIKE fallback means a
 * populated store retrieves something nearly every turn, which is why 281 live
 * rows contained zero of them — and when they do fire, a zero-retrieval streak
 * re-probes the same few memories once per turn, which is a biased sample.
 *
 * "Not injected this session" is the exclusion that makes these rows a control:
 * a memory that WAS injected earlier is still in the model's context and could
 * legitimately show up in the reply, which would inflate the floor.
 */
function randomControlMemories(db, sessionId, k) {
  if (!(k > 0)) return [];
  return db.prepare(
    `SELECT id, content, type, source
     FROM memories
     WHERE status = 'active'
       AND decay_status IN ('active', 'probation')
       AND id NOT IN (
         SELECT CAST(je.value AS INTEGER)
         FROM recent_injections AS ri, json_each(ri.mem_ids) AS je
         WHERE ri.session_id = ?
       )
     ORDER BY RANDOM()
     LIMIT ?`
  ).all(sessionId, k);
}

/**
 * Most recent UserPromptSubmit injection for this session.
 *
 * MUST read recent_injections, never memory_feedback: memory_feedback.outcome
 * is rewritten in place by the feedback logic that runs before this probe, so
 * reading it would drop exactly the turns where the legacy matcher fired.
 * session_start injections are excluded because they are not turn-aligned.
 */
function latestPromptInjectionIds(db, sessionId) {
  const row = db.prepare(
    `SELECT mem_ids, prompt_idx
     FROM recent_injections
     WHERE session_id = ? AND inject_source = 'user_prompt_submit'
     ORDER BY prompt_idx DESC, id DESC
     LIMIT 1`
  ).get(sessionId);
  const ids = parseJsonArray(row?.mem_ids).map(Number).filter(Number.isFinite);
  return { ids, promptIdx: row?.prompt_idx ?? null };
}

function l25ProbeStateKey(sessionId) {
  return `l25_probe_last_idx:${sessionId}`;
}

/**
 * Best-effort "has this injection already been probed" bookkeeping, keyed per
 * session. There is no free-form column on session_context for this, and this
 * task must not add schema, so it piggybacks on the existing config_kv
 * key/value table (already used for e.g. 'mode') with a namespaced key.
 * A failure here must never break the probe or the Stop hook: at worst a
 * turn gets re-probed once, which is far cheaper than the hook failing.
 */
function getLastProbedPromptIdx(db, sessionId) {
  try {
    const row = db.prepare(`SELECT value FROM config_kv WHERE key = ?`).get(l25ProbeStateKey(sessionId));
    return row ? Number(row.value) : null;
  } catch {
    return null;
  }
}

function setLastProbedPromptIdx(db, sessionId, promptIdx) {
  try {
    db.prepare(
      `INSERT INTO config_kv (key, value, set_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
    ).run(l25ProbeStateKey(sessionId), String(promptIdx), Date.now());
  } catch {
    // Best-effort only — see comment above.
  }
}

const CJK_RANGE = /[一-鿿぀-ヿ가-힯]/;

// Bounded excerpts, not full text. ~1KB/row against a ~200KB/day budget, and
// both live under the user's own data root alongside the transcripts and the
// memory content they quote, so the privacy delta is nil.
const PROBE_REPLY_HEAD_MAX = 600;
const PROBE_MEM_HEAD_MAX = 300;

/**
 * Build one probe row. `control` is the cohort label and is the ONLY field an
 * analyst should cohort on:
 *   null               — the memory was injected for THIS turn (main distribution)
 *   'stale_injection'  — injected earlier this session, still in the model's
 *                        context, but not retrieved for this turn
 *   'random'           — sampled at random from memories never injected this
 *                        session (the real noise floor)
 */
function buildProbeRow(mem, ctx, control) {
  const content = String(mem.content ?? '');
  const memTokens = featureTokens(content);
  if (memTokens.size < 3) return null;

  const memWords = [...content.toLowerCase().matchAll(CJK_OR_WORD)].map((m) => m[0]);

  // Reconstruct the real v0.12 matcher (matchesImplicitReference above):
  // text.includes(content) || text.includes('m' + id), both lowercased.
  const contentMatch = ctx.lowerReply.includes(content.trim().toLowerCase());
  const idLiteralMatch = ctx.lowerReply.includes(`m${mem.id}`);

  return {
    hook: 'stop',
    l25_probe: true,
    session_id: ctx.sessionId,
    prompt_idx: ctx.promptIdx,
    // Retained for continuity with rows already on disk. `control` is the
    // authoritative cohort field; this stays "was this memory retrieved for
    // this turn", which is false for both control cohorts.
    turn_aligned: control === null ? ctx.turnAligned : false,
    control,
    mem_id: mem.id,
    mem_type: mem.type,
    mem_source: mem.source,
    l25_cov: Number(memoryCoverage(memTokens, ctx.replyTokens).toFixed(4)),
    l25_lcp: longestCommonPhrase(memWords, ctx.replyText),
    // True when the reply contains the memory's bare id token (e.g. "m101"),
    // case-insensitively. Kept as its own field (separate from
    // l25_legacy_hit below) so v0.14 can analyse the content-match and
    // id-literal branches independently.
    l25_id_literal: idLiteralMatch,
    // The actual v0.12 matcher's verdict — content-substring match OR the
    // bare id literal, both case-insensitive — kept as the real control
    // baseline for v0.14, not an approximation of it.
    l25_legacy_hit: contentMatch || idLiteralMatch,
    // Live data (281 rows) confirms the decision to segment by script, though
    // not the direction originally guessed: CJK coverage is LOWER, not
    // near-binary (cov p50 0.042 vs 0.111 non-CJK), and CJK l25_lcp reaches 2
    // rather than saturating at 1. featureTokens does not word-segment CJK —
    // an unbroken run collapses to one long token that the reply must match
    // whole — so both features are structurally harder to score in CJK. One
    // threshold across both scripts would therefore be wrong in a known
    // direction; flag the script so v0.14 can fit each cohort separately.
    has_cjk: CJK_RANGE.test(content),
    mem_len: content.length,
    mem_tokens: memTokens.size,
    reply_len: ctx.replyText.length,
    // C1: without these three a row cannot be hand-labelled. v0.14 needs ~50
    // human labels ("did this reply actually use this memory?") to compute
    // precision/recall, and by then the Claude Code transcript is gone — the
    // same rotation problem that destroyed recent_injections and is the whole
    // reason v0.13 exists. reply_head is the head of the SAME window the
    // features measure (last assistant message only), so the label
    // corresponds to the features.
    transcript_path: ctx.transcriptPath,
    reply_head: ctx.replyText.slice(0, PROBE_REPLY_HEAD_MAX),
    mem_head: content.slice(0, PROBE_MEM_HEAD_MAX)
  };
}

/**
 * v0.13 A1: record L2.5 candidate features for the most recent prompt injection.
 *
 * OBSERVE-ONLY. This function and everything it calls must never modify
 * trust, outcome, or decay_status. v0.14 sets a threshold from what this
 * collects; deciding one now, without data, would inject noise into trust.
 */
export function recordL25Probe(db, sessionId, transcriptPath, config, agent = 'claude-code', entries = undefined) {
  if (config?.feedback?.l25_probe?.enabled === false) return;
  if (!sessionId) return;

  const replyText = lastAssistantTextOrEmpty(transcriptPath, agent, entries);
  if (!replyText) return;

  const { ids, promptIdx } = latestPromptInjectionIds(db, sessionId);
  if (!ids.length) return;

  // A turn that retrieved nothing writes no recent_injections row, so Stop
  // would otherwise re-pick the previous turn's row on this turn's reply.
  // The probe LABELS, it does not suppress: still record every row, and only
  // advance the probed-floor on turn_aligned=true turns.
  //
  // These rows are labelled control='stale_injection', NOT a noise floor.
  // ccmem injects via additionalContext at UserPromptSubmit, which persists in
  // the model's context for the rest of the session, so the memory is still in
  // context — just not retrieved for this turn. The genuine floor is the
  // random cohort sampled below.
  const lastProbedIdx = getLastProbedPromptIdx(db, sessionId);
  const turnAligned = lastProbedIdx === null || promptIdx > lastProbedIdx;
  if (turnAligned) {
    setLastProbedPromptIdx(db, sessionId, promptIdx);
  }

  const probeCfg = config?.feedback?.l25_probe ?? {};
  const decisionCfg = config?.metrics?.decision_data;
  const maxProbe = Number(probeCfg.max_per_turn ?? 8);
  const ctx = {
    sessionId,
    promptIdx,
    turnAligned,
    transcriptPath,
    replyText,
    replyTokens: featureTokens(replyText),
    lowerReply: replyText.toLowerCase()
  };

  for (const mem of probeMemoriesByIds(db, ids.slice(0, maxProbe))) {
    const row = buildProbeRow(mem, ctx, turnAligned ? null : 'stale_injection');
    if (row) recordDecisionMetric(row, decisionCfg);
  }

  // Only on turn-aligned turns: a zero-retrieval streak would otherwise emit a
  // fresh random cohort per repeated Stop against the same injection, which
  // over-weights the floor relative to the main distribution.
  if (!turnAligned) return;

  const k = Number(probeCfg.control_sample_size ?? 3);
  for (const mem of randomControlMemories(db, sessionId, k)) {
    const row = buildProbeRow(mem, ctx, 'random');
    if (row) recordDecisionMetric(row, decisionCfg);
  }
}
