import test from 'node:test';
import assert from 'node:assert/strict';

// #583 / #584: the fused score is 0.4*fts + 0.2*jaccard + 0.4*cosine, but on the real store fts was 0 in every scored
// row (899/899) and no command said so; and `gated` is a count within the candidate set, not within the store, which no
// output explained. These summarize what actually happened, so the two facts are readable instead of derivable.
const { summarizeLexical, summarizeCandidates } = await import('../../scripts/lib/admin/retrievalReadouts.mjs');

test('summarizeLexical counts scored rows and rows with any FTS signal (#583)', () => {
  const rows = [
    { scores: JSON.stringify([{ fts: 0, jac: 0.01, cos: 0.5 }, { fts: 0, jac: 0.2, cos: 0.6 }]) },
    { scores: JSON.stringify([{ fts: 0.33, jac: 0.1, cos: 0.7 }]) },
    { scores: null }
  ];
  assert.deepEqual(summarizeLexical(rows), { scored: 3, with_fts: 1 });
});

test('summarizeLexical reports a zero, not an omission, when nothing matched lexically (#583)', () => {
  const rows = [{ scores: JSON.stringify([{ fts: 0, jac: 0, cos: 0.62 }]) }];
  assert.deepEqual(summarizeLexical(rows), { scored: 1, with_fts: 0 });
});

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

test('a row whose scores text is malformed is skipped, not counted as a hit (#583)', () => {
  const rows = [{ scores: 'not json' }, { scores: JSON.stringify([{ fts: 0.5 }]) }];
  assert.deepEqual(summarizeLexical(rows), { scored: 1, with_fts: 1 });
});

// The production caller is diagnose, which feeds rows from collectInjectionRows; those already carry a parsed array,
// not the TEXT column. Counting that shape as "no scores" would report a zero-store when the signal was present.
test('summarizeLexical reads the parsed array diagnose actually passes (#583)', () => {
  const rows = [
    { scores: [{ fts: 0.5, jac: 0.1, cos: 0.7 }] },
    { scores: [{ fts: 0, jac: 0, cos: 0.6 }] }
  ];
  assert.deepEqual(summarizeLexical(rows), { scored: 2, with_fts: 1 });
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
// #583 follow-up: the lexical line read as an alarm ("contributed nothing") on a store that runs fts.mode "and", where a
// row gets an FTS signal only when it holds every query word -- the 2026-12-02 offline evaluation kept "and" knowing
// this. The line now says so plainly under "and"; under "or" a zero is still worth a look and keeps its old wording.
test('lexicalLine calls a low FTS share expected under fts.mode "and", and keeps the zero verdict under "or" (#583)', async () => {
  const { lexicalLine } = await import('../../scripts/lib/admin/retrievalReadouts.mjs');
  const andLine = lexicalLine({ scored: 899, with_fts: 0 }, 0.4, 'and');
  // mutation: drop the ftsMode === 'and' branch -> "contributed nothing" again, red
  assert.match(andLine, /expected under retrieval\.fts\.mode "and".*rarely contributes.*nothing to fix/);
  assert.doesNotMatch(andLine, /contributed nothing/);
  assert.match(lexicalLine({ scored: 10, with_fts: 3 }, 0.4, 'and'), /3\/10 .*expected under retrieval\.fts\.mode "and"/);
  assert.match(lexicalLine({ scored: 899, with_fts: 0 }, 0.4, 'or'), /the lexical term contributed nothing to any of them$/);
  assert.doesNotMatch(lexicalLine({ scored: 10, with_fts: 3 }, 0.4, 'or'), /expected|contributed nothing/);
});

// #583 follow-up: README said the shadow OR measurement runs on every prompt ("set false to disable") after its default
// became false; a reader would wait for a readout that never comes.
test('README describes retrieval.fts.shadow_or with its real default (#583)', async () => {
  const { readFileSync } = await import('node:fs');
  const { DEFAULT_CONFIG } = await import('../../scripts/lib/config.mjs');
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  assert.equal(DEFAULT_CONFIG.retrieval.fts.shadow_or, false);
  // mutation: restore the old README sentence -> red
  assert.match(readme, /off by default: set `retrieval\.fts\.shadow_or: true`/);
  assert.doesNotMatch(readme, /`retrieval\.fts\.shadow_or: false` turns it off/);
});
