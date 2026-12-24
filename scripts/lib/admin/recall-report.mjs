import { loadConfig } from '../config.mjs';
import { INJECTABLE_WHERE } from '../injectable.mjs';

// #570: "is .ccmem any use?" had no answer -- nothing joined what was injected with what was referenced. This report is
// that join over the tables that already exist (recent_injections, memory_feedback, orca_run_outcomes). Read-only: only
// SELECT statements, no LLM, no writes (tests/integration/recall-report.test.mjs pins that).

const DAY_MS = 86400000;

// json_each throws on malformed JSON; one bad row must not hide the whole report.
const json = (column) => `CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END`;

const PER_MEMORY_SQL = `
WITH win AS (
  SELECT id, session_id, mem_ids, scores FROM recent_injections WHERE created_at >= :since
),
slots AS (
  SELECT CAST(j.value AS INTEGER) AS mem_id, w.session_id
  FROM win w, json_each(${json('w.mem_ids')}) j
),
fused AS (
  SELECT CAST(json_extract(s.value, '$.id') AS INTEGER) AS mem_id, avg(json_extract(s.value, '$.f')) AS avg_fused
  FROM win w, json_each(${json('w.scores')}) s
  GROUP BY 1
),
referenced AS (
  SELECT CAST(j.value AS INTEGER) AS mem_id, count(*) AS n
  FROM memory_feedback f, json_each(${json('f.injected_ids')}) j
  WHERE f.recorded_at >= :since AND f.outcome LIKE 'helpful%'
  GROUP BY 1
),
judged AS (
  SELECT CAST(j.value AS INTEGER) AS mem_id, count(DISTINCT f.session_id) AS n
  FROM memory_feedback f, json_each(${json('f.injected_ids')}) j
  WHERE f.recorded_at >= :since AND f.injection_source = 'summarize_pending' AND f.outcome = 'judged_by_extraction'
  GROUP BY 1
),
used AS (
  SELECT CAST(j.value AS INTEGER) AS mem_id, count(DISTINCT f.session_id) AS n
  FROM memory_feedback f, json_each(${json('f.injected_ids')}) j
  WHERE f.recorded_at >= :since AND f.injection_source = 'summarize_pending' AND f.outcome = 'used_by_extraction'
  GROUP BY 1
),
runs AS (
  SELECT CAST(j.value AS INTEGER) AS mem_id,
         sum(o.outcome = 'succeeded') AS succeeded,
         sum(o.outcome = 'failed') AS failed
  FROM orca_run_outcomes o, json_each(${json('o.memory_ids')}) j
  WHERE o.recorded_at >= :since
  GROUP BY 1
)
SELECT s.mem_id AS id,
       count(*) AS injected_count,
       count(DISTINCT s.session_id) AS sessions,
       fused.avg_fused AS avg_fused,
       COALESCE(referenced.n, 0) AS referenced_count,
       COALESCE(judged.n, 0) AS judged_count,
       COALESCE(used.n, 0) AS used_count,
       COALESCE(runs.succeeded, 0) AS run_succeeded,
       COALESCE(runs.failed, 0) AS run_failed
FROM slots s
LEFT JOIN fused ON fused.mem_id = s.mem_id
LEFT JOIN referenced ON referenced.mem_id = s.mem_id
LEFT JOIN judged ON judged.mem_id = s.mem_id
LEFT JOIN used ON used.mem_id = s.mem_id
LEFT JOIN runs ON runs.mem_id = s.mem_id
GROUP BY s.mem_id
ORDER BY s.mem_id`;

const round3 = (value) => (value == null ? null : Math.round(Number(value) * 1000) / 1000);

const UNATTRIBUTED = 'unattributed';

// #570 R1.4: the extraction's judgment rows (injection_source 'summarize_pending') are their own bucket; counting them
// as feedback rows would lower the unknown share without any reply having been judged.
const NOT_EXTRACTION = "injection_source <> 'summarize_pending'";

// #570 follow-up: below this much extraction judgment the "never used" headline is noise, and the report says so
// instead of printing a ratio. 30 memories across 5 sessions: enough that one odd session cannot set the number.
export const MIN_JUDGED_MEMORIES = 30;
export const MIN_JUDGED_SESSIONS = 5;

/**
 * #576: the same window split by the agent that received the injection (recent_injections.agent) and by the agent the
 * feedback row was recorded for (memory_feedback.agent). NULL means a row from before attribution: 'unattributed'.
 */
function byAgent(db, since) {
  const rows = new Map();
  const row = (agent) => {
    const key = agent ?? UNATTRIBUTED;
    if (!rows.has(key)) {
      rows.set(key, { agent: key, injection_rows: 0, slots: 0, sessions: 0, distinct_memories: 0, feedback_rows: 0, helpful: 0, unknown: 0, judged: 0, used: 0 });
    }
    return rows.get(key);
  };
  for (const r of db.prepare(
    `SELECT agent, count(*) AS rows_n, count(DISTINCT session_id) AS sessions,
            COALESCE(sum((SELECT count(*) FROM json_each(${json('mem_ids')}))), 0) AS slots
     FROM recent_injections WHERE created_at >= ? GROUP BY agent`
  ).all(since)) {
    Object.assign(row(r.agent), { injection_rows: Number(r.rows_n), sessions: Number(r.sessions), slots: Number(r.slots) });
  }
  for (const r of db.prepare(
    `SELECT w.agent, count(DISTINCT CAST(j.value AS INTEGER)) AS n
     FROM recent_injections w, json_each(${json('w.mem_ids')}) j WHERE w.created_at >= ? GROUP BY w.agent`
  ).all(since)) {
    row(r.agent).distinct_memories = Number(r.n);
  }
  for (const r of db.prepare(
    `SELECT agent, count(*) AS rows_n, COALESCE(sum(outcome LIKE 'helpful%'), 0) AS helpful,
            COALESCE(sum(outcome = 'unknown'), 0) AS unknown
     FROM memory_feedback WHERE recorded_at >= ? AND ${NOT_EXTRACTION} GROUP BY agent`
  ).all(since)) {
    Object.assign(row(r.agent), { feedback_rows: Number(r.rows_n), helpful: Number(r.helpful), unknown: Number(r.unknown) });
  }
  // #576 follow-up: the extraction-judged signal per agent -- distinct memories asked about, and used.
  for (const r of db.prepare(
    `SELECT f.agent, f.outcome, count(DISTINCT CAST(j.value AS INTEGER)) AS n
     FROM memory_feedback f, json_each(${json('f.injected_ids')}) j
     WHERE f.recorded_at >= ? AND f.injection_source = 'summarize_pending'
       AND f.outcome IN ('judged_by_extraction', 'used_by_extraction')
     GROUP BY f.agent, f.outcome`
  ).all(since)) {
    row(r.agent)[r.outcome === 'used_by_extraction' ? 'used' : 'judged'] = Number(r.n);
  }
  return [...rows.values()].sort((a, b) => (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0));
}

export function cmdRecallReport(db, { days, top = 10, byAgent: splitByAgent = false, now = Date.now() } = {}) {
  const retentionDays = Number(loadConfig().recent_injections?.retention_days ?? 14);
  const windowDays = days ?? retentionDays;
  const since = now - windowDays * DAY_MS;

  const totals = db.prepare(
    `SELECT count(*) AS rows_n,
            COALESCE(sum((SELECT count(*) FROM json_each(${json('mem_ids')}))), 0) AS slots,
            min(created_at) AS first_at
     FROM recent_injections WHERE created_at >= ?`
  ).get(since);
  const slots = Number(totals.slots);
  const memories = db.prepare(PER_MEMORY_SQL).all({ since }).map((row) => ({
    id: Number(row.id),
    injected_count: Number(row.injected_count),
    sessions: Number(row.sessions),
    slot_share: slots ? round3(Number(row.injected_count) / slots) : 0,
    avg_fused: round3(row.avg_fused),
    referenced_count: Number(row.referenced_count),
    judged_count: Number(row.judged_count),
    used_count: Number(row.used_count),
    run_succeeded: Number(row.run_succeeded),
    run_failed: Number(row.run_failed)
  }));

  const injected = new Set(memories.map((row) => row.id));
  const injectable = db.prepare(`SELECT id FROM memories WHERE 1 = 1 ${INJECTABLE_WHERE}`).all().map((row) => Number(row.id));
  const feedback = db.prepare(
    `SELECT count(*) AS rows_n,
            COALESCE(sum(outcome = 'unknown'), 0) AS unknown,
            COALESCE(sum(outcome LIKE 'helpful%'), 0) AS helpful,
            COALESCE(sum(outcome LIKE 'unhelpful%'), 0) AS unhelpful
     FROM memory_feedback WHERE recorded_at >= ? AND ${NOT_EXTRACTION}`
  ).get(since);
  const judgedIds = (outcome) => `SELECT count(DISTINCT CAST(j.value AS INTEGER)) AS n
     FROM memory_feedback f, json_each(${json('f.injected_ids')}) j
     WHERE f.recorded_at >= ? AND f.injection_source = 'summarize_pending' AND f.outcome = '${outcome}'`;
  const extraction = {
    judged_sessions: Number(db.prepare(
      `SELECT count(DISTINCT session_id) AS n FROM memory_feedback
       WHERE recorded_at >= ? AND injection_source = 'summarize_pending' AND outcome = 'judged_by_extraction'`
    ).get(since).n),
    judged_memories: Number(db.prepare(judgedIds('judged_by_extraction')).get(since).n),
    used_memories: Number(db.prepare(judgedIds('used_by_extraction')).get(since).n)
  };

  return {
    window: { days: windowDays, since, first_injection_at: totals.first_at ?? null, retention_days: retentionDays },
    injection_rows: Number(totals.rows_n),
    slots,
    distinct_memories: memories.length,
    active_injectable: injectable.length,
    never_injected: injectable.filter((id) => !injected.has(id)).length,
    injected_never_referenced: memories.filter((row) => row.referenced_count === 0).length,
    // #570 follow-up: the headline. Of the injected memories the extraction model was asked about, how many it never
    // judged used; `enough_data` false means too few judgments to read it (the report says so).
    injected_never_used: (() => {
      const judged = memories.filter((row) => row.judged_count > 0);
      return {
        judged: judged.length,
        unused: judged.filter((row) => row.used_count === 0).length,
        enough_data: judged.length >= MIN_JUDGED_MEMORIES && extraction.judged_sessions >= MIN_JUDGED_SESSIONS
      };
    })(),
    feedback: {
      rows: Number(feedback.rows_n),
      unknown: Number(feedback.unknown),
      helpful: Number(feedback.helpful),
      unhelpful: Number(feedback.unhelpful)
    },
    extraction,
    top: [...memories].sort((a, b) => b.injected_count - a.injected_count || a.id - b.id).slice(0, top),
    memories,
    ...(splitByAgent ? { by_agent: byAgent(db, since) } : {}),
    notes: {
      referenced: 'a lower bound: a feedback row counts as helpful only when the reply quotes the whole memory verbatim or names m<id>; most rows stay unknown. A helpful row credits every id it lists.',
      used: "the extraction model's judgement, made for each part of the transcript as it is read, over the memories delivered up to then. It is not a bound in either direction: it credits a memory the answer agrees with, whether or not the agent relied on it (in 367 sessions of the earlier file delivery, 9% of the memories the agent never saw were credited). Do not retire or promote a memory on it alone.",
      window: `recent_injections keeps ${retentionDays} days and a capped number of prompts per session, so a longer window or a long session reads short.`
    }
  };
}

// #570 follow-up: the headline used to be "injected but never referenced", which counts verbatim quotes only and so
// read as "almost nothing is used". It now leads with the extraction-judged signal, and says when there is too little.
function neverUsedLine(report) {
  const { judged, unused, enough_data: enough } = report.injected_never_used;
  const referenced = `never referenced verbatim (a lower bound): ${report.injected_never_referenced} of ${report.distinct_memories}`;
  if (!enough) {
    return `injected but never used: too little extraction data to say (${judged} judged memories in ${report.extraction.judged_sessions} sessions; needs ${MIN_JUDGED_MEMORIES} in ${MIN_JUDGED_SESSIONS}); ${referenced}`;
  }
  return `injected but never used (extraction-judged): ${unused} of ${judged} judged memories; ${referenced}`;
}

export function formatRecallReport(report) {
  const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : '0%');
  const lines = [
    `recall report, last ${report.window.days} days (injections kept ${report.window.retention_days} days)`,
    `injections: ${report.injection_rows} rows, ${report.slots} slots, ${report.distinct_memories} distinct memories`,
    `active injectable memories: ${report.active_injectable}; never injected in the window: ${report.never_injected} (${pct(report.never_injected, report.active_injectable)})`,
    neverUsedLine(report),
    `feedback rows: ${report.feedback.rows} (unknown ${report.feedback.unknown} = ${pct(report.feedback.unknown, report.feedback.rows)}, helpful ${report.feedback.helpful}, unhelpful ${report.feedback.unhelpful})`,
    `judged by extraction: ${report.extraction.judged_sessions} sessions, ${report.extraction.used_memories} of ${report.extraction.judged_memories} judged memories used`,
    '',
    `top ${report.top.length} by injections:`,
    '  id        injected  sessions  share   avg_fused  referenced  used  runs ok/failed'
  ];
  for (const row of report.top) {
    lines.push(`  m${String(row.id).padEnd(8)}${String(row.injected_count).padStart(8)}${String(row.sessions).padStart(10)}  ${pct(row.injected_count, report.slots).padStart(6)}  ${String(row.avg_fused ?? '-').padStart(9)}  ${String(row.referenced_count).padStart(10)}${String(row.used_count).padStart(6)}  ${row.run_succeeded}/${row.run_failed}`);
  }
  if (report.by_agent) {
    lines.push('', 'by agent:', '  agent          injections  slots  sessions  memories  feedback  helpful  unknown  judged  used');
    for (const row of report.by_agent) {
      lines.push(`  ${row.agent.padEnd(13)}${String(row.injection_rows).padStart(11)}${String(row.slots).padStart(7)}${String(row.sessions).padStart(10)}${String(row.distinct_memories).padStart(10)}${String(row.feedback_rows).padStart(10)}${String(row.helpful).padStart(9)}${String(row.unknown).padStart(9)}${String(row.judged).padStart(8)}${String(row.used).padStart(6)}`);
    }
  }
  lines.push('', `note: referenced is ${report.notes.referenced}`, `note: used is ${report.notes.used}`, `note: ${report.notes.window}`);
  return `${lines.join('\n')}\n`;
}
