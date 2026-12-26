import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { clearMigrationMarker, liveRunningMigration, readMigrationMarker } from '../../../daemon/migration-marker.mjs';
import { cmdDbStats, formatDbStats } from '../../admin/db-stats.mjs';
import { applyLegacySchemaRepair, previewLegacySchemaRepair } from '../../admin/repair-legacy-schema.mjs';
import { cmdAdminTasksPrune } from '../../admin/tasks-prune.mjs';
import { CliError } from '../../cli-intent.mjs';
import { getDbPath, getSchemaVersion, latestMigrationVersion, MIGRATION_REMEDY, openDb, pendingMigrations } from '../../db.mjs';

export function migrate({ 'dry-run': dryRun, json }) {
  if (dryRun) return previewMigration(json);
  // Spec 2026-12-20-daemon-applies-migrations §3.7: a daemon that is migrating the store right now is named, not met
  // as SQLITE_BUSY after the busy timeout; a successful run clears a daemon's failed record (§3.3).
  const migrating = liveRunningMigration(readMigrationMarker());
  if (migrating) {
    throw new CliError(`the daemon (pid ${migrating.pid}) is migrating the store (${migrating.from} → ${migrating.to}) since ${new Date(migrating.started_at).toISOString()}; \`ccmem admin daemon status\` shows when it is done`);
  }
  try {
    const migrationReport = {};
    const migrated = openDb({ migrate: true, migrationReport });
    if (readMigrationMarker()?.state === 'failed') clearMigrationMarker();
    try {
      process.stdout.write(`ccmem: database schema is ${getSchemaVersion(migrated)}\n`);
      process.stdout.write(`ccmem: dropped ${migrationReport.droppedLegacyFtsTriggers} legacy FTS triggers\n`);
    } finally {
      migrated.close();
    }
  } catch (error) {
    throw new CliError(error.message);
  }
}

/**
 * #754: the plan `admin migrate` and the daemon act on (`pendingMigrations`, a read-only connection), printed, and nothing
 * written: no backup, no marker, no journal-mode change.
 */
function previewMigration(json) {
  const plan = pendingMigrations();
  const dbPath = getDbPath();
  const preview = plan === null
    ? { from: null, to: latestMigrationVersion(), pending: [], backup: false }
    : { from: plan.from, to: plan.to, pending: plan.pending, backup: plan.pending.length > 0 && plan.populated };
  if (json) {
    process.stdout.write(`${JSON.stringify(preview)}\n`);
  } else if (plan === null) {
    process.stdout.write(`ccmem: no database at ${dbPath}; the first ccmem command creates it at schema ${preview.to}\n`);
  } else if (preview.pending.length === 0) {
    process.stdout.write(`ccmem: schema ${preview.from} is current: nothing to migrate\n`);
  } else {
    const count = preview.pending.length;
    process.stdout.write(`ccmem: schema ${preview.from} → ${preview.to}: ${count} pending migration${count === 1 ? '' : 's'} (${preview.pending.join(', ')}); `
      + `${preview.backup ? `backs up ${path.basename(dbPath)} first` : 'no backup (nothing stored yet)'}; nothing was changed\n`);
    process.stdout.write(`ccmem: ${MIGRATION_REMEDY}\n`);
  }
}

function repairReadout(report) {
  const lines = [`ccmem repair-legacy-schema ${report.status} (${report.phase ?? 'preflight'})`];
  if (report.transaction) lines.push(`Transaction: ${report.transaction}`);
  if (report.transaction === 'committed' && report.status === 'failed') lines.push('The repair committed before cleanup failed.');
  if (report.transaction === 'indeterminate') lines.push('Keep clients stopped and perform offline readback before deciding on recovery.');
  if (report.path) lines.push(`Store: ${report.path}`, `Schema version: ${report.version}, expected ${report.expectedVersion}`);
  const verdicts = Object.entries(report).filter(([key]) => key.endsWith('_schema'));
  for (const [key, { status, message }] of verdicts) {
    if (status !== 'match') lines.push(`${key.slice(0, -'_schema'.length)}: ${status} (${message})`);
  }
  if (verdicts.length) lines.push(`${verdicts.filter(([, { status }]) => status === 'match').length} of ${verdicts.length} tables match the shipped schema`);
  if (report.planId && report.status === 'preview') lines.push(`Plan ID: ${report.planId}`);
  for (const { name, action, rows, sequence, changes, dependencies } of report.tables ?? []) {
    lines.push(`${name}: ${action}, ${rows} rows, sequence ${sequence ?? 'absent'}`,
      ...changes.map((change) => `  ${change}`), `  Dependencies: ${JSON.stringify(dependencies)}`);
  }
  if (report.error) lines.push(`${report.reason ?? 'error'}: ${report.error}${report.errcode === undefined ? '' : ` (SQLite ${report.errcode})`}`);
  if (report.rollbackError) lines.push(`Rollback: ${report.rollbackError}`);
  if (report.cleanupError) lines.push(`Cleanup: ${report.cleanupError}`);
  if (report.scratchPath) lines.push(`Retained rehearsal directory: ${report.scratchPath}`);
  if (report.backup?.naming) lines.push(`Backup naming: ${report.backup.naming}`);
  if (report.backup?.state) lines.push(`Backup: ${report.backup.state}${report.backup.path ? ` ${report.backup.path}` : ''}`);
  if (report.backup?.sha256) lines.push(`Backup SHA-256: ${report.backup.sha256}`);
  for (const step of report.recovery ?? []) lines.push(`  ${step}`);
  return `${lines.join('\n')}\n`;
}

export function repairLegacySchema({ table: tables, apply = false, confirm = null, json }) {
  const dbPath = getDbPath();
  let exitCode = 0;
  let report;
  try {
    if (apply) {
      const noticeFd = (json ? process.stderr : process.stdout).fd;
      ({ exitCode, report } = applyLegacySchemaRepair({
        dbPath, tables, confirm,
        onVerifiedBackup({ path: file, sha256 }) { writeFileSync(noticeFd, `Verified backup ${file} SHA-256 ${sha256}\n`); }
      }));
    } else {
      report = previewLegacySchemaRepair({ dbPath, tables });
    }
  } catch (error) {
    exitCode = error.exitCode ?? 1;
    const errcode = error.errcode ?? error.cause?.errcode;
    report = { status: 'failed', phase: 'preflight', ...error.report, error: error.message, ...(errcode !== undefined && { errcode }) };
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    if (exitCode !== 0) process.stderr.write(`ccmem: ${report.error ?? report.status}\n`);
  } else {
    (exitCode === 0 ? process.stdout : process.stderr).write(repairReadout(report));
  }
  return exitCode;
}

export function tasksPrune({ 'failed-days': failedDays, 'success-days': successDays, apply = false }) {
  const { failed, success, backup } = cmdAdminTasksPrune({ failedDays, successDays, apply });
  process.stdout.write(`ccmem: tasks-prune ${apply ? 'applied' : 'dry-run'} failed=${failed} success=${success}${backup ? ` backup=${backup}` : ''}\n`);
}

/** #507: its own read-only SQLite connection, never the shared one: nothing to migrate, nothing written. */
export function dbStats({ json }) {
  const stats = cmdDbStats();
  process.stdout.write(json ? `${JSON.stringify(stats, null, 2)}\n` : formatDbStats(stats));
}
