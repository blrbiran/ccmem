// Backlog sizing: within-scope injectable rows; rows with any neighbour >= t; greedy leader groups (newest row leads,
// a row joins the first leader it reaches >= t, group capped at CAP) => groups of size >= 2 = LLM merge calls needed.
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const CAP = 8;
const rows = db.prepare(`SELECT id, scope, project_key, embedding FROM memories WHERE status='active' AND decay_status IN ('active','probation') AND embedding IS NOT NULL AND embedding_sig='ollama:bge-m3:1024' ORDER BY id DESC`).all();
const norm = (b) => { const v = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return Float32Array.from(v, (x) => x / n); };
const by = new Map();
for (const r of rows) { const k = r.scope === 'global' ? 'g' : `p:${r.project_key}`; if (!by.has(k)) by.set(k, []); by.get(k).push({ id: r.id, v: norm(r.embedding) }); }
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 1) s += a[i] * b[i]; return s; };
const T = [0.85, 0.8];
const out = {};
for (const t of T) {
  let withNeighbour = 0, groups = 0, grouped = 0;
  for (const list of by.values()) {
    const has = new Uint8Array(list.length);
    const leaders = []; // {i, size}
    for (let i = 0; i < list.length; i += 1) {
      let joined = false;
      for (const L of leaders) {
        const c = dot(list[i].v, list[L.i].v);
        if (c >= t) { has[i] = 1; has[L.i] = 1; if (L.size < CAP) { L.size += 1; joined = true; break; } }
      }
      if (!joined) leaders.push({ i, size: 1 });
    }
    // exact "any neighbour" count needs all pairs; leader-based has[] is a lower bound.
    for (const x of has) withNeighbour += x;
    for (const L of leaders) if (L.size >= 2) { groups += 1; grouped += L.size; }
  }
  out[t] = { rowsWithNeighbourLowerBound: withNeighbour, mergeGroups: groups, rowsInGroups: grouped, rowsRetirableIfOnePerGroup: grouped - groups };
}
console.log(JSON.stringify({ injectable: rows.length, cap: CAP, ...out }, null, 1));
