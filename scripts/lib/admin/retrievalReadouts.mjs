/**
 * #583 / #584 readouts. Both are pure so the criterion can feed them rows instead of a store.
 *
 * #583: the fused score is `0.4*fts + 0.2*jaccard + 0.4*cosine`. On a real store the lexical term measured 0 in 899 of
 * 899 scored rows, and nothing said so — the configured 0.4 weight was decoration. `summarizeLexical` makes the
 * channel's actual contribution countable.
 *
 * #584: `gated` counts rows dropped from the *candidate set* (`cosine top 2×limit ∪ FTS/LIKE`), not from the store. A
 * reader who takes it for a store-wide ratio is off by an order of magnitude. `summarizeCandidates` keeps both
 * numbers side by side.
 */

function parseScores(text) {
  // Two callers: the TEXT column (raw string) and collectInjectionRows, which
  // returns the scores already parsed into an array. Both shapes must count.
  if (Array.isArray(text)) {
    return text.filter((item) => item && typeof item === 'object');
  }
  try {
    const value = JSON.parse(text ?? '[]');
    return Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : [];
  } catch {
    return [];
  }
}

export function summarizeLexical(rows) {
  let scored = 0;
  let withFts = 0;
  for (const row of rows) {
    const items = parseScores(row.scores);
    if (!items.length) continue;
    scored += items.length;
    withFts += items.filter((item) => Number(item.fts) > 0).length;
  }
  return { scored, with_fts: withFts };
}

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)))];
}

export function summarizeCandidates(rows) {
  const counts = [];
  const pools = [];
  for (const row of rows) {
    // prompt-submit now records the authoritative candidate-set size (`scored.length` from
    // the retrieval result). It wins over `matched + gated`, which only equals the pool when the
    // relevance floor is not binding. Rows written before that field existed keep the fallback.
    const recorded = row.retrieval_candidates == null ? NaN : Number(row.retrieval_candidates);
    const matched = row.matched == null ? NaN : Number(row.matched);
    // prompt-submit writes `retrieval_gated` into the metric line; older callers
    // (the unit test, any hand-built row) used `gated`. Accept both, prefer the field
    // that is actually written.
    const gatedRaw = row.retrieval_gated ?? row.gated;
    const gated = gatedRaw == null ? NaN : Number(gatedRaw);
    const pool = row.retrieval_pool == null ? NaN : Number(row.retrieval_pool);
    const candidateSet = Number.isFinite(recorded) && recorded >= 0
      ? recorded
      : (Number.isFinite(matched) && Number.isFinite(gated) ? matched + gated : NaN);
    if (Number.isFinite(candidateSet)) counts.push(candidateSet);
    if (Number.isFinite(pool) && pool > 0) pools.push(pool);
  }
  const matchedGated = percentile(counts, 0.5);
  const pool = percentile(pools, 0.5);
  const ratio = matchedGated != null && pool ? matchedGated / pool : null;
  return {
    matched_gated_p50: matchedGated,
    pool_p50: pool,
    ratio_p50: ratio == null ? null : Math.round(ratio * 10000) / 10000
  };
}

/** One line a person can read: both numbers, the ratio, and what the denominator means (#584 acceptance 5). */
export function candidateLine(readout) {
  const { matched_gated_p50: candidates, pool_p50: pool, ratio_p50: ratio } = readout;
  if (candidates == null || pool == null) return 'candidates: no path-A prompts in the window';
  return `candidates: ${candidates} of ${pool} (${(ratio * 100).toFixed(1)}%) — denominator is the candidate set (cosine top 2×limit ∪ FTS/LIKE), not the store`;
}

/** #583: the lexical channel's actual share, and a plain statement when it contributed nothing. */
export function lexicalLine(readout, weight = 0.4) {
  const { scored, with_fts: withFts } = readout;
  if (!scored) return `lexical: no scored rows in the window (weight ${weight} cannot be measured)`;
  const share = withFts / scored;
  const verdict = withFts === 0 ? `; the lexical term contributed nothing to any of them` : '';
  return `lexical: ${withFts}/${scored} scored rows had an FTS signal (${(share * 100).toFixed(1)}%); weight ${weight}${verdict}`;
}