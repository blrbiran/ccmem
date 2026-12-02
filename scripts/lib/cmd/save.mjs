import { writeAudit } from '../audit.mjs';
import { loadConfig } from '../config.mjs';
import { findNearDuplicate } from '../dedup.mjs';
import { blobToVec, vecToBlob } from '../embedding/cosine.mjs';
import { getProvider } from '../embedding/provider.mjs';
import { currentEmbeddingSig } from '../embedding/signature.mjs';
import { rebuildInjectionCache } from '../injection-cache.mjs';
import { resolveProjectKey } from '../project-key.mjs';
import { evaluateTier1, evaluateTier2, evaluateTier3 } from '../threat-scan.mjs';
import { scopeAllows, supersedeMemory } from '../supersede.mjs';
import { maybeRunTier15 } from '../tier15.mjs';
import { deriveTrust } from '../trust.mjs';
import { inferType } from '../type-heuristic.mjs';

const DAY_MS = 86400000;
// #568: a constant, not a config key -- the model's day count cannot land a date decades out.
const MODEL_EXPIRY_MAX_DAYS = 365;

function clampModelDays(days) {
  return Math.min(MODEL_EXPIRY_MAX_DAYS, Math.max(1, Math.round(Number(days))));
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

export async function insertMemory(db, {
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

  const embedding = embeddingBlob !== undefined
    ? embeddingBlob
    : (resolvedDecayStatus === 'quarantine' || !embedSync ? null : await buildEmbedding(content, cfg));
  // Record what produced the vector (provider:model:dim), not just that a
  // vector exists — this is what lets the cosine lane tell "comparable" from
  // "silently wrong" later. Every path that lands a value in `embedding`
  // (buildEmbedding here, or a caller-supplied embeddingBlob) funnels through
  // this one INSERT, so this is the single place that needs to set it.
  const embeddingSig = embedding != null ? currentEmbeddingSig(getProvider(cfg), cfg) : null;
  const now = Date.now();
  // #570: `Number(null)` is 0 (finite), so the old isFinite test stored epoch 0 for every caller that omitted it.
  const touchedAt = lastTouchedAt == null ? now : Number(lastTouchedAt);
  const resolvedDepth = Number.isFinite(Number(consolidationDepth)) ? Number(consolidationDepth) : 0;
  const resolvedParentIds = Array.isArray(parentIds) && parentIds.length ? JSON.stringify(parentIds.map((id) => Number(id))) : null;
  const resolvedSummaryMeta = typeof summaryMeta === 'string' && summaryMeta.trim() ? summaryMeta : null;
  const resolvedTemporalType = ['permanent', 'temporary', 'time-bound'].includes(temporalType) ? temporalType : null;
  // #568: permanent (no decay) and an explicit expiry are different promises about the same row; refuse the combination.
  const resolvedExpiresAt = Number.isFinite(expiresAt) ? Number(expiresAt) : null;
  if (resolvedExpiresAt !== null && resolvedTemporalType === 'permanent') {
    throw Object.assign(new Error('ccmem: refused save (permanent memory cannot also expire)'), { exitCode: 64 });
  }
  // #568: every time-bound row gets a date when it is written, and expire_reason records the basis. An explicit date
  // (`save --expires`) carries no reason (NULL = explicit); a pinned row is `kept` (never dated); otherwise the model's
  // clamped day count (`model`) or the configured default (`default_ttl`, when > 0).
  let expiryAt = resolvedExpiresAt;
  let expireReason = null;
  if (resolvedTemporalType === 'time-bound' && expiryAt === null) {
    const ttlDays = Number(cfg.expiry?.time_bound_default_days ?? 30);
    if (Number(pinned)) {
      expireReason = 'kept';
    } else if (expiresInDays != null && Number.isFinite(Number(expiresInDays))) {
      expiryAt = now + clampModelDays(expiresInDays) * DAY_MS;
      expireReason = 'model';
    } else if (Number.isFinite(ttlDays) && ttlDays > 0) {
      expiryAt = now + ttlDays * DAY_MS;
      expireReason = 'default_ttl';
    }
  }
  let result;
  try {
    result = db.prepare(
      `INSERT INTO memories (
        scope,
        project_key,
        type,
        content,
        temporal_type,
        expires_at,
        expire_reason,
        summary_meta,
        embedding,
        embedding_sig,
        pinned,
        source,
        trust_score,
        consolidation_depth,
        parent_ids,
        status,
        tags,
        decay_status,
        quarantined_at,
        last_touched_at,
        origin_agent,
        session_id,
        transcript_path,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      resolvedScope,
      resolvedProjectKey,
      resolvedType,
      content,
      resolvedTemporalType,
      expiryAt,
      expireReason,
      resolvedSummaryMeta,
      embedding,
      embeddingSig,
      Number(pinned) ? 1 : 0,
      source,
      trustScore,
      resolvedDepth,
      resolvedParentIds,
      status,
      JSON.stringify(resolvedTags),
      resolvedDecayStatus,
      resolvedQuarantinedAt,
      touchedAt,
      originAgent ?? null,
      typeof provenance?.sessionId === 'string' && provenance.sessionId ? provenance.sessionId : null,
      typeof provenance?.transcriptPath === 'string' && provenance.transcriptPath ? provenance.transcriptPath : null,
      now,
      now
    );
  } catch (error) {
    error.ccmemInsertFailure = true;
    throw error;
  }

  if (Number(result.changes) !== 1) {
    throw Object.assign(new Error('ccmem: memory insert did not write a row'), { code: 'CCMEM_NO_INSERT' });
  }

  const id = Number(result.lastInsertRowid);
  rebuildInjectionCache(db, resolvedScope === 'global' ? null : resolvedProjectKey);

  if (resolvedDecayStatus === 'quarantine') {
    writeAudit(db, 'security_quarantine_in', id, {
      reason: 'tier3_at_write',
      suspicion_score: t2.score,
      evidence: t2.evidence,
      source: 'heuristic',
      pattern_version: cfg.security.scan_patterns_version
    });
  }

  return {
    id,
    scope: resolvedScope,
    project_key: resolvedProjectKey,
    type: resolvedType,
    decay_status: resolvedDecayStatus,
    embedded: embedding != null,
    source,
    consolidation_depth: resolvedDepth,
    parent_ids: resolvedParentIds
  };
}

/**
 * #567: a person's save is never refused as a duplicate (they asked for it), but it is no longer silent either: the
 * closest live memory of the same scope that clears a dedup threshold comes back as `near_duplicate`, for the CLI to
 * name on stderr. `replaces` (a memory id) retires that memory in favour of the new one: status 'superseded' with
 * superseded_by = the new id, the columns weekly synthesis already uses for the same relation (migration 022).
 */
export async function cmdSave(db, { cwd, content, scope = 'project', type = null, expiresAt = null, replaces = null }) {
  try {
    maybeRunTier15(db);
  } catch {}

  let replaced = null;
  if (replaces !== null) {
    replaced = db.prepare('SELECT id, scope, project_key, status FROM memories WHERE id = ?').get(replaces);
    if (!replaced || replaced.status !== 'active') {
      throw Object.assign(new Error(`ccmem: refused save (--replaces m${replaces}: ${replaced ? `status is ${replaced.status}` : 'no such memory'})`), { exitCode: 64, code: 'CCMEM_REPLACES_REFUSED' });
    }
    // Fact supersession R1.4: the scope rule is checked before the insert, so a refused replace leaves no orphan row.
    const newScope = scope === 'global' ? 'global' : 'project';
    if (!scopeAllows(replaced, { scope: newScope, project_key: newScope === 'global' ? null : resolveProjectKey(cwd) })) {
      throw Object.assign(new Error(`ccmem: refused save (--replaces m${replaces}: a ${newScope} memory here may not replace a ${replaced.scope} memory${replaced.project_key ? ` of ${replaced.project_key}` : ''})`), { exitCode: 64, code: 'CCMEM_REPLACES_REFUSED' });
    }
  }

  const saved = await insertMemory(db, {
    cwd,
    content,
    scope,
    type,
    // #568: pass the parsed expiry through; insertMemory refuses permanent+expiry at its single INSERT.
    ...(expiresAt === null ? {} : { expiresAt }),
    source: 'user_explicit',
    embedSync: true
  });

  if (replaced) {
    try {
      supersedeMemory(db, { oldId: replaced.id, newId: saved.id, by: 'user' });
    } catch (error) {
      if (error?.code !== 'CCMEM_REPLACES_REFUSED') {
        throw error;
      }
      throw Object.assign(new Error(`ccmem: saved memory #${saved.id}, but m${replaced.id} was not replaced: ${error.message.replace(/^ccmem: /, '')}`), { exitCode: 1 });
    }
  }

  const cfg = loadConfig();
  let nearDuplicate = null;
  if (cfg?.dedup?.enabled !== false && saved.decay_status !== 'quarantine') {
    const blob = saved.embedded ? db.prepare('SELECT embedding FROM memories WHERE id = ?').get(saved.id)?.embedding : null;
    const match = findNearDuplicate(db, {
      content,
      scope: saved.scope,
      projectKey: saved.project_key,
      contentVec: blob ? blobToVec(blob) : null,
      excludeIds: [saved.id]
    }, cfg);
    if (match) {
      nearDuplicate = match.lane === 'cosine'
        ? { id: match.id, metric: 'cosine', score: match.cosine }
        : { id: match.id, metric: 'jaccard', score: match.jaccard };
    }
  }

  return { ...saved, near_duplicate: nearDuplicate, replaced_id: replaced ? Number(replaced.id) : null };
}
