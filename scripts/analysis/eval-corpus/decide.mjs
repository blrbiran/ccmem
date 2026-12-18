/**
 * Decision rule v2 for AND vs OR (spec 2026-12-02-eval-corpus-pooled-model-labels-design.md, Revision 1, R1.4), fixed
 * before any run. Code decides; the report carries every number the verdict used and nothing time-dependent, so the
 * same bundle, replay and labels give a byte-identical report.
 */
import { mulberry32 } from './cases.mjs';

const RULE = Object.freeze({
  minRealCases: 80,
  minSelfAgreement: 0.7,
  minMeanGain: 0.1,
  maxMeanNoise: 0.3,
  maxLossShare: 0.05,
  resamples: 10000,
  bootstrapSeed: 20261202
});

const round = (value) => (value === null || value === undefined ? null : Math.round(value * 10000) / 10000);
const mean = (values) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);

/**
 * One resolved label per (case, memory): the label when every seed judged it and all agree, `disagree` when they
 * differ, `unjudged` when a seed is missing. Self-agreement is over the rows every seed judged.
 */
function resolveLabels(labelRows, seeds, rubricSha256) {
  const bySeed = new Map();
  for (const row of labelRows) {
    if (row.rubricSha256 !== rubricSha256) continue;
    const key = `${row.caseId}|${row.memoryId}`;
    if (!bySeed.has(key)) bySeed.set(key, new Map());
    bySeed.get(key).set(row.seed, row);
  }
  let both = 0;
  let agree = 0;
  const resolved = (caseId, memoryId) => {
    const seen = bySeed.get(`${caseId}|${memoryId}`);
    const labels = seeds.map((seed) => seen?.get(seed)?.label);
    if (labels.some((label) => label === undefined)) return { label: 'unjudged' };
    if (labels.every((label) => label === labels[0])) return { label: labels[0], relation: seen.get(seeds[0]).relation ?? null, reason: seen.get(seeds[0]).reason ?? '' };
    return { label: 'disagree', labels };
  };
  for (const seen of bySeed.values()) {
    const labels = seeds.map((seed) => seen.get(seed)?.label);
    if (labels.some((label) => label === undefined)) continue;
    both += 1;
    if (labels.every((label) => label === labels[0])) agree += 1;
  }
  return { resolved, selfAgreement: { agree, n: both, rate: both === 0 ? null : agree / both } };
}

/** 95% percentile bootstrap CI of the mean, resampling cases with a fixed seed. */
function bootstrapCi(values, { resamples, seed }) {
  if (values.length === 0) return null;
  const random = mulberry32(seed);
  const means = [];
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) sum += values[Math.floor(random() * values.length)];
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(0.025 * (resamples - 1))], means[Math.ceil(0.975 * (resamples - 1))]];
}

/**
 * The verdict and its evidence. `replay`: replayBundle rows; `cases`: the bundle's cases (origin, script, prompt);
 * `memories`: Map id -> { content } for the flip rows; `labelRows`: labels.jsonl.
 */
export function decide({ replay, cases, labelRows, seeds, rubricSha256, memories = new Map(), rule = RULE }) {
  const caseById = new Map(cases.map((testCase) => [testCase.id, testCase]));
  const { resolved, selfAgreement } = resolveLabels(labelRows, seeds, rubricSha256);
  const knownCases = new Set(caseById.keys());
  const strayLabel = labelRows.find((row) => !knownCases.has(row.caseId));
  if (strayLabel) throw new Error(`E_EVAL_BUNDLE: a label names case ${strayLabel.caseId}, which the bundle does not hold`);

  const perCase = [];
  const unjudged = [];
  const flipRows = [];
  let excludedRows = 0;
  for (const row of replay) {
    const testCase = caseById.get(row.id);
    if (!testCase) throw new Error(`E_EVAL_BUNDLE: replay names case ${row.id}, which the bundle does not hold`);
    const count = { relB: 0, irrB: 0, relA: 0, irrA: 0, disagree: 0, uncertain: 0 };
    for (const [side, ids] of [['B', row.onlyB], ['A', row.onlyA]]) {
      for (const memoryId of ids) {
        const label = resolved(row.id, memoryId);
        if (label.label === 'unjudged') unjudged.push({ caseId: row.id, memoryId });
        else if (label.label === 'disagree') count.disagree += 1;
        else if (label.label === 'uncertain') count.uncertain += 1;
        else count[`${label.label === 'relevant' ? 'rel' : 'irr'}${side}`] += 1;
        if (label.label === 'relevant') {
          flipRows.push({ caseId: row.id, side: `${side}-only`, memoryId, prompt: testCase.prompt, memory: memories.get(memoryId)?.content ?? null, reason: label.reason });
        }
      }
    }
    excludedRows += row.excluded.length;
    perCase.push({
      id: row.id, origin: testCase.origin, script: testCase.script,
      onlyA: row.onlyA.length, onlyB: row.onlyB.length, excluded: row.excluded.length, sizeA: row.A?.length ?? null, sizeB: row.B?.length ?? null,
      gain: count.relB - count.relA, noise: count.irrB - count.irrA, lost: count.relA > 0 ? 1 : 0,
      disagree: count.disagree, uncertain: count.uncertain
    });
  }

  // Real = every case drawn from the owner's own use (transcript prompts, confirmed Orca goals); synthetic = negatives.
  const real = perCase.filter((c) => c.origin !== 'synthetic');
  const synthetic = perCase.filter((c) => c.origin === 'synthetic');
  const differing = perCase.filter((c) => c.onlyA + c.onlyB > 0);
  const summary = (rows) => ({
    cases: rows.length,
    differing: rows.filter((c) => c.onlyA + c.onlyB > 0).length,
    meanGain: round(mean(rows.map((c) => c.gain))),
    meanNoise: round(mean(rows.map((c) => c.noise))),
    lossShare: round(mean(rows.map((c) => c.lost))),
    meanSizeA: round(mean(rows.map((c) => c.sizeA).filter((v) => v !== null))),
    meanSizeB: round(mean(rows.map((c) => c.sizeB).filter((v) => v !== null)))
  });
  const ci = bootstrapCi(real.map((c) => c.gain), { resamples: rule.resamples, seed: rule.bootstrapSeed });
  const noiseCi = bootstrapCi(real.map((c) => c.noise), { resamples: rule.resamples, seed: rule.bootstrapSeed });
  const gain = mean(real.map((c) => c.gain));
  const noise = mean(perCase.map((c) => c.noise));
  const lossShare = mean(real.map((c) => c.lost));

  const reasons = [];
  let verdict;
  if (real.length < rule.minRealCases) reasons.push(`${real.length} real cases < ${rule.minRealCases}`);
  if (unjudged.length > 0) reasons.push(`${unjudged.length} differing rows unjudged`);
  if (differing.length > 0 && (selfAgreement.rate === null || selfAgreement.rate < rule.minSelfAgreement)) {
    reasons.push(`self-agreement ${round(selfAgreement.rate)} < ${rule.minSelfAgreement}`);
  }
  if (reasons.length > 0) verdict = 'insufficient';
  else if (differing.length === 0) verdict = 'keep (no difference)';
  else {
    const clauses = {
      gain: gain >= rule.minMeanGain,
      ciAboveZero: ci !== null && ci[0] > 0,
      noise: noise <= rule.maxMeanNoise,
      lossVeto: lossShare <= rule.maxLossShare
    };
    for (const [name, ok] of Object.entries(clauses)) if (!ok) reasons.push(`${name} fails`);
    verdict = reasons.length === 0 ? 'flip-recommended' : 'keep';
  }

  return {
    schema: 'ccmem-eval-corpus-report-v1',
    verdict,
    reasons,
    rule,
    seeds,
    rubricSha256,
    selfAgreement: { ...selfAgreement, rate: round(selfAgreement.rate) },
    numbers: {
      meanGainReal: round(gain), gainCi95Real: ci ? ci.map(round) : null, meanNoiseAll: round(noise), lossShareReal: round(lossShare),
      meanNoiseReal: round(mean(real.map((c) => c.noise))), noiseCi95Real: noiseCi ? noiseCi.map(round) : null
    },
    byClass: {
      real: summary(real), synthetic: summary(synthetic), cjk: summary(perCase.filter((c) => c.script === 'cjk')), latin: summary(perCase.filter((c) => c.script === 'latin')),
      ...Object.fromEntries([...new Set(perCase.map((c) => c.origin))].filter((origin) => origin !== 'transcript' && origin !== 'synthetic').sort()
        .map((origin) => [origin, summary(perCase.filter((c) => c.origin === origin))]))
    },
    excludedRows,
    unjudged,
    // The asymmetric human step: only a flip asks the owner to read anything, and the tool never changes the default.
    flipRows: verdict === 'flip-recommended' ? flipRows : [],
    relevantDifferingRows: flipRows.length,
    cases: perCase
  };
}
