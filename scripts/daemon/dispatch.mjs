import { runDailyMaintenance } from './tasks/daily-maintenance.mjs';
import { runEmbedLatencyProbe } from './tasks/embed-latency-probe.mjs';
import { runMonthlyMetaSynthesis } from './tasks/monthly-meta-synthesis.mjs';
import { runRevalidationAudit } from './tasks/revalidation-audit.mjs';
import { runSecurityAudit } from './tasks/security-audit.mjs';
import { runSummarizePending } from './tasks/summarize-pending.mjs';
import { runVecBackfill } from './tasks/vec-backfill.mjs';
import { runWeeklySynthesis } from './tasks/weekly-synthesis.mjs';
import { markLeaseComplete } from '../lib/task-runs.mjs';

export async function dispatchTask(db, task) {
  if (task.type === 'summarize_pending') {
    return runSummarizePending(db, task);
  }

  if (task.type === 'daily_maintenance') {
    return runDailyMaintenance(db, task);
  }

  if (task.type === 'revalidation_audit') {
    return runRevalidationAudit(db, task);
  }

  if (task.type === 'weekly_synthesis') {
    return runWeeklySynthesis(db, task);
  }

  if (task.type === 'security_audit') {
    return runSecurityAudit(db, task);
  }

  // Retired: both only made rows that waited for a person who never came (#698; spec 2026-12-27-no-unanswered-queues). A
  // row an older daemon or CLI queued settles here, without a model call, instead of failing as an unknown type.
  if (task.type === 'contradiction_audit' || task.type === 'cross_project_patterns') {
    const leaseKey = JSON.parse(task.payload ?? '{}').lease_key;
    // Nothing else ends a lease a person's `cron run` holds.
    if (leaseKey) markLeaseComplete(db, task.type, leaseKey);
    return { skipped: 'retired' };
  }

  if (task.type === 'monthly_meta_synthesis') {
    return runMonthlyMetaSynthesis(db, task);
  }

  if (task.type === 'vec_backfill') {
    return runVecBackfill(db, task);
  }

  if (task.type === 'embed_latency_probe') {
    return runEmbedLatencyProbe(db, task);
  }

  throw new Error(`unknown task type: ${task.type}`);
}
