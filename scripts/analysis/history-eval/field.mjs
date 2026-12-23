/**
 * What the frozen deployment itself recorded: store flow, how often delivered memories were judged used, maintenance
 * cost and hook latency. Aggregates only. Observational: nothing here is a comparison of arms.
 */
import { clusterBootstrap } from './score.mjs';

const DAY = 86_400_000;
const AGE_BANDS = [[0, 1], [1, 7], [7, 30], [30, Infinity]];
const round = (value, digits = 4) => Number(value.toFixed(digits));

/**
 * `judgments`: { session, ts, judged: ids, used: ids }, the extraction model's own reading of the transcript. A memory
 * extracted from the session it is judged in is left out: the transcript that produced it trivially "uses" it.
 */
export function useByAge(judgments, memories) {
  const sessions = new Map();
  for (const row of judgments) {
    const entry = sessions.get(row.session) ?? { ts: row.ts, judged: new Set(), used: new Set() };
    for (const id of row.judged) entry.judged.add(id);
    for (const id of row.used) entry.used.add(id);
    sessions.set(row.session, entry);
  }
  const pairs = [];
  for (const [session, { ts, judged, used }] of sessions) {
    for (const id of judged) {
      const memory = memories.get(id);
      if (memory && memory.session_id !== session) pairs.push({ cluster: session, id, value: used.has(id) ? 1 : 0, age: (ts - memory.created_at) / DAY, raw: memory.source === 'auto_inferred' });
    }
  }
  const raw = pairs.filter((pair) => pair.raw);
  const bands = AGE_BANDS.map(([from, to]) => {
    const rows = raw.filter((pair) => pair.age >= from && pair.age < to);
    if (rows.length === 0) return { days: [from, to === Infinity ? null : to], pairs: 0 };
    const { mean, ci95 } = clusterBootstrap(rows, { seed: 20261202, draws: 2000 });
    return { days: [from, to === Infinity ? null : to], pairs: rows.length, usedShare: round(mean), ci95: ci95.map((v) => round(v)) };
  });
  const shown = new Map();
  for (const { id, value } of pairs) { const entry = shown.get(id) ?? { n: 0, used: 0 }; entry.n += 1; entry.used += value; shown.set(id, entry); }
  const often = [...shown.values()].filter((entry) => entry.n >= 5);
  return { sessions: new Set(pairs.map((pair) => pair.cluster)).size, pairs: pairs.length, rawByAge: bands,
    shownInFiveSessions: { memories: often.length, neverUsed: often.filter((entry) => entry.used === 0).length } };
}

const percentile = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]); };
const groupBy = (rows, key) => { const out = new Map(); for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]); return out; };

/** `cost_usd` sums only calls whose tool reported a cost; `unpriced` says how many did not, so the sum is a floor. */
export function costByTask(rows) {
  const grouped = new Map();
  for (const row of rows) { const list = grouped.get(row.task_type) ?? []; list.push(row); grouped.set(row.task_type, list); }
  return Object.fromEntries([...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([task, list]) => [task, {
    calls: list.length, costUsd: round(list.reduce((sum, row) => sum + (row.total_cost_usd ?? 0), 0), 2),
    unpriced: list.filter((row) => row.total_cost_usd == null).length, timedOut: list.filter((row) => row.timed_out).length
  }]));
}

export function fieldReport({ db, facts, frozenAt, costRows, metricRows }) {
  const count = (sql, ...args) => Number(db.prepare(sql).get(...args).n);
  const audited = (action) => count('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?', action);
  const memories = new Map(db.prepare('SELECT id, source, session_id, created_at FROM memories').all().map((row) => [row.id, row]));
  const judgments = db.prepare("SELECT session_id, outcome, injected_ids, recorded_at FROM memory_feedback WHERE outcome IN ('judged_by_extraction', 'used_by_extraction')").all()
    .map((row) => { const ids = JSON.parse(row.injected_ids).map(Number); const used = row.outcome === 'used_by_extraction'; return { session: row.session_id, ts: row.recorded_at, judged: used ? [] : ids, used: used ? ids : [] }; });
  const date = (ts) => new Date(ts).toISOString().slice(0, 10);
  const cost = costByTask(costRows);
  return {
    store: {
      rows: memories.size, firstRow: date(Math.min(...[...memories.values()].map((row) => row.created_at))), frozen: date(frozenAt),
      projects: count("SELECT COUNT(DISTINCT project_key) AS n FROM memories WHERE scope = 'project'"),
      extracted: count("SELECT COUNT(*) AS n FROM memories WHERE source = 'auto_inferred'"), synthesized: count("SELECT COUNT(*) AS n FROM memories WHERE source = 'cron_consolidated'"),
      retrievable: count("SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND decay_status IN ('active', 'probation') AND (expires_at IS NULL OR expires_at > ?)", frozenAt),
      superseded: count("SELECT COUNT(*) AS n FROM memories WHERE status = 'superseded'"),
      createdLast30Days: count('SELECT COUNT(*) AS n FROM memories WHERE created_at > ?', frozenAt - 30 * DAY)
    },
    events: { approximateRows: facts.approximate.size, exitTimeLost: facts.staleBeforeExpiry.size, withHalfLife: count('SELECT COUNT(*) AS n FROM memories WHERE half_life_days IS NOT NULL'), mergesReversible: facts.products.size, mergesTotal: audited('synthesis_dedup_merged'), expired: audited('memory_expired'), quarantined: audited('security_quarantine_in'), duplicatesRefused: audited('summarize_skip_duplicate'), qualityRefused: audited('quality_gate_reject') },
    use: useByAge(judgments, memories),
    cost: { from: date(Math.min(...costRows.map((row) => row.ts))), to: date(Math.max(...costRows.map((row) => row.ts))), byTask: cost, totalUsd: round(Object.values(cost).reduce((sum, row) => sum + row.costUsd, 0), 2) },
    hookMs: Object.fromEntries([...groupBy(metricRows.filter((row) => row.agent === 'claude-code' && Number.isFinite(row.ms_total)), (row) => row.hook)].map(([hook, rows]) => [hook, { n: rows.length, p50: percentile(rows.map((row) => row.ms_total), 0.5), p95: percentile(rows.map((row) => row.ms_total), 0.95) }])),
    hookWindow: [Math.min(...metricRows.map((row) => row.ts)), Math.max(...metricRows.map((row) => row.ts))].map(date)
  };
}
