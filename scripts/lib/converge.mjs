import { createHash } from 'node:crypto';
import { writeAudit } from './audit.mjs';
import { runInTransaction } from './db.mjs';
import { trigramJaccard } from './dedup.mjs';
import { blobToVec, cosineSimilarity } from './embedding/cosine.mjs';
import { INJECTABLE_WHERE } from './injectable.mjs';
import { scopeAllows } from './supersede.mjs';
import { timeBoundExpiry } from './cmd/save.mjs';

// Write-time convergence, slice S1 (spec docs/superpowers/specs/2026-12-18-write-time-convergence-design.md §3.1,
// §3.4; plan docs/superpowers/plans/2026-12-18-converge-s1-shadow.md). The summarize task shows the model the memories
// it already knows about (this session's own rows, and the rows injected into the session), the model may answer
// `same_as` / `replaces` per item, and this module decides what such an answer is worth. In shadow nothing here retires
// or edits a memory: a validated `same_as` becomes a keyed `memory_restated` audit instead of a new row, and every
// other decision is only recorded.

// C4a's trigram lane, the dedup Jaccard bar.
const OP_JACCARD_FLOOR = 0.3;
const SESSION_CANDIDATES_DEFAULT = 30;
const OP_FLOOR_DEFAULT = 0.75;

/** `off` is the pre-convergence path (the Q4 instruction-file strip applies in every mode). S1 has no `apply`: any other value runs shadow, and says which it was asked. */
export function convergeMode(cfg) {
  const requested = cfg?.converge?.mode ?? 'shadow';
  return { mode: requested === 'off' ? 'off' : 'shadow', requested };
}

export function contentDigest(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function sessionCandidatesMax(cfg) {
  const value = Number(cfg?.converge?.session_candidates_max ?? SESSION_CANDIDATES_DEFAULT);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : SESSION_CANDIDATES_DEFAULT;
}

function opFloor(cfg) {
  const value = Number(cfg?.converge?.op_floor ?? OP_FLOOR_DEFAULT);
  return Number.isFinite(value) ? value : OP_FLOOR_DEFAULT;
}

/**
 * §3.1: every id the model is shown, with the text it saw, whether that text was the whole memory, and the SHA-256 of
 * the whole memory read now (C4). The injected candidates keep their own prompt section and their 200-char cut (the
 * #570 judgment reads them unchanged); this session's still-injectable rows not already among them are listed in full.
 * Only an entry shown in full may be a `replaces` target.
 */
export function readShownSet(db, { sessionId, usedCandidates, cfg }) {
  const shown = new Map();
  for (const candidate of usedCandidates) {
    const full = String(candidate.fullContent ?? candidate.content);
    shown.set(candidate.id, {
      id: candidate.id,
      text: candidate.content,
      full: candidate.content === full,
      digest: contentDigest(full),
      lane: 'injected'
    });
  }
  const sessionEntries = [];
  const max = sessionCandidatesMax(cfg);
  if (max > 0) {
    const rows = db.prepare(
      `SELECT id, content FROM memories
       WHERE session_id = ?
       ${INJECTABLE_WHERE}
       ORDER BY id DESC
       LIMIT ?`
    ).all(sessionId, max);
    for (const row of rows) {
      const id = Number(row.id);
      if (shown.has(id)) {
        continue;
      }
      const entry = { id, text: String(row.content), full: true, digest: contentDigest(row.content), lane: 'session' };
      shown.set(id, entry);
      sessionEntries.push(entry);
    }
  }
  return { shown, sessionEntries };
}

function tagList(tags) {
  try {
    const parsed = JSON.parse(tags ?? '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function readTarget(db, id) {
  return db.prepare(
    `SELECT id, content, type, scope, project_key, pinned, source, tags, created_at, expires_at, embedding, embedding_sig,
       (1 ${INJECTABLE_WHERE}) AS injectable
     FROM memories WHERE id = ?`
  ).get(id);
}

/**
 * The would-be result of `replace` under C4/C5/C6 (S2 enforces it; S1 only records it). The first failing check names
 * the result; `pass` means S2 would retire the target.
 */
function replaceGate(entry, target, { scope, projectKey, snapshotObservedAt, processedAt }) {
  // Transcript cursor R3.5: a target this session's earlier chunk inserted was written at processing time, after a
  // backlog's later chunk was spoken; cursor order already guarantees that chunk is newer, so it is compared by
  // processing time. Any other target keeps content time.
  const at = entry.lane === 'session' && Number.isFinite(processedAt) ? processedAt : snapshotObservedAt;
  if (!entry.full) return 'truncated_target';
  if (Number(target.pinned) === 1) return 'pinned';
  if (target.source === 'user_explicit') return 'user_explicit';
  if (tagList(target.tags).includes('orca-correction')) return 'orca_correction';
  if (!scopeAllows(target, { scope, project_key: projectKey })) return 'scope';
  if (target.type === 'episode' || target.type === 'consolidated') return 'type';
  if (!(Number.isFinite(at) && at > Number(target.created_at))) return 'chronology';
  if (!target.injectable || contentDigest(target.content) !== entry.digest) return 'target_changed';
  return 'pass';
}

/**
 * Review B1: a restatement is suppressed only when the target carries the item's claim everywhere and for as long as the
 * item would have: a global target, or a project target of the item's own project when the item is project-scoped (a
 * global item restating a project row would otherwise never reach the other projects); a target that does not expire, or
 * -- for a time-bound item -- one that expires no earlier than the item would (now + its expires_in_days, else the default
 * TTL, exactly as insertMemory would date it); and a claim row, not an episode or a consolidated summary. Null when it
 * covers.
 */
function coverGap(target, item, { scope, projectKey, cfg }) {
  const scopeCovers = target.scope === 'global'
    || (target.scope === 'project' && scope === 'project' && (target.project_key ?? null) === (projectKey ?? null));
  if (!scopeCovers) return 'scope';
  if (target.expires_at != null) {
    const itemExpiry = item.temporal_type === 'time-bound' ? timeBoundExpiry(cfg, item.expires_in_days, Date.now()) : null;
    if (!itemExpiry || Number(target.expires_at) < itemExpiry.at) return 'lifetime';
  }
  if (target.type === 'episode' || target.type === 'consolidated') return 'type';
  return null;
}

/**
 * Review S2: an injected memory was shown cut at 200 characters and with no `replaces` on offer, so a refinement of it
 * can come back as `same_as`. Such a `same_as` is trusted only where today's dedup would have dropped the item anyway:
 * dedup's scope isolation and dedup's thresholds.
 */
function dedupLevel(target, { scope, projectKey }, cosine, jaccard, cfg) {
  const sameScope = target.scope === scope && (scope === 'global' || (target.project_key ?? null) === (projectKey ?? null));
  const cosineThreshold = Number(cfg?.dedup?.cosine_threshold ?? 0.85);
  const jaccardThreshold = Number(cfg?.dedup?.jaccard_threshold ?? 0.3);
  return sameScope && ((cosine ?? 0) >= cosineThreshold || jaccard >= jaccardThreshold);
}

/**
 * The model's op for one item, checked against the shown set (C4) and the similarity floor (C4a). `valid` is true only
 * for an op that names a shown id near the item. A `same` must also be covered by its target (B1), and one naming an
 * injected memory must be a dedup-level match (S2). For `replace` the would-be gate is attached as well.
 */
export function classifyOp(db, item, { shown, contentVec, sig, cfg, scope, projectKey, snapshotObservedAt, processedAt }) {
  const hasSame = item.same_as != null;
  const hasReplaces = item.replaces != null;
  if (!hasSame && !hasReplaces) {
    return { op: 'add', valid: true };
  }
  if (hasSame && hasReplaces) {
    return { op: 'add', valid: false, reason: 'both_ops', same_as: item.same_as, replaces: item.replaces };
  }
  const op = hasSame ? 'same' : 'replace';
  const targetId = hasSame ? item.same_as : item.replaces;
  const decision = { op, target_id: targetId, ...(item.kind ? { kind: item.kind } : {}) };
  const entry = shown.get(targetId);
  if (!entry) {
    return { ...decision, valid: false, reason: 'not_shown' };
  }
  decision.target_lane = entry.lane;
  const target = readTarget(db, targetId);
  if (!target) {
    return { ...decision, valid: false, reason: 'target_changed' };
  }
  decision.cross_type = target.type !== item.type;
  const cosine = contentVec && sig && target.embedding && target.embedding_sig === sig
    ? cosineSimilarity(contentVec, blobToVec(target.embedding))
    : null;
  const jaccard = trigramJaccard(item.content, target.content, Number(cfg?.dedup?.trigram_size ?? 3));
  decision.target_cosine = cosine;
  decision.target_jaccard = jaccard;
  if (!((cosine ?? 0) >= opFloor(cfg) || jaccard >= OP_JACCARD_FLOOR)) {
    return { ...decision, valid: false, reason: 'dissimilar_target' };
  }
  if (op === 'same') {
    const gap = coverGap(target, item, { scope, projectKey, cfg });
    if (gap) {
      return { ...decision, valid: false, reason: gap };
    }
    if (entry.lane === 'injected' && !dedupLevel(target, { scope, projectKey }, cosine, jaccard, cfg)) {
      return { ...decision, valid: false, reason: 'injected_not_duplicate' };
    }
  }
  if (op === 'replace') {
    decision.gate = replaceGate(entry, target, { scope, projectKey, snapshotObservedAt, processedAt });
  }
  return { ...decision, valid: true, digest: entry.digest };
}

/**
 * Shadow's one write for a validated `same_as` (§3.2 step 1 without the `updated_at` touch, §3.4): inside one
 * IMMEDIATE transaction the target is re-read and must still be injectable with the digest captured when it was shown
 * (C4); then a `memory_restated` audit carrying the full item and its provenance, written once per (target, session,
 * item digest) so a replayed task adds no second one (C8). Returns null when it restated, else the reason the item goes
 * on today's path. Any error is that reason too: convergence never fails an item (C7).
 */
export function restateInShadow(db, { targetId, digest, item, provenance }) {
  try {
    return runInTransaction(db, () => {
      const row = db.prepare(`SELECT content FROM memories WHERE id = ? ${INJECTABLE_WHERE}`).get(targetId);
      if (!row || contentDigest(row.content) !== digest) {
        return 'target_changed';
      }
      const itemDigest = contentDigest(item.content);
      const prior = db.prepare(
        `SELECT 1 FROM audit_log_targets t JOIN audit_log a ON a.id = t.audit_id
         WHERE t.mem_id = ? AND a.action = 'memory_restated'
           AND json_extract(a.details, '$.session_id') = ? AND json_extract(a.details, '$.item_digest') = ?
         LIMIT 1`
      ).get(targetId, provenance.session_id, itemDigest);
      if (!prior) {
        writeAudit(db, 'memory_restated', targetId, {
          ...provenance,
          content: item.content,
          item_digest: itemDigest,
          type: item.type,
          scope: item.scope,
          lane: 'model',
          mode: 'shadow'
        });
      }
      return null;
    });
  } catch {
    return 'restate_error';
  }
}

/** One `converge_shadow` audit per item. It names no memory (affected_ids stays null) and never fails the task (C7). */
export function writeShadowAudit(db, details) {
  try {
    writeAudit(db, 'converge_shadow', null, details);
  } catch {
    // The decision record is lost; the item's own outcome is already written.
  }
}
