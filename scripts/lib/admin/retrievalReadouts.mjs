/**
 * #584: what share of the store the scored rows are. `retrieval_gated` counts rows dropped from the *scored* set (the
 * nearest rows by cosine), not from the store: a reader who takes it for a store-wide ratio is off by an order of
 * magnitude, so both numbers are given side by side. Pure, so a test can feed it rows instead of a store.
 */

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)))];
}

export function summarizeCandidates(rows) {
  const counts = [];
  const pools = [];
  for (const row of rows) {
    // The recorded number of scored rows wins; `matched + gated` is what older metric lines allow.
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
  return `candidates: ${candidates} of ${pool} (${(ratio * 100).toFixed(1)}%) — rows scored, of the vectors held`;
}
