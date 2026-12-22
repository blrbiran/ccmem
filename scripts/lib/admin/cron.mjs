import { ensureSummarizeQueued } from '../../daemon/tasks/summarize-queue.mjs';
import { isDaemonAlive } from '../../daemon/lock.mjs';
import { dayKey, weeklyLeaseKey } from '../../daemon/loop.mjs';
import { loadConfig } from '../config.mjs';
import { TASK_OUTCOME, classifyTaskRow, isTaskFailureOutcome, taskClassificationSql } from '../task-failure-classification.mjs';
import { RAN_BY, tryClaimLease } from '../task-runs.mjs';
import { touchWakeFile } from '../../daemon/wake.mjs';

const TRACKED_TYPES = [
  'daily_maintenance',
  'summarize_pending',
  'weekly_synthesis',
  'security_audit',
  'cross_project_patterns',
  'monthly_meta_synthesis',
  'revalidation_audit',
  'vec_backfill'
];
const MANUAL_RUN_TYPES = ['daily_maintenance', 'summarize_pending', 'weekly_synthesis', 'security_audit', 'cross_project_patterns', 'monthly_meta_synthesis', 'revalidation_audit', 'vec_backfill'];
export const QUEUE_OVERDUE_MS = 5 * 60 * 1000;
const RUNNING_ZOMBIE_MS = 10 * 60 * 1000;
const RUN_AUDIT_BY_TASK = Object.freeze({
  summarize_pending: 'summarize_pending_applied',
  weekly_synthesis: 'weekly_synthesis_run',
  security_audit: 'security_audit_run',
  cross_project_patterns: 'cross_project_run',
  monthly_meta_synthesis: 'monthly_meta_run',
  revalidation_audit: 'revalidation_audit_run',
  vec_backfill: 'vec_backfill_run'
});

function normalizeStatus(status) {
  return status === 'success' ? 'completed' : status;
}

/** The word a `tasks` row is shown with, as a lease row's 'success' already is. */
function normalizeTaskStatus(status) {
  return status === 'running' || status === 'queued' ? status : normalizeStatus(status);
}

/**
 * Tester #447: `summarize_pending` never takes a lease — the Stop hook queues it, and
 * no lease row exists for it — so `last=`, `--history` and `--issues` read
 * `none`/empty forever for the one job that extracts memories. Where no lease row
 * answers, the task rows do: one row per tracked type, the newest by start then id,
 * shaped like a lease row so callers read one shape.
 */
function loadLatestTaskRows(db, classification, leaseKeysByType = new Map()) {
  // Only a row that started is a run: a queued task is the queued count's business,
  // not a last result (the shape `last=none` still means "nothing has run yet").
  const reclaimedColumn = classification.hasReclaimedMs ? ', reclaimed_ms' : '';
  const leaseKeyColumn = leaseKeysByType.size > 0
    ? `, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.lease_key') END AS lease_key`
    : '';
  const rows = db.prepare(
    `SELECT id, type, started_at, finished_at, status, duration_ms, error_excerpt${reclaimedColumn}${leaseKeyColumn}
     FROM tasks
     WHERE started_at IS NOT NULL
     ORDER BY type ASC, started_at DESC, id DESC`
  ).all();
  const latestByType = new Map();
  const leaseOutcomes = new Map();
  for (const row of rows) {
    if (!TRACKED_TYPES.includes(row.type)) continue;
    if (!latestByType.has(row.type)) {
      latestByType.set(row.type, {
        id: row.id,
        date_key: row.started_at == null ? null : dayKey(new Date(row.started_at)),
        started_at: row.started_at,
        completed_at: row.finished_at,
        status: normalizeTaskStatus(row.status),
        ran_by: RAN_BY.DAEMON,
        duration_ms: row.duration_ms,
        outcome: classifyTaskRow(row)
      });
    }
    if (leaseKeysByType.has(row.type)
      && row.lease_key === leaseKeysByType.get(row.type)
      && !leaseOutcomes.has(row.type)) {
      leaseOutcomes.set(row.type, classifyTaskRow(row));
    }
  }
  return { latestByType, leaseOutcomes };
}

function taskHistory(db, taskType, limit) {
  const rows = db.prepare(
    `SELECT id, started_at, finished_at, status, duration_ms
     FROM tasks
     WHERE type = ?
     ORDER BY started_at DESC, id DESC
     LIMIT ?`
  ).all(taskType, limit);
  return rows.map((row) => ({
    id: row.id,
    date_key: row.started_at == null ? null : dayKey(new Date(row.started_at)),
    started_at: row.started_at,
    completed_at: row.finished_at,
    status: normalizeTaskStatus(row.status),
    ran_by: RAN_BY.DAEMON,
    duration_ms: row.duration_ms
  }));
}

function parseDetails(details) {
  try {
    return JSON.parse(details ?? '{}');
  } catch {
    return {};
  }
}

function summarizeAudit(taskType, details) {
  switch (taskType) {
    case 'summarize_pending':
      // restated= only when convergence ran (spec 2026-12-18 §3.4); an `off` task reads as before.
      return `inserted=${Number(details.inserted_count ?? 0)} skipped=${Number(details.skipped_count ?? 0)}${details.restated_count != null ? ` restated=${Number(details.restated_count)}` : ''}`;
    case 'weekly_synthesis':
      return `proposed=${Number(details.synth_proposed ?? 0)} accepted=${Number(details.synth_accepted ?? 0)} rejected=${Number(details.synth_rejected ?? 0)} llm_calls=${Number(details.llm_calls ?? 0)}`;
    case 'security_audit':
      return `scanned=${Number(details.candidates_scanned ?? 0)} quarantined=${Number(details.quarantined ?? 0)} alerts=${Number(details.alerts_emitted ?? 0)} llm_calls=${Number(details.llm_calls ?? 0)}`;
    case 'cross_project_patterns':
      return `projects=${Number(details.projects_scanned ?? 0)} pairs=${Number(details.pairs_checked ?? 0)} candidates=${Number(details.candidates_found ?? 0)} clusters=${Number(details.clusters_formed ?? 0)}`;
    case 'monthly_meta_synthesis':
      return `input=${Number(details.input_count ?? 0)} output=${Number(details.output_count ?? 0)} superseded=${Number(details.superseded_count ?? 0)}`;
    case 'revalidation_audit':
      return `trigger=${details.trigger ?? 'unknown'} scanned=${Number(details.scanned ?? 0)} quarantined=${Number(details.quarantined ?? 0)} flagged=${Number(details.flagged ?? 0)}`;
    case 'vec_backfill':
      return `embedded=${Number(details.embedded ?? 0)} remaining=${Number(details.remaining ?? 0)} duration_ms=${Number(details.duration_ms ?? 0)}`;
    default:
      return null;
  }
}

function loadLatestRunAudit(db, taskType) {
  const action = RUN_AUDIT_BY_TASK[taskType];
  if (!action) {
    return null;
  }

  const row = db.prepare(
    `SELECT ts, details
     FROM audit_log
     WHERE action = ?
     ORDER BY ts DESC, id DESC
     LIMIT 1`
  ).get(action);
  if (!row) {
    return null;
  }

  return {
    action,
    ts: row.ts,
    summary: summarizeAudit(taskType, parseDetails(row.details))
  };
}

function loadQueuedStats(db) {
  const queuedRows = db.prepare(
    `SELECT type, COUNT(*) AS queued, MIN(scheduled_for) AS oldest_scheduled_for
     FROM tasks
     WHERE status = 'queued'
     GROUP BY type`
  ).all();

  return new Map(queuedRows.map((row) => [row.type, {
    queued: Number(row.queued ?? 0),
    oldest_scheduled_for: row.oldest_scheduled_for ?? null
  }]));
}

function loadLatestRuns(db, classification) {
  const latestRunRows = db.prepare(
    `SELECT id, type, date_key, started_at, completed_at, status, ran_by, duration_ms
     FROM task_runs
     ORDER BY type ASC, started_at DESC, id DESC`
  ).all();
  const latestByType = new Map();

  for (const row of latestRunRows) {
    if (TRACKED_TYPES.includes(row.type) && !latestByType.has(row.type)) {
      latestByType.set(row.type, {
        id: row.id,
        date_key: row.date_key,
        started_at: row.started_at,
        completed_at: row.completed_at,
        status: normalizeStatus(row.status),
        ran_by: row.ran_by,
        duration_ms: row.duration_ms
      });
    }
  }

  // A failed lease has no marker of its own after reclaim; its matching task row carries the outcome.
  const failedLeaseKeys = new Map();
  for (const [type, row] of latestByType) {
    if (row.status === 'failed') failedLeaseKeys.set(type, row.date_key);
  }
  // Tester #447: a type that never takes a lease still ran; its task rows answer.
  const taskRows = loadLatestTaskRows(db, classification, failedLeaseKeys);
  for (const [type, outcome] of taskRows.leaseOutcomes) {
    if (latestByType.has(type)) latestByType.get(type).outcome = outcome;
  }
  for (const [type, row] of taskRows.latestByType) {
    if (!latestByType.has(type)) latestByType.set(type, row);
  }

  return latestByType;
}

function publicRun(row) {
  if (!row) return null;
  const { outcome, ...rest } = row;
  return rest;
}

function listCronState(db) {
  const queuedByType = loadQueuedStats(db);
  const classification = taskClassificationSql(db);
  const latestByType = loadLatestRuns(db, classification);

  return {
    daemon_alive: isDaemonAlive(db),
    items: TRACKED_TYPES.map((type) => ({
      type,
      queued: queuedByType.get(type)?.queued ?? 0,
      last_run: publicRun(latestByType.get(type))
    }))
  };
}

// Tester #496 criterion 6: `--issues` read only each type's latest lease, so 56 failed extractions in a day were
// invisible once one later run succeeded (2026-12-02, a claude reinstall). Failed task rows of the last 24 h are an
// issue of their own, with the newest error.
const FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;

function loadRecentTaskOutcomes(db, now, classification) {
  const rows = db.prepare(
    `SELECT type,
            COALESCE(SUM(CASE WHEN ${classification.TASK_FAILURE_SQL} THEN 1 ELSE 0 END), 0) AS failed,
            MAX(CASE WHEN ${classification.TASK_FAILURE_SQL} THEN finished_at END) AS last_failed_at,
            COALESCE(SUM(CASE WHEN ${classification.RECLAIMED_SQL} THEN 1 ELSE 0 END), 0) AS reclaimed,
            MAX(CASE WHEN ${classification.RECLAIMED_SQL} THEN finished_at END) AS last_reclaimed_at
     FROM tasks
     WHERE finished_at >= ? AND (${classification.TASK_FAILURE_SQL} OR ${classification.RECLAIMED_SQL})
     GROUP BY type`
  ).all(now - FAILED_WINDOW_MS);
  const byType = new Map();
  for (const row of rows) {
    const failed = Number(row.failed ?? 0);
    let lastError = null;
    if (failed > 0) {
      const last = db.prepare(
        `SELECT error_excerpt FROM tasks
         WHERE type = ? AND ${classification.TASK_FAILURE_SQL} AND finished_at = ?
         ORDER BY id DESC LIMIT 1`
      ).get(row.type, row.last_failed_at);
      lastError = last?.error_excerpt ?? null;
    }
    const reclaimed = Number(row.reclaimed ?? 0);
    byType.set(row.type, {
      failed: failed > 0
        ? { failed, last_at: Number(row.last_failed_at), last_error: lastError }
        : null,
      reclaimed: reclaimed > 0
        ? { reclaimed, last_at: Number(row.last_reclaimed_at) }
        : null
    });
  }
  return byType;
}

function latestIssueKind(latest) {
  if (!latest) return null;
  if (latest.outcome === undefined) return latest.status === 'failed' ? 'failed' : null;
  if (latest.outcome === TASK_OUTCOME.RECLAIMED) return 'reclaimed';
  return isTaskFailureOutcome(latest.outcome) ? 'failed' : null;
}

function listCronIssues(db) {
  const daemonAlive = isDaemonAlive(db);
  const queuedByType = loadQueuedStats(db);
  const classification = taskClassificationSql(db);
  const latestByType = loadLatestRuns(db, classification);
  const now = Date.now();
  const recentOutcomes = loadRecentTaskOutcomes(db, now, classification);
  const issues = [];

  for (const type of TRACKED_TYPES) {
    const queued = queuedByType.get(type) ?? { queued: 0, oldest_scheduled_for: null };
    const latest = latestByType.get(type) ?? null;
    const latestKind = latestIssueKind(latest);

    if (latestKind === 'failed') {
      issues.push({
        type,
        kind: 'failed',
        date_key: latest.date_key,
        ran_by: latest.ran_by
      });
    } else if (latestKind === 'reclaimed') {
      issues.push({
        type,
        kind: 'reclaimed',
        date_key: latest.date_key,
        ran_by: latest.ran_by
      });
    }

    if (latest?.status === 'running' && (!daemonAlive || now - latest.started_at >= RUNNING_ZOMBIE_MS)) {
      issues.push({
        type,
        kind: 'zombie',
        date_key: latest.date_key,
        age_ms: Math.max(0, now - latest.started_at)
      });
    }

    const recent = recentOutcomes.get(type);
    if (recent?.failed) {
      issues.push({ type, kind: 'failed_24h', failed: recent.failed.failed, last_at: recent.failed.last_at, last_error: recent.failed.last_error });
    }
    if (recent?.reclaimed) {
      issues.push({ type, kind: 'reclaimed_24h', reclaimed: recent.reclaimed.reclaimed, last_at: recent.reclaimed.last_at });
    }

    if (queued.queued > 0 && queued.oldest_scheduled_for !== null && now - queued.oldest_scheduled_for >= QUEUE_OVERDUE_MS) {
      issues.push({
        type,
        kind: 'overdue',
        queued: queued.queued,
        oldest_age_ms: Math.max(0, now - queued.oldest_scheduled_for)
      });
    }
  }

  return { issues };
}

function listCronHistory(db, taskType, limit) {
  if (!TRACKED_TYPES.includes(taskType)) {
    throw new Error(`unsupported cron task: ${taskType}`);
  }

  const history = db.prepare(
    `SELECT id, type, date_key, started_at, completed_at, status, ran_by, duration_ms
     FROM task_runs
     WHERE type = ?
     ORDER BY started_at DESC, id DESC
     LIMIT ?`
  ).all(taskType, limit);

  return {
    type: taskType,
    // Tester #447: a type with no lease rows at all (`summarize_pending`) reports its
    // task rows, so `--history` is not blank for the job that extracts memories.
    history: history.length > 0 ? history.map((row) => ({
      id: row.id,
      date_key: row.date_key,
      started_at: row.started_at,
      completed_at: row.completed_at,
      status: normalizeStatus(row.status),
      ran_by: row.ran_by,
      duration_ms: row.duration_ms
    })) : taskHistory(db, taskType, limit)
  };
}

function clampHistoryLimit(limit) {
  const n = Number(limit ?? 10);
  if (!Number.isFinite(n)) {
    return 10;
  }
  return Math.max(1, Math.min(50, Math.trunc(n)));
}

function resolveHistoryTask(taskType) {
  return typeof taskType === 'string' ? taskType : '';
}

function manualLeaseKey(taskType, now) {
  if (taskType === 'daily_maintenance') {
    return dayKey(now);
  }
  if (taskType === 'weekly_synthesis' || taskType === 'security_audit') {
    return weeklyLeaseKey(now);
  }
  if (taskType === 'cross_project_patterns') {
    const cfg = loadConfig().cross_project?.audit ?? {};
    return weeklyLeaseKey(now, {
      weekday: Number(cfg.schedule_weekday ?? 0),
      hour: Number(cfg.schedule_hour ?? 4),
      minute: Number(cfg.schedule_minute ?? 47)
    });
  }
  return null;
}

function runCronTask(db, taskType, sessionId = null) {
  if (!TRACKED_TYPES.includes(taskType)) {
    throw new Error(`unsupported cron task: ${taskType}`);
  }
  if (!MANUAL_RUN_TYPES.includes(taskType)) {
    throw new Error(`unsupported manual cron task: ${taskType}`);
  }

  const now = new Date();
  const nowMs = now.getTime();

  // Tester #447: `summarize_pending` extracts memories from ONE session's transcript,
  // so a manual run needs the session it is for. The Stop hook already recorded
  // everything the payload needs on `session_context`; a session it never saw is
  // refused by name rather than queued as a bad payload the daemon would skip.
  if (taskType === 'summarize_pending') {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('summarize_pending needs --session <id> (ccmem admin cron list shows queued summaries)');
    }
    const context = db.prepare(
      `SELECT session_id, transcript_path
       FROM session_context
       WHERE session_id = ?`
    ).get(sessionId);
    if (!context) {
      throw new Error(`no session context for ${sessionId}`);
    }
    if (typeof context.transcript_path !== 'string' || context.transcript_path === '') {
      throw new Error(`session ${sessionId} has no transcript recorded (its Stop has not run since the upgrade)`);
    }
    // Transcript cursor R5.8: the session's one queued row (created, or the existing one brought forward); the task
    // reads what to extract from session_context, so a manual run needs nothing else.
    const { taskId } = ensureSummarizeQueued(db, context.session_id, { now: nowMs });
    const row = db.prepare('SELECT scheduled_for, enqueued_at FROM tasks WHERE id = ?').get(taskId);
    touchWakeFile({ immediate: true });
    return { task_id: taskId, type: taskType, scheduled_for: row.scheduled_for, enqueued_at: row.enqueued_at, status: 'queued' };
  }

  const leaseKey = manualLeaseKey(taskType, now);
  const payload = leaseKey ? { lease_key: leaseKey } : {};

  if (leaseKey && !tryClaimLease(db, taskType, leaseKey, RAN_BY.MANUAL)) {
    return {
      task_id: null,
      type: taskType,
      scheduled_for: nowMs,
      enqueued_at: nowMs,
      status: 'skipped',
      reason: 'lease already claimed'
    };
  }

  const result = db.prepare(
    `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
     VALUES (?, ?, ?, ?, 'queued')`
  ).run(taskType, JSON.stringify(payload), nowMs, nowMs);

  // Tester #447 wrote the wake here believing it ended the wait (21:42:43 enqueued, 21:48 claimed);
  // it did not -- the idle sleep was one uncancellable setTimeout and the wake only shortened the
  // NEXT sleep (tester #475: 242 s measured). Since #475 the idle sleep polls the wake files, and
  // an immediate wake ends it within one poll (WAKE_POLL_MS) instead of the Stop debounce.
  touchWakeFile({ immediate: true });

  return {
    task_id: Number(result.lastInsertRowid),
    type: taskType,
    scheduled_for: nowMs,
    enqueued_at: nowMs,
    status: 'queued'
  };
}

function attachVerboseState(db, result) {
  return {
    ...result,
    items: result.items.map((item) => ({
      ...item,
      last_audit: loadLatestRunAudit(db, item.type)
    }))
  };
}

function attachVerboseHistory(db, result) {
  return {
    ...result,
    last_audit: loadLatestRunAudit(db, result.type)
  };
}

export async function cmdAdminCron(db, { verb, taskType = null, history = null, issues = false, verbose = false, sessionId = null } = {}) {
  if (verb === 'list') {
    if (issues) {
      return listCronIssues(db);
    }
    if (history) {
      const result = listCronHistory(db, resolveHistoryTask(taskType), clampHistoryLimit(history));
      return verbose ? attachVerboseHistory(db, result) : result;
    }
    const result = listCronState(db);
    return verbose ? attachVerboseState(db, result) : result;
  }

  if (verb === 'run') {
    return runCronTask(db, taskType, sessionId);
  }

  throw new Error(`unsupported admin cron verb: ${verb}`);
}
