import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const { results } = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const get = db.prepare('SELECT session_id, created_at FROM memories WHERE id = ?');
const injected = db.prepare('SELECT mem_ids FROM recent_injections WHERE session_id = ?');
for (const floor of [0.75, 0.8]) {
  let n = 0, same = 0, either = 0, ageH = [];
  for (const r of results) {
    if (r.maxCosInjectable < floor) continue;
    n += 1;
    const a = get.get(r.id), b = get.get(r.nnInj);
    const ids = new Set(); for (const row of injected.all(a.session_id)) { try { JSON.parse(row.mem_ids).forEach((x) => ids.add(Number(x))); } catch {} }
    const isSame = a.session_id && a.session_id === b.session_id;
    if (isSame) same += 1;
    if (isSame || ids.has(Number(r.nnInj))) either += 1;
    ageH.push((a.created_at - b.created_at) / 3.6e6);
  }
  ageH.sort((x, y) => x - y);
  console.log(JSON.stringify({ floor, rows: n, nnSameSession: same, nnSameSessionOrInjected: either, nnAgeHoursP50: +ageH[Math.floor(ageH.length / 2)].toFixed(1), nnAgeHoursP90: +ageH[Math.floor(ageH.length * 0.9)].toFixed(1) }));
}
