// Spec 2026-12-09-hook-service-concurrency-design.md §1.2 / §5.1 trigger. Read-only over COPIES of metrics.jsonl(.1).
// Usage: node docs/research/2026-12-09-hook-concurrency-readout.mjs <metrics.jsonl.1> <metrics.jsonl> <days>
// Read-only: how often does a hook start while another hook (any path) is still running? Intervals [ts - ms_total, ts].
import { readFileSync } from 'node:fs';
const files = process.argv.slice(2, -1); const days = Number(process.argv.at(-1));
const rows = files.flatMap((f) => readFileSync(f, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }))
  .filter((r) => r && ['prompt_submit', 'stop', 'session_start'].includes(r.hook) && typeof r.ms_total === 'number');
const last = Math.max(...rows.map((r) => r.ts)); const since = last - days * 86400e3;
const xs = rows.filter((r) => r.ts >= since).map((r) => ({ a: r.ts - r.ms_total, b: r.ts, h: r.hook, sid: r.session_id })).sort((p, q) => p.a - q.a);
const hist = {}; let overlapped = 0; let sameSession = 0;
for (let i = 0; i < xs.length; i++) {
  let k = 0; let ss = false;
  for (let j = i - 1; j >= 0 && j >= i - 200; j--) if (xs[j].b > xs[i].a) { k++; if (xs[j].sid === xs[i].sid) ss = true; }
  hist[k] = (hist[k] ?? 0) + 1; if (k) overlapped++; if (ss) sameSession++;
}
// peak concurrency
const ev = xs.flatMap((x) => [[x.a, 1], [x.b, -1]]).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
let cur = 0, peak = 0; for (const [, d] of ev) { cur += d; peak = Math.max(peak, cur); }
// busy fraction (union of intervals) and sum
let busy = 0, end = -Infinity, start = 0; for (const x of xs) { if (x.a > end) { if (end > -Infinity) busy += end - start; start = x.a; end = x.b; } else end = Math.max(end, x.b); } busy += end - start;
const sum = xs.reduce((s, x) => s + (x.b - x.a), 0);
const span = xs.at(-1).b - xs[0].a;
const sessions = new Set(xs.map((x) => x.sid)).size;
console.log(JSON.stringify({ from: new Date(xs[0].a).toISOString(), to: new Date(last).toISOString(), hooks: xs.length, sessions, startedWhileOthersInFlight: overlapped, share: +(overlapped / xs.length).toFixed(4), ofWhichSameSession: sameSession, inFlightAtStartHistogram: hist, peakConcurrency: peak, offeredLoadErlang: +(sum / span).toFixed(4), busyFraction: +(busy / span).toFixed(4) }));
