import test from 'node:test';
import assert from 'node:assert/strict';

import { decide } from '../../scripts/analysis/eval-corpus/decide.mjs';

// Spec 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1, R1.4 and criteria 8, 9, 11. The rule was fixed
// before any run; these fixtures pin each branch of it, so a changed threshold or a flipped comparison is visible.
const RUBRIC = 'r1';
const SEEDS = [1, 2];

function scenario({ real = 80, gains = 0, noisy = 0, losses = 0, disagree = 0, unjudged = 0 }) {
  const cases = [];
  const replay = [];
  const labelRows = [];
  const label = (caseId, memoryId, labels) => labels.forEach((value, index) => labelRows.push({ caseId, memoryId, seed: SEEDS[index], rubricSha256: RUBRIC, label: value, relation: null, reason: 'x' }));
  for (let i = 0; i < real; i += 1) {
    const id = `c${i}`;
    cases.push({ id, origin: 'transcript', script: 'latin', prompt: `prompt ${i}` });
    const row = { id, A: [], B: [], excluded: [], onlyA: [], onlyB: [] };
    if (i < gains) { row.onlyB.push(1000 + i); label(id, 1000 + i, ['relevant', 'relevant']); }
    if (i < noisy) { row.onlyB.push(2000 + i); label(id, 2000 + i, ['irrelevant', 'irrelevant']); }
    if (i >= real - losses) { row.onlyA.push(3000 + i); label(id, 3000 + i, ['relevant', 'relevant']); }
    if (i < disagree) { row.onlyB.push(4000 + i); label(id, 4000 + i, ['relevant', 'irrelevant']); }
    if (i < unjudged) { row.onlyB.push(5000 + i); label(id, 5000 + i, ['relevant']); }
    replay.push(row);
  }
  cases.push({ id: 's-01', origin: 'synthetic', script: 'cjk', prompt: '天气' });
  replay.push({ id: 's-01', A: [], B: [], excluded: [], onlyA: [], onlyB: [] });
  return { cases, replay, labelRows, seeds: SEEDS, rubricSha256: RUBRIC };
}

test('a clear, low-noise gain with no losses recommends the flip and lists the rows for the owner', () => {
  const report = decide(scenario({ gains: 20 }));
  assert.equal(report.verdict, 'flip-recommended', report.reasons.join('; '));
  assert.equal(report.numbers.meanGainReal, 0.25);
  assert.ok(report.numbers.gainCi95Real[0] > 0);
  assert.equal(report.flipRows.length, 20, 'every differing row judged relevant is shown to the owner');
  assert.ok(report.flipRows.every((row) => row.side === 'B-only' && row.prompt));
});

test('the same gain with too much added noise keeps "and"', () => {
  const report = decide(scenario({ gains: 20, noisy: 40 }));
  assert.equal(report.numbers.meanNoiseAll, 0.4938, '40 extra irrelevant rows over 81 cases');
  assert.equal(report.verdict, 'keep');
  assert.deepEqual(report.reasons, ['noise fails']);
  assert.deepEqual(report.flipRows, [], 'a keep asks the owner to read nothing');
});

test('losing relevant rows in more than 5% of cases vetoes the flip', () => {
  const report = decide(scenario({ gains: 20, losses: 5 }));
  assert.equal(report.verdict, 'keep');
  assert.deepEqual(report.reasons, ['lossVeto fails']);
});

test('too few real cases, or any unjudged differing row, is insufficient', () => {
  assert.equal(decide(scenario({ real: 79, gains: 20 })).verdict, 'insufficient');
  const unjudged = decide(scenario({ gains: 20, unjudged: 1 }));
  assert.equal(unjudged.verdict, 'insufficient');
  assert.equal(unjudged.unjudged.length, 1, 'an unjudged row is listed, never treated as irrelevant');
});

test('identical top-6 everywhere keeps "and" with no judge needed', () => {
  assert.equal(decide(scenario({})).verdict, 'keep (no difference)');
});

test('labels the two seeds disagree on count as neither, and self-agreement is reported', () => {
  const report = decide(scenario({ gains: 20, disagree: 10 }));
  assert.deepEqual(report.selfAgreement, { agree: 20, n: 30, rate: 0.6667 });
  assert.equal(report.numbers.meanGainReal, 0.25, 'a disagreeing row neither gains nor costs');
  assert.equal(report.verdict, 'insufficient', 'self-agreement below 0.70 means the judge is unstable');
});

test('a label naming a case the bundle does not hold is a named failure', () => {
  const input = scenario({ gains: 1 });
  input.labelRows.push({ caseId: 'nope', memoryId: 1, seed: 1, rubricSha256: RUBRIC, label: 'relevant' });
  assert.throws(() => decide(input), /E_EVAL_BUNDLE: a label names case nope/);
});

test('the same inputs give a byte-identical report', async () => {
  const first = JSON.stringify(decide(scenario({ gains: 20, noisy: 3 })));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(JSON.stringify(decide(scenario({ gains: 20, noisy: 3 }))), first);
});
