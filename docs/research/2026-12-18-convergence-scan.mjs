// Time today's dedup cosine lane shape (SQL iterate + blob->Float32Array + cosine) over the largest scopes.
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const scopes = db.prepare(`SELECT scope, project_key, count(*) n FROM memories WHERE status='active' AND decay_status IN ('active','probation') AND embedding IS NOT NULL GROUP BY 1,2 ORDER BY n DESC LIMIT 2`).all();
const q = { v: null };
for (const s of scopes) {
  const where = s.scope === 'global' ? "scope='global'" : 'scope=\'project\' AND project_key = ?';
  const params = s.scope === 'global' ? [] : [s.project_key];
  const stmt = db.prepare(`SELECT id, embedding FROM memories WHERE ${where} AND status='active' AND decay_status IN ('active','probation') AND embedding IS NOT NULL AND embedding_sig = 'ollama:bge-m3:1024'`);
  const times = [];
  for (let rep = 0; rep < 5; rep += 1) {
    const t0 = performance.now(); let best = -1; let n = 0;
    for (const row of stmt.iterate(...params)) {
      const b = row.embedding; const v = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
      if (!q.v) q.v = Float32Array.from(v);
      let d = 0, na = 0, nb = 0; for (let i = 0; i < v.length; i += 1) { d += q.v[i] * v[i]; na += q.v[i] * q.v[i]; nb += v[i] * v[i]; }
      const c = d / Math.sqrt(na * nb); if (c > best) best = c; n += 1;
    }
    times.push(performance.now() - t0);
  }
  console.log(s.scope, 'rows', s.n, 'ms runs', times.map((t) => t.toFixed(1)).join(','));
}
