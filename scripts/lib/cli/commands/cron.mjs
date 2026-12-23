import { cmdAdminCron } from '../../admin/cron.mjs';
import { CliError, CliUsageError } from '../../cli-intent.mjs';
import { formatDurationSeconds, formatLocalTimestamp } from '../text.mjs';

export async function cronList({ issues, history, task, verbose }, { openStore }) {
  if (issues) return printIssues(await cmdAdminCron(openStore(), { verb: 'list', issues }));
  if (history) return printHistory(await runCron(openStore(), { verb: 'list', taskType: task, history, verbose }), verbose);
  const result = await cmdAdminCron(openStore(), { verb: 'list', verbose });
  process.stdout.write(`ccmem: daemon ${result.daemon_alive ? 'alive' : 'not running'}\n`);

  for (const item of result.items) {
    const last = item.last_run ? `${item.last_run.status}@${item.last_run.date_key}` : 'none';
    const at = item.last_run ? formatLocalTimestamp(item.last_run.completed_at ?? item.last_run.started_at) : 'unknown';
    const duration = item.last_run ? formatDurationSeconds(item.last_run.started_at, item.last_run.completed_at) : 'unknown';
    process.stdout.write(`${item.type} queued=${item.queued} last=${last} at=${at} duration_s=${duration}\n`);
    if (verbose && item.last_audit?.summary) {
      process.stdout.write(`  audit: ${item.last_audit.summary}\n`);
    }
  }
}

function printIssues(result) {
  if (!result.issues.length) return;
  process.stdout.write('ccmem: cron issues\n');
  for (const issue of result.issues) {
    if (issue.kind === 'failed') {
      process.stdout.write(`failed ${issue.type} last=${issue.date_key} by=${issue.ran_by}\n`);
    } else if (issue.kind === 'reclaimed') {
      process.stdout.write(`reclaimed ${issue.type} last=${issue.date_key} by=${issue.ran_by}\n`);
    } else if (issue.kind === 'zombie') {
      process.stdout.write(`zombie ${issue.type} last=${issue.date_key} age_ms=${issue.age_ms}\n`);
    } else if (issue.kind === 'failed_24h') {
      process.stdout.write(`failed_24h ${issue.type} count=${issue.failed} last=${new Date(issue.last_at).toISOString()} error=${String(issue.last_error ?? 'unknown').replace(/\s+/g, ' ').slice(0, 160)}\n`);
    } else if (issue.kind === 'reclaimed_24h') {
      process.stdout.write(`reclaimed_24h ${issue.type} count=${issue.reclaimed} last=${new Date(issue.last_at).toISOString()}\n`);
    } else if (issue.kind === 'backend_retry_24h') {
      process.stdout.write(`backend_retry_24h ${issue.type} count=${issue.backend_retry} last=${new Date(issue.last_at).toISOString()} error=${String(issue.last_error ?? 'unknown').replace(/\s+/g, ' ').slice(0, 160)}\n`);
    } else if (issue.kind === 'overdue') {
      process.stdout.write(`overdue ${issue.type} queued=${issue.queued} oldest_ms=${issue.oldest_age_ms}\n`);
    }
  }
}

function printHistory(result, verbose) {
  process.stdout.write(`ccmem: cron history ${result.type}\n`);

  for (const row of result.history) {
    process.stdout.write(
      `${row.status}@${row.date_key} by=${row.ran_by} at=${formatLocalTimestamp(row.completed_at ?? row.started_at)} duration_s=${formatDurationSeconds(row.started_at, row.completed_at)}\n`
    );
  }
  if (verbose && result.last_audit?.summary) {
    process.stdout.write(`  audit: ${result.last_audit.summary}\n`);
  }
}

export async function cronRun({ type, session }, { openStore }) {
  const result = await runCron(openStore(), { verb: 'run', taskType: type, sessionId: session });
  if (result.status === 'skipped') {
    process.stdout.write(`ccmem: skipped ${result.type} (${result.reason})\n`);
  } else {
    process.stdout.write(`ccmem: enqueued ${result.type} as task#${result.task_id}\n`);
  }
}

/**
 * Tester #447: a payload that cannot be built (an unrecorded session) is an input error like an unknown task type: say
 * why, exit 64, and print the usage line when an argument is what is missing.
 */
async function runCron(db, options) {
  try {
    return await cmdAdminCron(db, options);
  } catch (error) {
    if (/needs --session/.test(error?.message)) throw new CliUsageError(error.message);
    if (/unsupported .*cron task:|no session context|has no transcript recorded/.test(error?.message)) throw new CliError(error.message, { exitCode: 64 });
    throw error;
  }
}
