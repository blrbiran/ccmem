// Read-only convergence measurements over a scratch snapshot of ccmem's global.db.
// Usage: node measure.mjs <snap.db> <outdir>
// Writes: <outdir>/sample.json (per-sample nearest-neighbour stats), <outdir>/pairs-band.jsonl (pairs for manual labels),
// <outdir>/store.json (all-pairs within-scope clustering at several thresholds), and prints a summary.
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const [dbPath, outDir] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { readOnly: true });
const INJECTABLE = "status = 'active' AND decay_status IN ('active','probation')";
const SAMPLE = 200;

function vec(blob) {
  const v = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
  let n = 0;
  for (let i = 0; i < v.length; i += 1) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = v[i] / n;
  return out;
}
function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}
function tri(text) {
  const t = String(text ?? '').toLowerCase().trim();
  const s = new Set();
  for (let i = 0; i + 3 <= t.length; i += 1) s.add(t.slice(i, i + 3));
  return s;
}
function jac(a, b) {
  if (!a.size && !b.size) return 0;
  let x = 0;
  for (const k of a) if (b.has(k)) x += 1;
  return x / (a.size + b.size - x);
}
const scopeKey = (r) => (r.scope === 'global' ? 'global' : `p:${r.project_key}`);

// Every row with a vector (any status), so "existed before" can include rows later superseded/archived.
const rows = db.prepare(
  `SELECT id, scope, project_key, type, status, decay_status, content, embedding, created_at,
          (${INJECTABLE}) AS injectable
   FROM memories WHERE embedding IS NOT NULL AND embedding_sig = 'ollama:bge-m3:1024' ORDER BY id`
).all();
for (const r of rows) { r.v = vec(r.embedding); delete r.embedding; }
const byScope = new Map();
for (const r of rows) {
  const k = scopeKey(r);
  if (!byScope.has(k)) byScope.set(k, []);
  byScope.get(k).push(r);
}

// --- 1. Sample: the SAMPLE most recent injectable auto_inferred rows; nearest earlier row of the same scope. ---
const sample = db.prepare(
  `SELECT id FROM memories WHERE ${INJECTABLE} AND source = 'auto_inferred' AND embedding IS NOT NULL
   ORDER BY id DESC LIMIT ?`
).all(SAMPLE).map((r) => Number(r.id));
const byId = new Map(rows.map((r) => [Number(r.id), r]));
const thresholds = [0.97, 0.95, 0.92, 0.9, 0.85, 0.8, 0.75, 0.7];
const results = [];
const bandPairs = [];
let scanMs = 0;
for (const id of sample) {
  const s = byId.get(id);
  const pool = byScope.get(scopeKey(s));
  const t0 = performance.now();
  let best = null; let bestCos = -1; let bestInj = null; let bestInjCos = -1;
  let poolSize = 0;
  for (const c of pool) {
    if (c.id >= s.id) continue;
    poolSize += 1;
    const cos = dot(s.v, c.v);
    if (cos > bestCos) { bestCos = cos; best = c; }
    if (c.injectable && cos > bestInjCos) { bestInjCos = cos; bestInj = c; }
  }
  scanMs += performance.now() - t0;
  const st = tri(s.content);
  const r = {
    id, scope: scopeKey(s), type: s.type, poolSize,
    maxCosAny: bestCos, nnAny: best?.id ?? null, nnAnyStatus: best ? `${best.status}/${best.decay_status}` : null,
    maxCosInjectable: bestInjCos, nnInj: bestInj?.id ?? null,
    jacNnInj: bestInj ? jac(st, tri(bestInj.content)) : 0,
    sameTypeNnInj: bestInj ? bestInj.type === s.type : null
  };
  results.push(r);
  if (bestInj && bestInjCos >= 0.7) bandPairs.push({ id, nn: bestInj.id, cos: +bestInjCos.toFixed(4), jac: +r.jacNnInj.toFixed(3), a: s.content, b: bestInj.content, ta: s.type, tb: bestInj.type });
}
const count = (f) => results.filter(f).length;
const summary = {
  sample: results.length,
  sampleIdRange: [Math.min(...sample), Math.max(...sample)],
  sampleCreatedRange: db.prepare(`SELECT datetime(min(created_at)/1000,'unixepoch','localtime') a, datetime(max(created_at)/1000,'unixepoch','localtime') b FROM memories WHERE id IN (${sample.join(',')})`).get(),
  meanPool: results.reduce((a, r) => a + r.poolSize, 0) / results.length,
  meanScanMsPerSample: scanMs / results.length,
  nnInjectable: Object.fromEntries(thresholds.map((t) => [t, count((r) => r.maxCosInjectable >= t)])),
  nnAnyStatus: Object.fromEntries(thresholds.map((t) => [t, count((r) => r.maxCosAny >= t)])),
  jaccardGe03: count((r) => r.jacNnInj >= 0.3),
  sameTypeAmongCos085: count((r) => r.maxCosInjectable >= 0.85 && r.sameTypeNnInj)
};
writeFileSync(`${outDir}/sample.json`, JSON.stringify({ summary, results }, null, 1));
writeFileSync(`${outDir}/pairs-band.jsonl`, bandPairs.sort((a, b) => b.cos - a.cos).map((p) => JSON.stringify(p)).join('\n') + '\n');
console.log('SAMPLE', JSON.stringify(summary, null, 1));

// --- 2. Store: within-scope all-pairs over injectable rows; union-find clusters per threshold. ---
const inj = rows.filter((r) => r.injectable);
const injByScope = new Map();
for (const r of inj) {
  const k = scopeKey(r);
  if (!injByScope.has(k)) injByScope.set(k, []);
  injByScope.get(k).push(r);
}
const storeT = [0.97, 0.95, 0.92, 0.9];
const parent = Object.fromEntries(storeT.map((t) => [t, new Map()]));
const find = (m, x) => { while (m.has(x) && m.get(x) !== x) { const p = m.get(x); m.set(x, m.get(p) ?? p); x = p; } return x; };
const union = (m, a, b) => { if (!m.has(a)) m.set(a, a); if (!m.has(b)) m.set(b, b); const ra = find(m, a); const rb = find(m, b); if (ra !== rb) m.set(ra, rb); };
let pairs = 0; const t1 = performance.now();
const scopeSizes = [];
for (const [k, list] of injByScope) {
  scopeSizes.push([k.startsWith('p:') ? 'project' : 'global', list.length]);
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      pairs += 1;
      const c = dot(list[i].v, list[j].v);
      if (c < 0.9) continue;
      for (const t of storeT) if (c >= t) union(parent[t], list[i].id, list[j].id);
    }
  }
}
const allPairsMs = performance.now() - t1;
const store = { injectableWithVector: inj.length, scopes: injByScope.size, largestScopes: scopeSizes.sort((a, b) => b[1] - a[1]).slice(0, 5), withinScopePairs: pairs, allPairsMs };
for (const t of storeT) {
  const m = parent[t];
  const roots = new Map();
  for (const x of m.keys()) { const r = find(m, x); roots.set(r, (roots.get(r) ?? 0) + 1); }
  const inClusters = [...roots.values()].reduce((a, b) => a + b, 0);
  store[t] = { rowsInClusters: inClusters, clusters: roots.size, removableIfOnePerCluster: inClusters - roots.size, largestCluster: Math.max(0, ...roots.values()) };
}
writeFileSync(`${outDir}/store.json`, JSON.stringify(store, null, 1));
console.log('STORE', JSON.stringify(store, null, 1));
