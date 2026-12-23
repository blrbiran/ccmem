import test from 'node:test';
import assert from 'node:assert/strict';

// #583 / #584: the fused score is 0.4*fts + 0.2*jaccard + 0.4*cosine, but on the real store fts was 0 in every scored
// row (899/899) and no command said so; and `gated` is a count within the candidate set, not within the store, which no
// output explained. These summarize what actually happened, so the two facts are readable instead of derivable.
const { summarizeLexical, summarizeCandidates } = await import('../../scripts/lib/admin/retrievalReadouts.mjs');

test('summarizeCandidates keeps matched+gated against the pool, and never invents a denominator (#584)', () => {
  const rows = [
    { matched: 6, gated: 24, retrieval_pool: 353 },
    { matched: 2, gated: 27, retrieval_pool: 357 },
    { matched: 0, gated: 30, retrieval_pool: 353 }
  ];
  const r = summarizeCandidates(rows);
  // Median of [30, 29, 30] is 30 (the issue's p50 29 came from a longer real window, not from these three rows).
  assert.equal(r.matched_gated_p50, 30);
  assert.equal(r.pool_p50, 353);
  assert.ok(r.ratio_p50 > 0.07 && r.ratio_p50 < 0.09);
});

test('summarizeCandidates returns nulls rather than zeros when the store has no A-path rows (#584)', () => {
  assert.deepEqual(summarizeCandidates([{ matched: null, gated: null, retrieval_pool: null }]), {
    matched_gated_p50: null,
    pool_p50: null,
    ratio_p50: null
  });
});

// #584: once prompt-submit records the authoritative candidate-set size, it wins over the matched+gated reconstruction
// (which only equals the pool while the relevance floor is not binding). Rows written before the field existed still
// fall back, so old metrics keep reading.
test('summarizeCandidates prefers the recorded candidate size and falls back to matched+gated (#584)', () => {
  const rows = [
    { retrieval_candidates: 353, matched: 6, gated: 24, retrieval_pool: 353 },
    { matched: 2, gated: 27, retrieval_pool: 353 }
  ];
  const r = summarizeCandidates(rows);
  assert.equal(r.matched_gated_p50, 353);
  assert.equal(r.pool_p50, 353);
});

// #584 acceptance 5: the fact "the denominator is the candidate set" must be readable in one line, not only in code.
test('the candidate line names both numbers and the ratio (#584)', async () => {
  const { candidateLine } = await import('../../scripts/lib/admin/retrievalReadouts.mjs');
  const line = candidateLine({ matched_gated_p50: 29, pool_p50: 353, ratio_p50: 0.082 });
  assert.match(line, /29/);
  assert.match(line, /353/);
  assert.match(line, /8\.2%/);
});
