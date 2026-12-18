import { writeAudit } from './audit.mjs';
import { loadConfig } from './config.mjs';
import { blobToVec, cosineSimilarity } from './embedding/cosine.mjs';
import { getProvider } from './embedding/provider.mjs';
import { currentEmbeddingSig } from './embedding/signature.mjs';
import { hasUsableFts } from './db.mjs';
import { ftsTokens } from './retrieval.mjs';

function trigramSet(text, size = 3) {
  const value = String(text ?? '').toLowerCase().trim();
  if (!value || value.length < size) {
    return new Set();
  }

  const set = new Set();
  for (let i = 0; i <= value.length - size; i += 1) {
    set.add(value.slice(i, i + size));
  }
  return set;
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) {
    return 0;
  }

  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) {
      intersection += 1;
    }
  }
  return intersection / (a.size + b.size - intersection);
}

function scopedWhere(scope, alias = '') {
  const scopeClause = scope === 'global' ? `${alias}scope = 'global'` : `${alias}scope = 'project' AND ${alias}project_key = ?`;
  return `${scopeClause} AND ${alias}status = 'active' AND ${alias}decay_status IN ('active', 'probation')`;
}

/**
 * #567: the candidates a new memory is compared against. It used to be only the 20 most recently touched rows of the
 * scope, so a duplicate of anything older was never seen. Now the union of
 *   - the `fts_candidate_limit` most recently touched rows (unchanged),
 *   - the `fts_candidate_limit` best FTS hits on the content's own words (any of them, ranked by bm25), and
 *   - the `cosine_candidate_limit` nearest vectors of the scope under the current signature (when a vector exists;
 *     the same full scan retrieval does per prompt).
 * Rows in `excludeIds` (the memory being saved, or the one it replaces) are never candidates.
 */
function candidateRows(db, { scope, projectKey, ftsQuery, contentVec, sig, limit, cosineLimit, excludeIds }) {
  const where = scopedWhere(scope);
  const params = scope === 'global' ? [] : [projectKey];
  const byId = new Map();
  const add = (row) => {
    if (!excludeIds.has(Number(row.id)) && !byId.has(Number(row.id))) byId.set(Number(row.id), row);
  };

  db.prepare(
    `SELECT id, content, embedding, embedding_sig FROM memories
     WHERE ${where}
     ORDER BY last_touched_at DESC, id DESC
     LIMIT ?`
  ).all(...params, limit + excludeIds.size).forEach(add);

  if (ftsQuery && hasUsableFts(db)) {
    try {
      db.prepare(
        `SELECT m.id, m.content, m.embedding, m.embedding_sig
         FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
         WHERE memories_fts MATCH ? AND ${scopedWhere(scope, 'm.')}
         ORDER BY bm25(memories_fts)
         LIMIT ?`
      ).all(ftsQuery, ...params, limit + excludeIds.size).forEach(add);
    } catch {
      // A query the FTS parser refuses only loses this lane; recent and cosine candidates still run.
    }
  }

  if (contentVec && sig && cosineLimit > 0) {
    const scored = [];
    for (const row of db.prepare(
      `SELECT id, content, embedding, embedding_sig FROM memories
       WHERE ${where} AND embedding IS NOT NULL AND embedding_sig = ?`
    ).iterate(...params, sig)) {
      if (excludeIds.has(Number(row.id))) continue;
      scored.push({ row, cosine: cosineSimilarity(contentVec, blobToVec(row.embedding)) });
    }
    scored.sort((a, b) => b.cosine - a.cosine).slice(0, cosineLimit).forEach(({ row }) => add(row));
  }

  return [...byId.values()];
}

/** Trigram Jaccard of two texts, as the dedup lanes compute it. */
export function trigramJaccard(a, b, size = 3) {
  return jaccard(trigramSet(a, size), trigramSet(b, size));
}

/**
 * The closest live memory of the scope by max(trigram Jaccard, cosine), whatever its score; null when there is no
 * candidate. Write-time convergence (spec 2026-12-18 §3.4, Q5) records it for every item, so it comes from the one scan
 * dedup already runs. Pure: it writes nothing.
 */
export function nearestNeighbour(db, { content, scope, projectKey, contentVec = null, excludeIds = [] }, config) {
  const ftsQuery = ftsTokens(String(content ?? '')).map((token) => `"${token}"`).join(' OR ');
  if (!ftsQuery) {
    return null;
  }

  // Same-dimension, different-model vectors compare as plausible-but-wrong
  // cosine scores, not the safe all-zero of a length mismatch — so a
  // candidate embedded under a stale signature must be skipped from the
  // cosine lane entirely (not just scored low), or a real duplicate check
  // can silently pass a near-duplicate through, or worse, silently reject a
  // genuinely new memory as a false duplicate. The trigram/jaccard lane is
  // unaffected and still runs over every candidate regardless of signature.
  const sig = contentVec ? currentEmbeddingSig(getProvider(config), config) : null;
  const candidates = candidateRows(db, {
    scope: scope === 'global' ? 'global' : 'project',
    projectKey,
    ftsQuery,
    contentVec,
    sig,
    limit: Number(config?.dedup?.fts_candidate_limit ?? 20),
    cosineLimit: Number(config?.dedup?.cosine_candidate_limit ?? 20),
    excludeIds: new Set(excludeIds.map(Number))
  });
  if (!candidates.length) {
    return null;
  }

  const trigrams = trigramSet(content, Number(config?.dedup?.trigram_size ?? 3));
  let bestCandidate = null;
  let bestJaccard = 0;
  let bestCosine = 0;
  let bestScore = 0;

  for (const candidate of candidates) {
    const trigramScore = jaccard(trigrams, trigramSet(candidate.content, Number(config?.dedup?.trigram_size ?? 3)));
    let cosineScore = 0;
    // `sig &&` matters now that a missing provider yields null rather than a
    // never-matching string: without it, a null signature would compare equal to
    // every pre-signature row and re-open the exact cosine lane this guard closes.
    if (contentVec && candidate.embedding && sig && candidate.embedding_sig === sig) {
      cosineScore = cosineSimilarity(contentVec, blobToVec(candidate.embedding));
    }
    const score = Math.max(trigramScore, cosineScore);
    if (score > bestScore) {
      bestScore = score;
      bestCandidate = candidate;
      bestJaccard = trigramScore;
      bestCosine = cosineScore;
    }
  }

  if (!bestCandidate) {
    return null;
  }
  return { id: Number(bestCandidate.id), jaccard: bestJaccard, cosine: bestCosine };
}

/**
 * The closest live memory of the scope by trigram Jaccard or cosine, when either clears its threshold; null otherwise.
 * Pure: it writes nothing (the daemon's dedupCheck and `ccmem save` decide what a match means).
 */
export function findNearDuplicate(db, args, config) {
  return duplicateOf(nearestNeighbour(db, args, config), config);
}

function duplicateOf(nearest, config) {
  const jaccardThreshold = Number(config?.dedup?.jaccard_threshold ?? 0.3);
  const cosineThreshold = Number(config?.dedup?.cosine_threshold ?? 0.85);
  if (!nearest || !(nearest.jaccard >= jaccardThreshold || nearest.cosine >= cosineThreshold)) {
    return null;
  }
  return { ...nearest, lane: nearest.cosine >= cosineThreshold ? 'cosine' : 'trigram' };
}

export function dedupCheck(db, { content, scope, projectKey, contentVec = null }, cfgOverride = null) {
  const config = cfgOverride ?? loadConfig();
  if (config?.dedup?.enabled === false) {
    return { skipped: true, reason: 'disabled' };
  }

  const nearest = nearestNeighbour(db, { content, scope, projectKey, contentVec }, config);
  const match = duplicateOf(nearest, config);
  if (!match) {
    // `nearest` (best candidate below the thresholds, or null) is what convergence's shadow audit records.
    return { skipped: false, duplicate: false, nearest };
  }

  db.prepare(
    `UPDATE memories
     SET updated_at = ?
     WHERE id = ?`
  ).run(Date.now(), match.id);
  writeAudit(db, 'summarize_skip_duplicate', match.id, {
    jaccard: match.jaccard,
    cosine: match.cosine || null,
    lane: match.lane,
    new_content_excerpt: String(content ?? '').slice(0, 80)
  });

  return {
    skipped: false,
    duplicate: true,
    existingId: match.id,
    lane: match.lane,
    nearest
  };
}
