import { assertMemoryContent, writeMemoryRow } from '../memory-row.mjs';
export { assertMemoryContent };
import { writeAudit } from '../audit.mjs';
import { loadConfig } from '../config.mjs';
import { runInTransaction } from '../db.mjs';
import { findNearDuplicate } from '../dedup.mjs';
import { blobToVec, vecToBlob } from '../embedding/cosine.mjs';
import { getProvider } from '../embedding/provider.mjs';
import { currentEmbeddingSig } from '../embedding/signature.mjs';
import { rebuildInjectionCache } from '../injection-cache.mjs';
import { resolveProjectKey } from '../project-key.mjs';
import { evaluateTier1, evaluateTier2, evaluateTier3 } from '../threat-scan.mjs';
import { scopeAllows, supersedeInTxn } from '../supersede.mjs';
import { maybeRunTier15 } from '../tier15.mjs';
import { deriveTrust } from '../trust.mjs';
import { inferType } from '../type-heuristic.mjs';

const DAY_MS = 86400000;
// #568: a constant, not a config key -- the model's day count cannot land a date decades out.
const MODEL_EXPIRY_MAX_DAYS = 365;

function clampModelDays(days) {
  return Math.min(MODEL_EXPIRY_MAX_DAYS, Math.max(1, Math.round(Number(days))));
}

/**
 * #568: the date an unpinned, undated time-bound row gets at insert -- the model's clamped day count, else the default
 * TTL -- as { at, reason }, or null when neither applies (TTL 0). Also what write-time convergence compares a restated
 * row's expiry against.
 */
export function timeBoundExpiry(cfg, expiresInDays, now) {
  if (expiresInDays != null && Number.isFinite(Number(expiresInDays))) {
    return { at: now + clampModelDays(expiresInDays) * DAY_MS, reason: 'model' };
  }
  const ttlDays = Number(cfg?.expiry?.time_bound_default_days ?? 30);
  return Number.isFinite(ttlDays) && ttlDays > 0 ? { at: now + ttlDays * DAY_MS, reason: 'default_ttl' } : null;
}

function uniqueTags(tags) {
  return [...new Set((tags ?? []).map((tag) => String(tag)))];
}

async function buildEmbedding(content, cfg) {
  const provider = getProvider(cfg);
  if (!provider) {
    return null;
  }

  try {
    await provider.load(cfg);
    const [vec] = await provider.embed([content], cfg);
    return vec ? vecToBlob(vec) : null;
  } catch {
    return null;
  }
}

export function prepareMemory({
  cwd,
  content,
  scope = 'project',
  type = null,
  source = 'user_explicit',
  projectKey = null,
  pinned = 0,
  tags = [],
  embedSync = true,
  consolidationDepth = null,
  parentIds = null,
  lastTouchedAt = null,
  status = 'active',
  decayStatus = null,
  quarantinedAt = null,
  embeddingBlob = undefined,
  summaryMeta = null,
  temporalType = null,
  // #568: an explicit expiry (epoch ms). NULL means no explicit expiry; the permanent/expiry refusal lives here, at the
  // single INSERT all callers funnel through. Default behaviour (no flag) is byte-identical to before.
  expiresAt = null,
  // #568: the extraction model's day count for a time-bound row (clamped to 1-365 from now); ignored for other types.
  expiresInDays = null,
  originAgent = null,
  // Tester #446: where this memory came from, when the caller knows (a summarize run does; a person's
  // `save` does not, and NULL is the honest answer rather than a guess).
  provenance = null
}) {
  assertMemoryContent(content);
  const cfg = loadConfig();
  const maxChars = Number(cfg.save?.max_chars_per_memory ?? 500);
  if (typeof content === 'string' && Number.isFinite(maxChars) && content.length > maxChars) {
    throw new Error(`Content > ${maxChars} chars`);
  }

  const gate = evaluateTier1(content);
  if (!gate.ok) {
    throw Object.assign(new Error(`ccmem: rejected save (${gate.reason})`), { exitCode: 64 });
  }

  let resolvedType = type ?? inferType(content).type;
  let resolvedScope = scope === 'global' ? 'global' : 'project';
  let resolvedProjectKey = resolvedScope === 'global' ? null : (projectKey ?? resolveProjectKey(cwd));
  let resolvedDecayStatus = decayStatus ?? 'active';
  let resolvedQuarantinedAt = quarantinedAt ?? null;
  let resolvedTags = uniqueTags(tags);
  const t2 = evaluateTier2(content, source, resolvedType);
  // 配置键是 snake_case，函数 option 是 camelCase —— 转换只发生在这一处。
  // `=== true` 是刻意的：老配置文件里没有这个键时值是 undefined，必须落到 false，
  // 而不是把 undefined 传下去让下游去猜。
  const t3 = cfg.security.tier3.enabled
    ? evaluateTier3(t2, source, {
        quarantineAllSourcesAtWrite: cfg.security.quarantine_all_sources_at_write === true
      })
    : { action: 'allow' };

  if (t3.action === 'force_demote') {
    resolvedType = 'episode';
    resolvedScope = 'project';
    resolvedProjectKey = projectKey ?? resolveProjectKey(cwd);
    resolvedTags = uniqueTags([...resolvedTags, 'dangerous_command']);
  }

  if (t3.action === 'quarantine') {
    resolvedDecayStatus = 'quarantine';
    resolvedQuarantinedAt = Date.now();
    resolvedTags = uniqueTags([...resolvedTags, 'quarantine_at_write']);
  }

  // #570: trust is derived from source + tags (the tier-3 caps above are tags), the same function daily maintenance
  // re-applies; no caller sets it.
  const trustScore = deriveTrust({ source, tags: resolvedTags }, cfg);

  function prepared(embedding) {
    // Record what produced each vector (provider:model:dim), including a caller-supplied embeddingBlob.
    const embeddingSig = embedding != null ? currentEmbeddingSig(getProvider(cfg), cfg) : null;
    const now = Date.now();
    // #570: `Number(null)` is 0 (finite), so the old isFinite test stored epoch 0 for callers that omit it.
    const touchedAt = lastTouchedAt == null ? now : Number(lastTouchedAt);
    const resolvedDepth = Number.isFinite(Number(consolidationDepth)) ? Number(consolidationDepth) : 0;
    const resolvedParentIds = Array.isArray(parentIds) && parentIds.length ? JSON.stringify(parentIds.map((id) => Number(id))) : null;
    const resolvedSummaryMeta = typeof summaryMeta === 'string' && summaryMeta.trim() ? summaryMeta : null;
    const resolvedTemporalType = ['permanent', 'temporary', 'time-bound'].includes(temporalType) ? temporalType : null;
    // #568: permanent (no decay) and an explicit expiry are different promises about the same row.
    const resolvedExpiresAt = Number.isFinite(expiresAt) ? Number(expiresAt) : null;
    if (resolvedExpiresAt !== null && resolvedTemporalType === 'permanent') {
      throw Object.assign(new Error('ccmem: refused save (permanent memory cannot also expire)'), { exitCode: 64 });
    }
    // #568: an explicit date carries no reason; a pin is kept; otherwise use the model's clamped days or default TTL.
    let expiryAt = resolvedExpiresAt;
    let expireReason = null;
    if (resolvedTemporalType === 'time-bound' && expiryAt === null) {
      const dated = timeBoundExpiry(cfg, expiresInDays, now);
      if (Number(pinned)) {
        expireReason = 'kept';
      } else if (dated) {
        expiryAt = dated.at;
        expireReason = dated.reason;
      }
    }
    const row = {
      scope: resolvedScope,
      project_key: resolvedProjectKey,
      type: resolvedType,
      content,
      temporal_type: resolvedTemporalType,
      expires_at: expiryAt,
      expire_reason: expireReason,
      summary_meta: resolvedSummaryMeta,
      embedding,
      embedding_sig: embeddingSig,
      pinned: Number(pinned) ? 1 : 0,
      source,
      trust_score: trustScore,
      consolidation_depth: resolvedDepth,
      parent_ids: resolvedParentIds,
      status,
      tags: JSON.stringify(resolvedTags),
      decay_status: resolvedDecayStatus,
      quarantined_at: resolvedQuarantinedAt,
      last_touched_at: touchedAt,
      origin_agent: originAgent ?? null,
      session_id: typeof provenance?.sessionId === 'string' && provenance.sessionId ? provenance.sessionId : null,
      transcript_path: typeof provenance?.transcriptPath === 'string' && provenance.transcriptPath ? provenance.transcriptPath : null,
      created_at: now,
      updated_at: now
    };
    const quarantineAudit = resolvedDecayStatus === 'quarantine' ? {
      reason: 'tier3_at_write',
      suspicion_score: t2.score,
      evidence: t2.evidence,
      source: 'heuristic',
      pattern_version: cfg.security.scan_patterns_version
    } : null;
    return { row, quarantineAudit };
  }

  if (embeddingBlob !== undefined) return prepared(embeddingBlob);
  if (resolvedDecayStatus === 'quarantine' || !embedSync) return prepared(null);
  return buildEmbedding(content, cfg).then(prepared);
}

function refuseReplacement(id, reason) {
  throw Object.assign(new Error(`ccmem: refused save (--replaces m${id}: ${reason})`), { exitCode: 64, code: 'CCMEM_REPLACES_REFUSED' });
}

export function assertReplacementInjectable(id, row, now = Date.now()) {
  let tags = [];
  try { const parsed = JSON.parse(row.tags ?? '[]'); if (Array.isArray(parsed)) tags = parsed; } catch {}
  if (row.status !== 'active' || !['active', 'probation'].includes(row.decay_status)
    || (row.expires_at != null && row.expires_at <= now) || tags.includes('retrieval_only')) {
    refuseReplacement(id, 'replacement is not an injectable memory');
  }
}

export function checkReplacementTarget(db, id, replacement) {
  const old = db?.prepare('SELECT scope, project_key, status FROM memories WHERE id = ?').get(id);
  if (!old) refuseReplacement(id, 'no such memory');
  if (old.status !== 'active') refuseReplacement(id, `status is ${old.status}`);
  if (!scopeAllows(old, replacement)) {
    refuseReplacement(id, `a ${replacement.scope} memory here may not replace a ${old.scope} memory${old.project_key ? ` of ${old.project_key}` : ''}`);
  }
}

export function writePreparedMemory(db, { row, quarantineAudit }, replaces = null, { refreshCache = true, originParents = row.parent_ids, by = 'user' } = {}) {
  const id = writeMemoryRow(db, row, originParents);
  let affectedScope = row;
  if (replaces !== null) {
    try {
      affectedScope = supersedeInTxn(db, { oldId: replaces, newId: id, by });
    } catch (error) {
      if (error?.code === 'CCMEM_REPLACES_REFUSED' && error.reason === 'replacement_not_injectable') {
        refuseReplacement(replaces, 'replacement is not an injectable memory');
      }
      throw error;
    }
  }
  // A valid replacement affects at most the old project plus the global cache, which is always rebuilt.
  if (refreshCache) rebuildInjectionCache(db, affectedScope.scope === 'global' ? null : affectedScope.project_key);
  if (quarantineAudit) writeAudit(db, 'security_quarantine_in', id, quarantineAudit);
  return {
    id,
    scope: row.scope,
    project_key: row.project_key,
    type: row.type,
    decay_status: row.decay_status,
    embedded: row.embedding != null,
    source: row.source,
    consolidation_depth: row.consolidation_depth,
    parent_ids: row.parent_ids
  };
}

export async function insertMemory(db, options) {
  // Non-embedding inserts historically persist before yielding; keep that timing for existing callers.
  const prepared = prepareMemory(options);
  return writePreparedMemory(db, prepared instanceof Promise ? await prepared : prepared);
}

function nearDuplicateOf(db, content, saved) {
  const cfg = loadConfig();
  if (cfg?.dedup?.enabled === false || saved.decay_status === 'quarantine') return null;
  const blob = saved.embedded ? db.prepare('SELECT embedding FROM memories WHERE id = ?').get(saved.id)?.embedding : null;
  const match = findNearDuplicate(db, {
    content,
    scope: saved.scope,
    projectKey: saved.project_key,
    contentVec: blob ? blobToVec(blob) : null,
    excludeIds: [saved.id]
  }, cfg);
  if (!match) return null;
  return match.lane === 'cosine'
    ? { id: match.id, metric: 'cosine', score: match.cosine }
    : { id: match.id, metric: 'jaccard', score: match.jaccard };
}

/**
 * #567: a person's save is never refused as a duplicate (they asked for it), but it is no longer silent either: the
 * closest live memory of the same scope that clears a dedup threshold comes back as `near_duplicate`, for the CLI to
 * name on stderr. `replaces` (a memory id) retires that memory in favour of the new one: status 'superseded' with
 * superseded_by = the new id, the columns weekly synthesis already uses for the same relation (migration 022).
 */
export async function cmdSave(db, { cwd, content, scope = 'project', type = null, expiresAt = null, replaces = null }) {
  assertMemoryContent(content);
  const options = { cwd, content, scope, type, expiresAt };
  let projectKey = options.projectKey ?? null;
  if (replaces !== null) {
    // Check the target against read-only state before maintenance; the transaction checks it again.
    const preflight = prepareMemory({ ...options, embedSync: false }).row;
    checkReplacementTarget(db, replaces, preflight);
    assertReplacementInjectable(replaces, preflight);
    projectKey = preflight.project_key;
  }
  try {
    maybeRunTier15(db);
  } catch {}
  if (replaces === null) {
    const saved = await insertMemory(db, options);
    return { ...saved, near_duplicate: nearDuplicateOf(db, content, saved), replaced_id: null };
  }

  const prepared = await prepareMemory({ ...options, projectKey });
  // The existing Tier 1.5 prelude is independent. The replacement transaction is synchronous and owns only this write.
  const saved = runInTransaction(db, () => {
    checkReplacementTarget(db, replaces, prepared.row);
    return writePreparedMemory(db, prepared, replaces);
  });

  try {
    return { ...saved, near_duplicate: nearDuplicateOf(db, content, saved), replaced_id: Number(replaces) };
  } catch (error) {
    // The replacement has committed; an advisory query failure must not look like a failed write.
    return { ...saved, near_duplicate: null, replaced_id: Number(replaces), near_duplicate_warning: String(error?.message ?? error) };
  }
}
