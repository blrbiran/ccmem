import { loadConfig } from '../config.mjs';
import { readMetrics } from '../metrics.mjs';
import { TASK_FAILURE_SQL, TASK_OUTCOME } from '../task-outcome.mjs';

// `diagnose --metrics`, computed from the raw records when it is asked for (spec 2026-12-26-stats-on-read).
const MAX_DAYS = 90;

// A settled generative task row stands for a call. Embedding, probes, and heuristic maintenance have their own metrics and
// audit actions. Skips and deferred work are not calls; reclaimed rows and backend retries remain attempts, and chunk
// retries/gaps are failed attempts. A row that is not settled has no outcome, so it is not a call.
const LLM_CALL_TASK_SQL = `type IN ('summarize_pending', 'weekly_synthesis', 'monthly_meta_synthesis',
    'security_audit', 'contradiction_audit')
    AND outcome NOT IN ('${TASK_OUTCOME.SKIP}', '${TASK_OUTCOME.DEFERRED}')`;

/** Local midnight `offset` calendar days from `now`: a day is not always 24 hours long. */
function localMidnight(now, offset) {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset).getTime();
}

/** The local calendar days from `since` to `now`, both counted. */
function calendarDays(since, now) {
  const utcDay = (ms) => {
    const day = new Date(ms);
    return Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
  };
  return Math.round((utcDay(now) - utcDay(since)) / 86_400_000) + 1;
}

function requestedDays(days) {
  const n = Math.trunc(Number(days ?? 14));
  return Number.isFinite(n) ? Math.max(1, Math.min(MAX_DAYS, n)) : 14;
}

function percentile(sorted, ratio) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] : null;
}

const round1 = (value) => Math.round(value * 10) / 10;

function latency(rows, hook) {
  const ms = rows.filter((row) => row.hook === hook && typeof row.ms_total === 'number').map((row) => row.ms_total).sort((a, b) => a - b);
  return { p50: percentile(ms, 0.5), p95: percentile(ms, 0.95) };
}

/** p50 first, then p95: the change against the window before this one, when it is large enough to name. */
function trendOf(current, prior, compareDays) {
  for (const [metric, least] of [['p50', 0.15], ['p95', 0.2]]) {
    if (current[metric] === null || !(prior[metric] > 0)) continue;
    const delta = current[metric] - prior[metric];
    if (Math.abs(delta / prior[metric]) >= least) {
      return { metric, arrow: delta >= 0 ? '↑' : '↓', delta_ms: Math.round(delta), compare_days: compareDays };
    }
  }
  return null;
}

function hookMetric(current, prior, budget, compareDays) {
  const over = (metric) => current[metric] !== null && current[metric] > Number(budget?.[metric] ?? Infinity);
  return {
    p50: current.p50 === null ? null : Math.round(current.p50),
    p95: current.p95 === null ? null : Math.round(current.p95),
    budget,
    status: over('p50') ? 'WARN p50' : over('p95') ? 'WARN p95' : 'OK',
    trend: prior === null ? null : trendOf(current, prior, compareDays)
  };
}

function hooksPart({ days, start, now, cfg }) {
  const rows = readMetrics();
  const oldest = rows.reduce((min, row) => Math.min(min, row.ts), Infinity);
  const priorStart = localMidnight(now, 1 - 2 * days);
  const current = rows.filter((row) => row.ts >= start && row.ts <= now);
  const prior = oldest <= priorStart ? rows.filter((row) => row.ts >= priorStart && row.ts < start) : null;
  const metric = (hook) => hookMetric(latency(current, hook), prior && latency(prior, hook), cfg.hook_budget_ms?.[hook], days);
  return {
    calls: current.length,
    days: oldest <= now ? calendarDays(Math.max(start, oldest), now) : 0,
    session_start: metric('session_start'),
    prompt_submit: metric('prompt_submit'),
    stop: metric('stop')
  };
}

function llmPart(db, { start, now, days }) {
  const row = db.prepare(
    `SELECT COUNT(*) AS calls,
            COUNT(*) FILTER (WHERE ${TASK_FAILURE_SQL}) AS failures,
            COUNT(*) FILTER (WHERE ${TASK_FAILURE_SQL} AND attempts >= 3) AS dead_letters,
            COALESCE(SUM(CASE WHEN outcome <> '${TASK_OUTCOME.RECLAIMED}' THEN finished_at - started_at END), 0) AS duration
     FROM tasks
     WHERE ${LLM_CALL_TASK_SQL} AND finished_at >= ? AND finished_at <= ?`
  ).get(start, now);
  const total = Number(row.calls);
  const duration = Number(row.duration);
  return {
    days,
    total,
    duration_ms: duration,
    failures: Number(row.failures),
    dead_letters: Number(row.dead_letters),
    avg_per_day: round1(total / days),
    avg_duration_s: round1(duration / Math.max(1, total) / 1000)
  };
}

/** The window's audit rows, summed in one pass: `flow` and the vectors `vec_backfill` embedded. */
function auditSums(db, { start, now }) {
  const sum = (action, field) =>
    `COALESCE(SUM(CASE WHEN action = '${action}' THEN CAST(json_extract(details, '$.${field}') AS INTEGER) END), 0)`;
  const count = (condition) => `COUNT(*) FILTER (WHERE ${condition})`;
  const row = db.prepare(
    `SELECT COUNT(*) AS audit_rows,
            ${count("action = 'security_quarantine_in' AND json_extract(details, '$.reason') = 'tier1_5_heuristic_cluster'")} AS tier15_clusters,
            ${sum('security_audit_run', 'quarantined')} AS security_quarantined,
            ${sum('revalidation_audit_run', 'quarantined')} AS revalidation_quarantined,
            ${sum('revalidation_audit_run', 'flagged')} AS revalidation_flagged,
            ${sum('security_audit_run', 'alerts_emitted')} AS cross_scope_alerts_emitted,
            ${count("action = 'security_alert_acknowledged'")} AS cross_scope_alerts_acknowledged,
            ${count("action = 'contradiction_detected'")} AS contradictions_detected,
            ${sum('vec_backfill_run', 'embedded')} AS embedded
     FROM audit_log
     WHERE ts >= ? AND ts <= ?`
  ).get(start, now);
  const { audit_rows: auditRows, embedded, ...flow } = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
  return { auditRows, embedded, flow };
}

export function getMetricsDiagnostics(db, { days, cfg = loadConfig(), now = Date.now() } = {}) {
  const asked = requestedDays(days);
  const start = localMidnight(now, 1 - asked);
  const born = Number(db.prepare('SELECT MIN(ts) AS ts FROM audit_log').get()?.ts ?? now);
  // The days a part covers: from the latest of the window's start, the store's first record and what retention keeps.
  const covers = (retention, ...ages) => calendarDays(
    Math.max(start, born, ...(retention?.enabled === false ? [] : ages.map((age) => now - Number(age) * 86_400_000))), now);
  const kept = cfg.retention ?? {};

  const hooks = hooksPart({ days: asked, start, now, cfg });
  const llm = llmPart(db, { start, now, days: covers(kept.tasks, kept.tasks?.failed_days ?? 30, kept.tasks?.success_days ?? 90) });
  const { auditRows, embedded, flow } = auditSums(db, { start, now });
  if (hooks.calls === 0 && llm.total === 0 && auditRows === 0) {
    return { no_data: true, days: asked, hooks: null, llm: null, flow: null, embedding: null, memory_pool: null };
  }

  const embeddingDays = covers(kept.audit, kept.audit?.days ?? 30);
  const pool = db.prepare(
    `SELECT COUNT(*) FILTER (WHERE decay_status = 'active' AND status = 'active') AS active,
            COUNT(*) FILTER (WHERE decay_status = 'active' AND status = 'probation') AS probation,
            COUNT(*) FILTER (WHERE decay_status = 'quarantine') AS quarantine,
            COUNT(*) FILTER (WHERE decay_status = 'archived') AS archived,
            COUNT(*) FILTER (WHERE status = 'active' AND decay_status IN ('active', 'probation') AND embedding IS NOT NULL) AS embedded,
            COUNT(*) FILTER (WHERE status = 'active' AND decay_status IN ('active', 'probation') AND embedding IS NULL) AS pending
     FROM memories`
  ).get();
  return {
    no_data: false,
    days: asked,
    hooks,
    llm,
    flow: { days: covers(), ...flow },
    embedding: {
      days: embeddingDays,
      embedded: Number(pool.embedded),
      pending: Number(pool.pending),
      avg_rate_per_day: round1(embedded / embeddingDays)
    },
    memory_pool: {
      active: Number(pool.active),
      probation: Number(pool.probation),
      quarantine: Number(pool.quarantine),
      archived: Number(pool.archived)
    }
  };
}
