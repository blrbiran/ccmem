// Spec 2026-12-09-hook-service-concurrency-design.md §1.1 / §11 readout. Read-only over a COPY of ~/.claude/ccmem/metrics.jsonl.
// Usage: node docs/research/2026-12-09-hook-refusal-readout.mjs <metrics copy> <since epoch ms>
// Read-only analysis of a copy of ~/.claude/ccmem/metrics.jsonl: are window refusals explained by a served request
// occupying the (serial) worker at the moment the refused client asked?
import { readFileSync } from 'node:fs';
const [file, sinceArg] = process.argv.slice(2);
const since = Number(sinceArg);
const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.hook_path && r.ts >= since);
const served = rows.filter((r) => r.hook_path === 'service');
const inline = rows.filter((r) => r.hook_path === 'inline');
const reasons = {};
for (const r of inline) reasons[r.service_refused ?? 'none'] = (reasons[r.service_refused ?? 'none'] ?? 0) + 1;
const busy = served.map((r) => ({ a: r.ts - r.service_ms, b: r.ts, r }));
const q = (xs, p) => { const s = [...xs].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const byHook = {};
let overl = 0, notOverl = 0; const gaps = [];
const refused = inline.filter((r) => String(r.service_refused).startsWith('window'));
const detail = [];
for (const r of refused) {
  const wEnd = r.ts - r.ms_business; const wStart = wEnd - 100;
  const hit = busy.filter((x) => x.a < wEnd && x.b > wStart && x.r !== r);
  // also other refused/inline requests in flight at the same moment (concurrency signal, not worker occupancy)
  const others = rows.filter((x) => x !== r && x.ts - x.ms_total < wEnd && x.ts > wStart);
  if (hit.length) overl++; else notOverl++;
  const k = `${r.hook}`; byHook[k] = byHook[k] ?? { overlap: 0, none: 0 }; byHook[k][hit.length ? 'overlap' : 'none']++;
  const nearest = Math.min(...busy.map((x) => (x.b <= wStart ? wStart - x.b : x.a >= wEnd ? x.a - wEnd : 0)));
  gaps.push(nearest);
  detail.push({ ts: new Date(r.ts).toISOString(), hook: r.hook, sid: String(r.session_id).slice(0, 8), ms_total: Math.round(r.ms_total), ms_business: Math.round(r.ms_business), servedOverlapping: hit.length, servedSids: hit.map((x) => String(x.r.session_id).slice(0, 8) + '/' + x.r.hook), anyInFlight: others.length, nearestServedGapMs: Math.round(nearest) });
}
// served requests with another hook in flight (did the service ever serve under concurrency?)
let servedWithOther = 0;
for (const s of served) { const a = s.ts - s.ms_total, b = s.ts; if (rows.some((x) => x !== s && x.ts - x.ms_total < b && x.ts > a)) servedWithOther++; }
const sessions = new Set(rows.map((r) => r.session_id));
const perHookPath = {};
for (const r of rows) { const k = `${r.hook}/${r.hook_path}`; (perHookPath[k] ??= []).push(r.ms_total); }
const table = Object.fromEntries(Object.entries(perHookPath).map(([k, v]) => [k, { n: v.length, p50: Math.round(q(v, 0.5)), p90: Math.round(q(v, 0.9)) }]));
const sm = served.map((r) => r.service_ms);
console.log(JSON.stringify({ since: new Date(since).toISOString(), first: new Date(rows[0]?.ts).toISOString(), last: new Date(rows.at(-1)?.ts).toISOString(), n: rows.length, served: served.length, inline: inline.length, reasons, sessions: sessions.size, windowRefusals: refused.length, refusalsOverlappingAServedRequest: overl, refusalsWithNoServedOverlap: notOverl, byHook, servedWithAnotherHookInFlight: servedWithOther, serviceMs: { p50: Math.round(q(sm, .5)), p90: Math.round(q(sm, .9)), max: Math.round(Math.max(...sm)) }, table }, null, 1));
for (const d of detail) console.log(JSON.stringify(d));
// Optional third argument: a split time (epoch ms); prints window refusals / hook lines before and after it.
const splitAt = Number(process.argv[4]);
if (Number.isFinite(splitAt)) {
  const isWindow = (r) => String(r.service_refused).startsWith('window');
  const before = rows.filter((r) => r.ts < splitAt);
  const after = rows.filter((r) => r.ts >= splitAt);
  console.log(JSON.stringify({ split: new Date(splitAt).toISOString(), before: { hooks: before.length, window: before.filter(isWindow).length }, after: { hooks: after.length, window: after.filter(isWindow).length } }));
}
