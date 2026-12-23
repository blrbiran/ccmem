import test from 'node:test';
import assert from 'node:assert/strict';

import { kappa, sameFactTable, clusterBootstrap, holm, scoreList, verdict } from '../../scripts/analysis/history-eval/score.mjs';

const L = (label, duplicateOf = null, outdated = false) => ({ label, duplicateOf, outdated });

test('a duplicate costs only the arm that delivered both copies', () => {
  const labels = { 1: L('relevant'), 2: L('relevant', 1), 3: L('relevant', 2), 4: L('irrelevant'), 5: L('relevant', null, true), 6: L('uncertain') };
  const only2 = scoreList([2], labels);
  assert.deepEqual([only2.useful, only2.wasted], [1, 0], 'the merged row is not charged for a source another arm delivered');
  const all = scoreList([1, 2, 3, 4, 5, 6], labels);
  assert.deepEqual([all.useful, all.duplicate, all.irrelevant, all.outdated, all.uncertain, all.wasted], [1, 2, 1, 1, 1, 4]);
});

test('mutual duplicate_of does not loop, and an irrelevant copy does not claim the fact', () => {
  assert.equal(scoreList([1, 2], { 1: L('irrelevant', 2), 2: L('relevant', 1) }).useful, 1);
});

test('an unlabelled delivery is an error, never a silent zero', () => {
  assert.throws(() => scoreList([9], {}), /no label/);
});

test('prompts of one session do not count as independent evidence', () => {
  const spread = Array.from({ length: 40 }, (_, i) => ({ cluster: `s${i}`, value: i % 4 === 0 ? -1 : 1 }));
  const lumped = spread.map((row, i) => ({ ...row, cluster: `s${i % 2}` }));
  const wide = (r) => r.ci95[1] - r.ci95[0];
  const a = clusterBootstrap(spread, { seed: 1, draws: 2000 });
  assert.equal(a.mean, 0.5);
  assert.ok(a.p < 0.05 && a.ci95[0] > 0);
  assert.equal(clusterBootstrap(lumped, { seed: 1, draws: 2000 }).clusters, 2);
  assert.notEqual(wide(a), wide(clusterBootstrap(lumped, { seed: 1, draws: 2000 })));
  assert.equal(clusterBootstrap(spread.map((r) => ({ ...r, value: 0 })), { seed: 1, draws: 200 }).p, 1);
});

test('holm steps down and stays monotone', () => {
  const adjusted = holm([{ key: 'a', p: 0.01 }, { key: 'b', p: 0.04 }, { key: 'c', p: 0.03 }]);
  assert.deepEqual(['a', 'b', 'c'].map((key) => Number(adjusted.get(key).toFixed(4))), [0.03, 0.06, 0.06]);
});

test('every verdict, including the two that must not be confused', () => {
  const m = (mean, pHolm, half = 0.05) => ({ mean, pHolm, ci90: [mean - half, mean + half] });
  assert.equal(verdict({ useful: m(-0.4, 0.001), wasted: m(0, 1) }), 'beneficial');
  assert.equal(verdict({ useful: m(0, 1), wasted: m(-0.4, 0.001) }), 'harmful');
  assert.equal(verdict({ useful: m(-0.4, 0.001), wasted: m(-0.4, 0.001) }), 'trade-off');
  assert.equal(verdict({ useful: m(0.02, 0.8), wasted: m(0, 1) }), 'no measurable difference');
  assert.equal(verdict({ useful: m(0.02, 0.8, 0.3), wasted: m(0, 1) }), 'insufficient evidence');
  assert.equal(verdict({ useful: m(-0.06, 0.001, 0.02), wasted: m(0, 1) }), 'no measurable difference', 'significant but below the margin is not a benefit');
});

test('agreement on duplicates compares which rows go together, not which copy was named first', () => {
  const row = (label, duplicateOf = null) => ({ label, duplicateOf });
  const a = { 1: row('relevant'), 2: row('relevant', 1), 3: row('relevant'), 4: row('irrelevant') };
  const b = { 1: row('relevant', 2), 2: row('relevant'), 3: row('relevant'), 4: row('irrelevant') };
  assert.deepEqual(sameFactTable([[a, b]]), [[2, 0], [0, 1]]);
  assert.equal(kappa([[2, 0], [0, 1]]), 1);
  assert.equal(kappa([[1, 1], [1, 1]]), 0);
});
