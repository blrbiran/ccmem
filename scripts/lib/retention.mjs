/**
 * #507: bounded retention for the two tables that grow without limit -- `tasks` (finished rows) and `audit_log`
 * (operational actions only). daily_maintenance runs it; an OpenAI no-credits episode once left 3.35M failed
 * vec_backfill tasks and as many `vec_backfill_error` audit rows (1.67 GB) that had to be removed by hand.
 *
 * Every batch is its own short write transaction, and a run stops after `max_rows_per_run` rows per table, so a large
 * backlog drains over several daily runs instead of holding the write lock that hooks need. No backup is taken (unlike
 * `ccmem admin tasks-prune --apply`): the rows are operational, and a daily copy of a database this backlog has bloated
 * would cost more than the rows it protects. Memory history is never touched: only the audit actions listed in
 * `retention.audit.actions` are deleted, and the newest row of each is kept so "when did this last run" still answers.
 */
import { TASKS_PRUNE_ELIGIBLE } from './admin/tasks-prune.mjs';

const DAY_MS = 86_400_000;

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deleteBatch(db, statements, ids) {
  db.exec('BEGIN IMMEDIATE');
  try {
    let targets = 0;
    let rows = 0;
    for (const [index, sql] of statements.entries()) {
      const changes = Number(db.prepare(sql(ids.length)).run(...ids).changes);
      if (index === statements.length - 1) rows = changes; else targets += changes;
    }
    db.exec('COMMIT');
    return { rows, targets };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

const placeholders = (n) => Array.from({ length: n }, () => '?').join(',');

/** Deletes finished task rows past their age (the same predicate as `admin tasks-prune`). */
export async function pruneTasks(db, { failedDays, successDays, batchSize, maxRows, now = Date.now() }) {
  const cutoffs = [now - failedDays * DAY_MS, now - successDays * DAY_MS];
  const select = db.prepare(`SELECT id FROM tasks WHERE id > ? AND (${TASKS_PRUNE_ELIGIBLE}) ORDER BY id LIMIT ?`);
  let cursor = 0;
  let deleted = 0;
  while (deleted < maxRows) {
    const ids = select.all(cursor, ...cutoffs, Math.min(batchSize, maxRows - deleted)).map((row) => Number(row.id));
    if (!ids.length) return { deleted, more: false };
    deleted += deleteBatch(db, [(n) => `DELETE FROM tasks WHERE id IN (${placeholders(n)})`], ids).rows;
    cursor = ids.at(-1);
    await yieldToEventLoop();
  }
  return { deleted, more: Boolean(select.get(cursor, ...cutoffs, 1)) };
}

/**
 * Deletes audit rows of the listed operational actions older than `days`, keeping the newest row of each action.
 * `audit_log_targets` rows go first, in the same transaction, so no target ever points at a deleted audit row.
 */
export async function pruneAudit(db, { days, actions, batchSize, maxRows, now = Date.now() }) {
  const listed = [...new Set((actions ?? []).filter((action) => typeof action === 'string' && action))];
  if (!listed.length) return { deleted: 0, targets: 0, more: false };
  const actionList = placeholders(listed.length);
  const keep = new Set(db.prepare(
    `SELECT MAX(id) AS id FROM audit_log WHERE action IN (${actionList}) GROUP BY action`
  ).all(...listed).map((row) => Number(row.id)));
  const select = db.prepare(
    `SELECT id FROM audit_log WHERE id > ? AND ts < ? AND action IN (${actionList}) ORDER BY id LIMIT ?`
  );
  const cutoff = now - days * DAY_MS;
  let cursor = 0;
  let deleted = 0;
  let targets = 0;
  while (deleted < maxRows) {
    const scanned = select.all(cursor, cutoff, ...listed, Math.min(batchSize, maxRows - deleted)).map((row) => Number(row.id));
    if (!scanned.length) return { deleted, targets, more: false };
    cursor = scanned.at(-1);
    const ids = scanned.filter((id) => !keep.has(id));
    if (ids.length) {
      const result = deleteBatch(db, [
        (n) => `DELETE FROM audit_log_targets WHERE audit_id IN (${placeholders(n)})`,
        (n) => `DELETE FROM audit_log WHERE id IN (${placeholders(n)})`
      ], ids);
      deleted += result.rows;
      targets += result.targets;
    }
    await yieldToEventLoop();
  }
  return { deleted, targets, more: Boolean(select.get(cursor, cutoff, ...listed, 1)) };
}

/** The daily run: both tables, each switchable, with the config's bounds. */
export async function runRetention(db, cfg, now = Date.now()) {
  const retention = cfg?.retention ?? {};
  const batchSize = positiveInt(retention.batch_size, 5000);
  const maxRows = positiveInt(retention.max_rows_per_run, 500000);
  const result = {};
  if (retention.tasks?.enabled !== false) {
    result.tasks = await pruneTasks(db, {
      failedDays: positiveInt(retention.tasks?.failed_days, 30),
      successDays: positiveInt(retention.tasks?.success_days, 90),
      batchSize,
      maxRows,
      now
    });
  }
  if (retention.audit?.enabled !== false) {
    result.audit = await pruneAudit(db, {
      days: positiveInt(retention.audit?.days, 30),
      actions: retention.audit?.actions ?? [],
      batchSize,
      maxRows,
      now
    });
  }
  return result;
}
