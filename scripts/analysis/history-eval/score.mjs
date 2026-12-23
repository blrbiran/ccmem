/** Scores and verdicts (spec: ccmem_paper 2026-12-23-historical-replay-evaluation-design.md §6.4). Pure. */
import { mulberry32 } from '../eval-corpus/cases.mjs';

export const MARGIN = 0.1;
export const STAGE_ARMS = Object.freeze(['no-merge', 'no-abstract', 'no-aging', 'no-floor', 'no-scope', 'no-trust']);

/** id -> representative of its duplicate group. */
function groupOf(labels) {
  const parent = new Map(Object.keys(labels).map((id) => [Number(id), Number(id)]));
  const root = (id) => { while (parent.get(id) !== id) id = parent.get(id); return id; };
  for (const [id, { duplicateOf }] of Object.entries(labels)) if (duplicateOf != null) parent.set(root(Number(id)), root(duplicateOf));
  return root;
}

/** One arm's delivered list under one seed's labels: duplicates count only against rows this list itself delivers. */
export function scoreList(ids, labels) {
  const root = groupOf(labels);
  const facts = new Set();
  const out = { useful: 0, wasted: 0, uncertain: 0, irrelevant: 0, outdated: 0, duplicate: 0 };
  for (const id of ids) {
    const row = labels[id];
    if (!row) throw new Error('a delivered memory has no label');
    let kind = 'useful';
    if (row.label === 'uncertain') kind = 'uncertain';
    else if (row.label === 'irrelevant') kind = 'irrelevant';
    else if (row.outdated) kind = 'outdated';
    else if (facts.has(root(id))) kind = 'duplicate';
    else facts.add(root(id));
    out[kind] += 1;
    if (['irrelevant', 'outdated', 'duplicate'].includes(kind)) out.wasted += 1;
  }
  return out;
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];

/** Cohen's kappa of two raters over a 2x2 table: table[a][b] counts items rated a by one and b by the other. */
export function kappa([[nn, ny], [yn, yy]]) {
  const n = nn + ny + yn + yy;
  const expected = ((nn + ny) * (nn + yn) + (yn + yy) * (ny + yy)) / (n * n);
  return ((nn + yy) / n - expected) / (1 - expected);
}

/** Every pair of rows both raters called relevant: did each of them say the two state the same fact? */
export function sameFactTable(pairs) {
  const table = [[0, 0], [0, 0]];
  for (const [a, b] of pairs) {
    const [ga, gb] = [groupOf(a), groupOf(b)];
    const ids = Object.keys(a).map(Number).filter((id) => a[id].label === 'relevant' && b[id]?.label === 'relevant');
    ids.forEach((x, i) => ids.slice(i + 1).forEach((y) => { table[Number(ga(x) === ga(y))][Number(gb(x) === gb(y))] += 1; }));
  }
  return table;
}

/** Mean of `values` ({ cluster, value }) with whole clusters resampled: a session's prompts are not independent. */
export function clusterBootstrap(values, { seed, draws = 10_000 } = {}) {
  const clusters = new Map();
  for (const { cluster, value } of values) {
    const entry = clusters.get(cluster) ?? { sum: 0, n: 0 };
    entry.sum += value; entry.n += 1;
    clusters.set(cluster, entry);
  }
  const groups = [...clusters.values()];
  const mean = values.reduce((sum, row) => sum + row.value, 0) / values.length;
  const random = mulberry32(seed);
  const means = [];
  let low = 0;
  let high = 0;
  for (let draw = 0; draw < draws; draw += 1) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[Math.floor(random() * groups.length)];
      sum += group.sum; n += group.n;
    }
    means.push(sum / n);
    if (sum <= 0) low += 1;
    if (sum >= 0) high += 1;
  }
  means.sort((a, b) => a - b);
  return {
    mean, ci95: [quantile(means, 0.025), quantile(means, 0.975)], ci90: [quantile(means, 0.05), quantile(means, 0.95)],
    p: Math.min(1, (2 * (Math.min(low, high) + 1)) / (draws + 1)), clusters: groups.length
  };
}

export function holm(tests) {
  const order = [...tests].sort((a, b) => a.p - b.p);
  let floor = 0;
  return new Map(order.map((entry, index) => {
    floor = Math.max(floor, Math.min(1, entry.p * (order.length - index)));
    return [entry.key, floor];
  }));
}

/** What switching the stage OFF did, read as a statement about the stage. `useful`/`wasted` are arm minus full. */
export function verdict({ useful, wasted }) {
  const moved = (metric, sign) => metric.pHolm < 0.05 && metric.mean * sign >= MARGIN;
  const helps = moved(useful, -1) || moved(wasted, 1);
  const harms = moved(useful, 1) || moved(wasted, -1);
  if (helps && harms) return 'trade-off';
  if (helps) return 'beneficial';
  if (harms) return 'harmful';
  const flat = (metric) => metric.ci90[0] > -MARGIN && metric.ci90[1] < MARGIN;
  return flat(useful) && flat(wasted) ? 'no measurable difference' : 'insufficient evidence';
}
