// Tester #750: a dispatch that answers `{skipped: reason}` settles 'skipped' with `skipped: <reason>`, whatever the task
// type. On a store whose tasks.status CHECK predates 'skipped' the row stays 'failed' with this reserved suffix, and every
// reader of failures excludes it through LEGACY_SKIP_SQL (one definition; a real error that looks like it is prefixed).
export const SKIP_PREFIX = 'skipped: ';
export const LEGACY_SKIP_SUFFIX = " (this tasks.status CHECK cannot store 'skipped')";

export function isLegacySkip(message) {
  return typeof message === 'string' && message.length > SKIP_PREFIX.length + LEGACY_SKIP_SUFFIX.length
    && message.startsWith(SKIP_PREFIX) && message.endsWith(LEGACY_SKIP_SUFFIX);
}

const sqlText = (text) => `'${text.replaceAll("'", "''")}'`;
const bytes = (text) => Buffer.byteLength(text);
// BLOB slices keep the comparison case-sensitive and include any embedded NULs; a NULL excerpt is never a skip.
export const LEGACY_SKIP_SQL = `(typeof(error_excerpt) = 'text'
  AND octet_length(error_excerpt) > ${bytes(SKIP_PREFIX) + bytes(LEGACY_SKIP_SUFFIX)}
  AND substr(CAST(error_excerpt AS BLOB), 1, ${bytes(SKIP_PREFIX)}) = CAST(${sqlText(SKIP_PREFIX)} AS BLOB)
  AND substr(CAST(error_excerpt AS BLOB), -${bytes(LEGACY_SKIP_SUFFIX)}) = CAST(${sqlText(LEGACY_SKIP_SUFFIX)} AS BLOB))`;

export const RAN_BY = Object.freeze({
  DAEMON: 'daemon',
  OPPORTUNISTIC: 'opportunistic',
  MANUAL: 'manual'
});

/**
 * Tester #613: a lease that failed may be claimed once more in its period, this long after it failed. Without the
 * re-claim a single failure (the tester's W48 audit, lost to "schema migration required") skipped the whole week; the
 * cool-down and the one-retry bound keep a failure that persists from becoming a new task every tick.
 */
export const LEASE_RETRY_COOLDOWN_MS = 60 * 60 * 1000;
const RETRY_MARK = ':retry';

export function tryClaimLease(db, type, dateKey, ranBy, { now = Date.now() } = {}) {
  try {
    db.prepare(
      `INSERT INTO task_runs (type, date_key, started_at, status, ran_by)
       VALUES (?, ?, ?, 'running', ?)`
    ).run(type, dateKey, now, ranBy);
    return true;
  } catch {
    try {
      const result = db.prepare(
        `UPDATE task_runs
         SET status = 'running', started_at = ?, completed_at = NULL, duration_ms = 0, ran_by = ?
         WHERE type = ? AND date_key = ? AND status = 'failed'
           AND (ran_by IS NULL OR ran_by NOT LIKE '%${RETRY_MARK}')
           AND COALESCE(completed_at, started_at) <= ?`
      ).run(now, `${ranBy}${RETRY_MARK}`, type, dateKey, now - LEASE_RETRY_COOLDOWN_MS);
      return Number(result?.changes ?? 0) > 0;
    } catch {
      return false;
    }
  }
}

export function markLeaseComplete(db, type, dateKey) {
  const now = Date.now();
  db.prepare(
    `UPDATE task_runs
     SET status = 'completed',
         completed_at = ?,
         duration_ms = CASE
           WHEN started_at IS NOT NULL AND ? >= started_at THEN ? - started_at
           ELSE 0
         END
     WHERE type = ? AND date_key = ? AND status = 'running'`
  ).run(now, now, now, type, dateKey);
}

/** Tester #613: the lease of a task that failed for good (no retry queued) leaves 'running'. */
export function markLeaseFailed(db, type, dateKey, { now = Date.now() } = {}) {
  db.prepare(
    `UPDATE task_runs
     SET status = 'failed',
         completed_at = ?,
         duration_ms = CASE
           WHEN started_at IS NOT NULL AND ? >= started_at THEN ? - started_at
           ELSE 0
         END
     WHERE type = ? AND date_key = ? AND status = 'running'`
  ).run(now, now, now, type, dateKey);
}

/** The lease a daemon task carries in its payload (`lease_key`), failed; a task without one has none. */
export function failLeaseOfTask(db, task, options) {
  let leaseKey;
  try { leaseKey = JSON.parse(task?.payload ?? '{}')?.lease_key; } catch { return; }
  if (typeof leaseKey === 'string' && leaseKey) markLeaseFailed(db, task.type, leaseKey, options);
}

/**
 * Tester #613: leases are pruned by age (`started_at`). Comparing `date_key` with a day key only ever worked for day
 * keys: week keys ('2026-W39') and month keys ('2026-11_global') sort after every day key of the same year, so they
 * were never pruned. A day key older than the cutoff day still prunes as before (criterion 4: unchanged for day keys).
 */
export function pruneTaskRuns(db, cutoffMs, cutoffDayKey) {
  db.prepare(
    `DELETE FROM task_runs
     WHERE started_at < ?
        OR (date_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date_key < ?)`
  ).run(cutoffMs, cutoffDayKey);
}

/**
 * Tester #613: at daemon startup (no other daemon exists, see reclaimOrphanedTasks) a daemon-claimed lease that no
 * queued or running task carries is ownerless -- its task died with the daemon, or failed before this fix existed.
 * Leases a hook or a manual `cron run` holds (opportunistic, manual) may belong to a live process and are left alone.
 */
export function reclaimOrphanedLeases(db, { now = Date.now() } = {}) {
  const result = db.prepare(
    `UPDATE task_runs
     SET status = 'failed', completed_at = ?
     WHERE status = 'running'
       AND ran_by IN ('daemon', 'daemon${RETRY_MARK}')
       AND NOT EXISTS (
         SELECT 1 FROM tasks t
         WHERE t.type = task_runs.type
           AND t.status IN ('queued', 'running')
           AND CASE WHEN json_valid(t.payload) THEN json_extract(t.payload, '$.lease_key') END = task_runs.date_key
       )`
  ).run(now);
  return Number(result?.changes ?? 0);
}
