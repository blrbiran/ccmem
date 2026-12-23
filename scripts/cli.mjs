import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cmdAdminTasksPrune, TASKS_PRUNE_USAGE } from './lib/admin/tasks-prune.mjs';
import { cmdAdminAlias } from './lib/admin/alias.mjs';
import { cmdAdminCron } from './lib/admin/cron.mjs';
import { cmdAdminDaemon } from './lib/admin/daemon.mjs';
import { cmdAdminDiagnose, cmdDiagnoseCost, cmdDiagnoseFeedback } from './lib/admin/diagnose.mjs';
import { cmdAdminLlm, formatLlmStatus } from './lib/admin/llm.mjs';
import { cmdRecallReport, formatRecallReport, RECALL_REPORT_USAGE } from './lib/admin/recall-report.mjs';
import { cmdDbStats, DB_STATS_USAGE, formatDbStats } from './lib/admin/db-stats.mjs';
import { cmdAdminReleaseBuild, cmdAdminReleaseList, cmdAdminReleaseShow, cmdAdminReleaseStatus, cmdAdminReleaseUse, cmdAdminReleaseRollback, cmdAdminStoreBackup, formatReleaseStatus, isCanonicalReleaseId, RELEASE_USAGE } from './lib/admin/release.mjs';
import { ensureCurrentLink } from './lib/install/current.mjs';
import { installClaude, installTargets, readSurfaces } from './lib/install/surfaces.mjs';
import { cmdRetrievalCheck } from './lib/admin/retrieval-check.mjs';
import { applyLegacySchemaRepair, parseRepairLegacySchemaArgs, previewLegacySchemaRepair } from './lib/admin/repair-legacy-schema.mjs';
import { candidateLine, lexicalLine, shadowOrLine } from './lib/admin/retrievalReadouts.mjs';
import { cmdAdminSemantic } from './lib/admin/semantic.mjs';
import { DB_BUSY_TIMEOUT_MS, getDbPath, getSchemaVersion, latestMigrationVersion, MIGRATION_REMEDY, MigrationRequiredError, openDb, pendingMigrations } from './lib/db.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cmdAuditShow } from './lib/cmd/audit.mjs';
import { cmdExport, cmdRunMemoryExport } from './lib/cmd/export.mjs';
import { cmdForget } from './lib/cmd/forget.mjs';
import { importRows, ImportDocumentError, readImportDocument } from './lib/cmd/import.mjs';
import { cmdList, cmdListJson } from './lib/cmd/list.mjs';
import { cmdMode } from './lib/cmd/mode.mjs';
import { cmdOrcaCorrectionUpsert, cmdOrcaCorrectionWithdraw, OrcaCorrectionInputError, parseOrcaCorrectionInput } from './lib/cmd/orca-correction.mjs';
import { cmdOrcaOutcomeList, cmdOrcaOutcomeUpsert, OrcaOutcomeInputError, parseOrcaOutcomeInput, parseSinceDate } from './lib/cmd/orca-outcome.mjs';
import { cmdPin } from './lib/cmd/pin.mjs';
import { cmdPromote } from './lib/cmd/promote.mjs';
import { cmdResurrect, RESURRECT_MODES, resurrectModeRequired } from './lib/cmd/resurrect.mjs';
import { cmdRevert } from './lib/cmd/revert.mjs';
import { assertMemoryContent, assertReplacementInjectable, checkReplacementTarget, cmdSave, prepareMemory } from './lib/cmd/save.mjs';
import { cmdShow } from './lib/cmd/show.mjs';
import { cmdStats } from './lib/cmd/stats.mjs';
import { getCodexHome, installCodex, uninstallCodex } from './lib/install/codex.mjs';
import { getOmpAgentDir, installOmp, uninstallOmp } from './lib/install/omp.mjs';
import { getPiAgentDir, installPi, uninstallPi } from './lib/install/pi.mjs';
import { sharedLoaderConflict, sharedLoaderMessage } from './lib/install/shared-dir.mjs';
import { resolveHookNodePath } from './lib/install/node-path.mjs';
import { ConfigError, loadConfig } from './lib/config.mjs';
import { parseMemoryId } from './lib/memory-id.mjs';
import { assertMode } from './lib/mode.mjs';
import { CliUsageError, parseInteger, parseIntent, parseScope } from './lib/cli-intent.mjs';
import { getCurrentLink, getDataRoot } from './lib/paths.mjs';
import { resolveProjectKey } from './lib/project-key.mjs';

let db = null;
let warnedStale = false;
// #686 (spec 2026-12-21-path-launcher-follows-current-design.md §9 B1): the tree a PATH call reached before the launcher
// followed `current`; only `release build` reads it (its source). Taken out of the environment so no child inherits it.
const INVOKED_ROOT = process.env.CCMEM_INVOKED_ROOT || null;
delete process.env.CCMEM_INVOKED_ROOT;
const [verb, ...rawArgs] = process.argv.slice(2);
// `admin -- <command>` is the legacy separator; for other commands `--` belongs to the user's positionals.
const args = verb === 'admin' && rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
// Retrieval's provider lookup can open a second, writable SQLite connection.
const fileDiagnose = args.some((arg) => /^--(?:feedback|cost)(?:=|$)/.test(arg));
const separateMigrationReadout = ['--retrieval', '--feedback', '--cost'].find((flag) => args.includes(flag));
const REPAIR_USAGE = 'ccmem admin repair-legacy-schema --table <memory_feedback|tasks> [--table <other>] [--dry-run | --apply --confirm <plan-id>] [--json]';

function getDb() {
  if (!db) {
    try {
      db = openDb({
        // Spec 2026-12-20 §3.7: stop, start and restart work on a store the code is ahead of -- the remedy for a pending
        // migration is a daemon (re)start, which then migrates. They only read and write the daemon_lock row.
        forDaemonStop: verb === 'admin' && args[0] === 'daemon' && ['stop', 'start', 'restart'].includes(args[1]),
        // #593: diagnosis must work on a store the code is ahead of. These verbs only read, and the migration gate stays
        // for every write path. `admin migrate` is its own verb above and never reaches this function.
        readOnly: isReadOnlyVerb(verb, args)
      });
    } catch (error) {
      if (!(error instanceof MigrationRequiredError)) throw error;
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exit(1);
    }
  }

  // #593: a read-only view says so before the command's own output; an answer that came from an older schema must never
  // look like a complete one.
  if (!warnedStale && db?.pendingMigration !== undefined) { warnedStale = true; warnStaleSchema(process.stderr); }
  return db;
}

/**
 * #593: which verbs may open a store whose schema is older than this code. Only reads, and only ones whose answer is
 * useful in exactly that state — the gate used to refuse them while the migration requires `daemon stop` first, a loop
 * with no exit. A verb that writes anything stays on the blocking path; `admin migrate` is the documented way forward
 * and is handled before this function, so it is never in this list.
 */
function isReadOnlyVerb(currentVerb, currentArgs) {
  if (['stats', 'export', 'list', 'show'].includes(currentVerb)) return true;
  // `--embedding-circuit open|close` writes config_kv: on an older store it takes the blocking path like any write.
  if (currentVerb === 'admin' && currentArgs[0] === 'diagnose' && circuitVerbFromArgv(currentArgs) !== 'status') return false;
  if (currentVerb === 'admin' && ['diagnose', 'recall-report'].includes(currentArgs[0])) return true;
  if (currentVerb === 'admin' && currentArgs[0] === 'daemon' && currentArgs[1] === 'status') return true;
  return false;
}

/** The banner `getDb` promises when it opened a stale store read-only (#593). Never silent: a read-only view says so. */
function warnStaleSchema(stream = process.stdout) {
  if (db?.pendingMigration === undefined) return;
  const { version, target } = db.pendingMigration;
  stream.write(`ccmem: schema ${version}, code expects ${target} — read-only view; ${MIGRATION_REMEDY}\n`);
}

function printHelp() {
  process.stdout.write(
    'Usage: ccmem <command> [options]\n\n' +
    'Commands:\n' +
    '  save <content> [--global] [--expires <date|+Nd>] [--replaces <id>]   a near-duplicate is saved and named on stderr\n' +
    '  list [query] [--limit N] [--offset N] [--json] [--scope project|global|all] [--quarantined] [--never-injected] [--days N] [--score]\n' +
    '  show <id>\n' +
    '  forget <id>             archive a memory: never retrieved or injected again; audited\n' +
    '  revert <id>             undo a current weekly synthesis merge and restore its source memories\n' +
    '  pin <id> [--remove]     pin a memory so decay never takes it\n' +
    '  export --json [--scope all|global|project]\n' +
    '  export --json --current-for-run   current project and global memories as of one read\n' +
    '  eval replay --bundle <synthetic-json> --json   isolated, offline lexical replay\n' +
    '  eval build|replay|judge|report --name <bundle> ...   private corpus (scripts/analysis/eval-corpus.mjs)\n' +
    '  import <file>\n' +
    '  orca-correction <upsert|withdraw>   (JSON on stdin; cwd = the target repository)\n' +
    '  orca-outcome <upsert|list>   (upsert: JSON on stdin, cwd = the target repository; list [--project KEY] [--since DATE] [--json])\n' +
    '  mode [active|shadow|off]\n' +
    '  audit show <id> [--json]\n' +
    '  admin daemon <status [--json]|start|stop|restart|install|uninstall|rotate-log [--keep-bytes N]>\n' +
    '  admin migrate [--dry-run [--json]]   back up and upgrade an existing database (--dry-run: what it would do, writing nothing)\n' +
    `  ${REPAIR_USAGE.slice('ccmem '.length)}\n` +
    `  ${TASKS_PRUNE_USAGE.slice('ccmem '.length)}   (default: dry-run)\n` +
    '  admin cron <list|run>\n' +
    '             list [--issues] [--history N --task <type>] [--verbose]\n' +
    '             run <type> [--session <id>]   (summarize_pending needs the session)\n' +
    '  admin llm <status|use <claude|codex|omp>|order <a,b,c>|approve [--yes]|reject>\n' +
    '  admin semantic <on|off|status> [--provider <transformers-local|openai|jina|ollama>]\n' +
    '  admin retrieval-check [--corpus <path>] [--k 1,3,5]\n' +
    `  ${RECALL_REPORT_USAGE.slice('ccmem '.length)}   injected vs referenced per memory (#570; read-only)\n` +
    `  ${DB_STATS_USAGE.slice('ccmem '.length)}   rows and size per table, file and WAL size, adjacent backups (#507 #662; read-only)\n` +
    `  ${RELEASE_USAGE.slice('ccmem '.length)}   snapshot the runnable tree for rollback; list/show with --verify\n` +
    '  admin store backup      VACUUM INTO global.db.bak.<ms> beside the store (never overwrites)\n' +
    '  admin diagnose [--json] [--retrieval] [--embedding-circuit <open|close|status>] [--migrations|--key|--sessions|--security|--tuning|--metrics|--synthesis|--restart-history|--injections|--context-history|--feedback|--cost|--config] [--session ID] [--hash HASH] [--days N]\n' +
    '  admin alias <old-project-key> <new-project-key>\n' +
    '  stats [--json|--buckets]\n' +
    '  promote <id> [--global]\n' +
    '  resurrect [--quarantined|--alerts|--revalidation|--contradictions|--promote-candidates] [--all]\n' +
    '  install                 move every installed place that loads ccmem code onto <data root>/current (runs the installs below that are needed)\n' +
    '  install claude [--bin-link <path>]  link the Claude plugin and the ccmem CLI to <data root>/current\n' +
    '  install <codex|omp|pi>  add the ccmem hooks (codex) or extension (omp, pi) to the agent (backs up, shows the diff)\n' +
    '  uninstall <codex|omp|pi> remove exactly what install added\n' +
    '  (every install routes through <data root>/current; `admin release use|rollback` switch only that link)\n' +
    '\nSomething not working? Run `ccmem admin diagnose` first: it checks the database, the daemon, the agent installs and hook coverage.\n'
  );
}

if (!verb || verb === '--help' || verb === '-h' || verb === 'help') {
  printHelp();
  process.exit(0);
}

// #697 E1: the private-corpus commands are eval-corpus.mjs itself (one implementation); `replay --bundle` stays the
// synthetic fixture replay.
if (verb === 'eval' && (['build', 'judge', 'report'].includes(args[0]) || (args[0] === 'replay' && args.includes('--name')))) {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const corpus = fileURLToPath(new URL('./analysis/eval-corpus.mjs', import.meta.url));
  const run = spawnSync(process.execPath, ['--no-warnings', '--experimental-sqlite', corpus, ...args], { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}

if (verb === 'eval') {
  const { runFixtureReplay } = await import('./analysis/lexical-fixture.mjs');
  process.exitCode = await runFixtureReplay(args);
  // Flush even when the JSON report is larger than a downstream pipe buffer.
  await new Promise(resolve => process.stdout.write('', resolve));
  process.exit(process.exitCode);
}

const MIGRATE_USAGE = 'Usage: ccmem admin migrate [--dry-run [--json]]\n';

if (verb === 'admin' && args[0] === 'migrate') {
  const flags = args.slice(1);
  const help = flags.length === 1 && ['--help', '-h'].includes(flags[0]);
  const dryRun = flags[0] === '--dry-run' && (flags.length === 1 || (flags.length === 2 && flags[1] === '--json'));
  if (help || (flags.length > 0 && !dryRun)) {
    (help ? process.stdout : process.stderr).write(MIGRATE_USAGE);
    process.exit(help ? 0 : 64);
  }
  if (dryRun) {
    // #754: the plan `admin migrate` and the daemon act on (`pendingMigrations`, a read-only connection), printed, and
    // nothing written: no backup, no marker, no journal-mode change.
    const plan = pendingMigrations();
    const dbPath = getDbPath();
    const preview = plan === null
      ? { from: null, to: latestMigrationVersion(), pending: [], backup: false }
      : { from: plan.from, to: plan.to, pending: plan.pending, backup: plan.pending.length > 0 && plan.populated };
    if (flags[1] === '--json') {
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
    process.exit(0);
  }
  // Spec 2026-12-20-daemon-applies-migrations §3.7: a daemon that is migrating the store right now is named, not met
  // as SQLITE_BUSY after the busy timeout; a successful run clears a daemon's failed record (§3.3).
  const { clearMigrationMarker, liveRunningMigration, readMigrationMarker } = await import('./daemon/migration-marker.mjs');
  const migrating = liveRunningMigration(readMigrationMarker());
  if (migrating) {
    process.stderr.write(`ccmem: the daemon (pid ${migrating.pid}) is migrating the store (${migrating.from} → ${migrating.to}) since ${new Date(migrating.started_at).toISOString()}; \`ccmem admin daemon status\` shows when it is done\n`);
    process.exit(1);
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
    process.stderr.write(`ccmem: ${error.message}\n`);
    process.exit(1);
  }
  process.exit(0);
}

function repairReadout(report) {
  const lines = [`ccmem repair-legacy-schema ${report.status} (${report.phase ?? 'preflight'})`];
  if (report.transaction) lines.push(`Transaction: ${report.transaction}`);
  if (report.transaction === 'committed' && report.status === 'failed') lines.push('The repair committed before cleanup failed.');
  if (report.transaction === 'indeterminate') lines.push('Keep clients stopped and perform offline readback before deciding on recovery.');
  if (report.path) lines.push(`Store: ${report.path}`, `Schema version: ${report.version}, expected ${report.expectedVersion}`);
  for (const table of ['memory_feedback', 'tasks']) {
    const verdict = report[`${table}_schema`];
    if (verdict) lines.push(`${table}: ${verdict.status} (${verdict.message})`);
  }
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

if (verb === 'admin' && args[0] === 'repair-legacy-schema') {
  const flags = args.slice(1);
  let exitCode = 0;
  let report;
  let options;
  try {
    options = parseRepairLegacySchemaArgs(flags);
    if (options.help) {
      process.stdout.write(`Usage: ${REPAIR_USAGE}\nPreview is the default. Stop the daemon, disable automatic restarts and drain database clients before apply.\n`);
      process.exit(0);
    }
    const dbPath = getDbPath();
    if (options.apply) {
      const noticeFd = (options.json ? process.stderr : process.stdout).fd;
      ({ exitCode, report } = applyLegacySchemaRepair({
        dbPath, ...options,
        onVerifiedBackup({ path, sha256 }) { writeFileSync(noticeFd, `Verified backup ${path} SHA-256 ${sha256}\n`); }
      }));
    } else {
      report = previewLegacySchemaRepair({ dbPath, tables: options.tables });
    }
  } catch (error) {
    exitCode = error.exitCode ?? 1;
    const errcode = error.errcode ?? error.cause?.errcode;
    report = {
      status: exitCode === 64 ? 'invalid_arguments' : 'failed', phase: exitCode === 64 ? 'usage' : 'preflight',
      ...error.report, error: error.message, ...(errcode !== undefined && { errcode })
    };
  }
  const json = options?.json ?? flags.includes('--json');
  const stream = json || exitCode === 0 ? process.stdout : process.stderr;
  const output = json ? `${JSON.stringify(report)}\n` : repairReadout(report) + (exitCode === 64 ? `Usage: ${REPAIR_USAGE}\n` : '');
  await new Promise((resolve) => stream.write(output, resolve));
  process.exit(exitCode);
}

if (verb === 'admin' && args[0] === 'daemon' && args[1] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'diagnose' && args[1] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'alias' && args[1] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'semantic' && args[1] === '--help') {
  printHelp();
  process.exit(0);
}

// Tester #447 defect 5 / #435: `admin cron issues` and `admin semantic off --help`
// used to fall through to the dispatch chain and either do nothing (exit 0) or really
// run the verb the person asked about. Any subcommand word that is neither a known
// verb nor `--help` is an input error, and the usage line says what is accepted.
if (verb === 'admin' && args[0] === 'cron' && args[1] != null && args[1] !== '--help') {
  const sub = args[1];
  if (sub !== 'list' && sub !== 'run') {
    process.stderr.write(`ccmem: unknown admin cron subcommand: ${sub}\n`);
    process.stderr.write('usage: ccmem admin cron <list|run> [--issues] [--history N --task <type>] [--verbose] [--session <id>]\n');
    process.exit(64);
  }
}

if (verb === 'admin' && args[0] === 'cron' && args[1] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'semantic' && args[1] != null && args[1] !== '--help') {
  const sub = args[1];
  if (sub !== 'on' && sub !== 'off' && sub !== 'status') {
    process.stderr.write(`ccmem: unknown admin semantic subcommand: ${sub}\n`);
    process.stderr.write('usage: ccmem admin semantic <on|off|status> [--provider <transformers-local|openai|jina|ollama>]\n');
    process.exit(64);
  }
  // `on --help` names what `on` takes and runs nothing (#435: a help flag used to
  // enable the provider).
  if (args.slice(2).includes('--help')) {
    process.stdout.write(
      sub === 'on'
        ? 'usage: ccmem admin semantic on [--provider <transformers-local|openai|jina|ollama>]\n  turns embeddings on for the provider named or configured\n'
        : sub === 'off'
          ? 'usage: ccmem admin semantic off\n  turns embeddings off; vectors are kept for a later on\n'
          : 'usage: ccmem admin semantic status\n  reports the provider, model, dimensions and backfill progress\n'
    );
    process.exit(0);
  }
}

if (verb === 'list' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'show' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'export' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'import' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

// Orca probes `ccmem orca-outcome --help` to tell a supporting binary from an
// old one (spec §3.2), so this must exit 0 rather than fall through to an
// unknown subcommand.
if (verb === 'orca-outcome' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'orca-outcome' && args[0] == null) {
  printHelp();
  process.exit(64);
}

if (verb === 'save' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'mode' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'stats' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'resurrect' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'promote' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'audit' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'cron' && args[1] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === '--help') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] == null) {
  printHelp();
  process.exit(0);
}

const ADMIN_VERBS = ['daemon', 'migrate', 'repair-legacy-schema', 'tasks-prune', 'cron', 'llm', 'semantic', 'retrieval-check', 'recall-report', 'db-stats', 'diagnose', 'alias', 'release', 'store'];
if (verb === 'admin' && !ADMIN_VERBS.includes(args[0])) {
  process.stderr.write(`ccmem: unknown admin verb: ${args[0]}\n`);
  process.stderr.write(`usage: ccmem admin <${ADMIN_VERBS.join('|')}>\n`);
  process.exit(64);
}

if (verb === 'audit' && args[0] == null) {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'daemon' && args[1] == null) {
  printHelp();
  process.exit(0);
}

// #525: an unknown verb reached cmdAdminDaemon's throw and printed a Node stack trace; it is an input error.
const DAEMON_VERBS = ['status', 'start', 'stop', 'restart', 'install', 'uninstall', 'rotate-log'];
if (verb === 'admin' && args[0] === 'daemon' && args[1] != null && args[1] !== '--help' && args[1] !== '-h' && !DAEMON_VERBS.includes(args[1])) {
  process.stderr.write(`ccmem: unknown admin daemon verb: ${args[1]}\n`);
  process.stderr.write(`usage: ccmem admin daemon <${DAEMON_VERBS.join('|')}>\n`);
  process.exit(64);
}
// #525: an argument a known daemon verb does not take (`status bogus`) was ignored and the verb ran with exit 0.
// status takes --json, rotate-log takes --keep-bytes <N>; the others take nothing.
// A help flag is left to the #615 handler (usage, runs nothing).
if (verb === 'admin' && args[0] === 'daemon' && DAEMON_VERBS.includes(args[1]) && !args.some((arg) => arg === '--help' || arg === '-h')) {
  const rest = args.slice(2);
  const accepted = args[1] === 'status' ? rest.every((arg) => arg === '--json')
    : args[1] === 'rotate-log' ? rest.length === 0 || (rest.length === 2 && rest[0] === '--keep-bytes')
      : rest.length === 0;
  if (!accepted) {
    process.stderr.write(`ccmem: admin daemon ${args[1]} does not take: ${rest.join(' ')}\n`);
    process.stderr.write('usage: ccmem admin daemon <status [--json]|start|stop|restart|install|uninstall|rotate-log [--keep-bytes N]>\n');
    process.exit(64);
  }
}

if (verb === 'admin' && args[0] === 'release' && (args[1] == null || args[1] === '--help' || args[1] === '-h')) {
  process.stdout.write(`usage: ${RELEASE_USAGE}\n`);
  process.exit(0);
}
if (verb === 'admin' && args[0] === 'store' && args[1] !== 'backup') {
  process.stderr.write(`ccmem: unknown admin store verb: ${args[1] ?? '(none)'}\nusage: ccmem admin store backup\n`);
  process.exit(64);
}

if (verb === 'admin' && args[0] === 'cron' && args[1] == null) {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'llm' && (
  !['status', 'use', 'order', 'approve', 'reject'].includes(args[1])
  || ((args[1] === 'use' || args[1] === 'order') && args[2] == null)
)) {
  printHelp();
  process.exit(args[1] == null || args[1] === '--help' ? 0 : 64);
}

if (verb === 'admin' && args[0] === 'semantic' && args[1] == null) {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'alias' && (args[1] == null || args[2] == null)) {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'diagnose' && args[1] === '--') {
  printHelp();
  process.exit(0);
}

if (verb === 'show' && args.find((arg) => !arg.startsWith('--')) == null) {
  printHelp();
  process.exit(0);
}

if ((verb === 'forget' || verb === 'pin' || verb === 'revert') && args.find((arg) => !arg.startsWith('--')) == null) {
  printHelp();
  process.exit(0);
}

if (verb === 'promote' && args.find((arg) => !arg.startsWith('--')) == null) {
  printHelp();
  process.exit(0);
}

if (['show', 'forget', 'pin', 'promote', 'revert'].includes(verb)) {
  const rawId = args.find((arg) => !arg.startsWith('--'));
  if (parseMemoryId(rawId) == null) {
    process.stderr.write(`ccmem: invalid memory id '${rawId}' (expected 123 or m123)\n`);
    process.exit(64);
  }
}

// Tester #615: `ccmem install pi --help` installed the extension, and `admin daemon stop --help` ran the stop -- only
// some verbs had a help special case, and the rest ran with the flag ignored. Reading help must never write: a help flag
// anywhere after the verb prints the usage and runs nothing. Verbs with their own help text answered above.
if (args.includes('--help') || args.includes('-h')) {
  printHelp();
  process.exit(0);
}

// Agents the install/uninstall verbs know; each has its own installer module.
const INSTALL_TARGETS = ['claude', 'codex', 'omp', 'pi'];

if ((verb === 'install' || verb === 'uninstall') && !(verb === 'install' && args.length === 0) && (!INSTALL_TARGETS.includes(args[0]) || (verb === 'uninstall' && args[0] === 'claude'))) {
  printHelp();
  process.exit(64);
}

if (verb === 'unknown') {
  printHelp();
  process.exit(0);
}

if (verb === 'admin' && args[0] === 'diagnose' && args[1] == null) {
  // handled below with defaults, keep DB lazy until command path.
}

if (verb === 'list' && args[0] == null) {
  // handled below with defaults, keep DB lazy until command path.
}

if (verb === 'stats' && args[0] == null) {
  // handled below with defaults, keep DB lazy until command path.
}

if (verb === 'mode' && args[0] == null) {
  // handled below with defaults, keep DB lazy until command path.
}

// #570: bare `resurrect` ran the grey-zone mode, which is gone; name the remaining modes and exit 64 before any DB open.
if (verb === 'resurrect' && !RESURRECT_MODES.some((mode) => args.includes(mode))) {
  process.stderr.write(`${resurrectModeRequired().message}\n`);
  process.exit(64);
}

if (verb === 'save' && args[0] != null) {
  // handled below.
}

if (verb === 'admin' && args[0] === 'daemon' && args[1] != null) {
  // handled below.
}

if (verb === 'admin' && args[0] === 'cron' && args[1] != null) {
  // handled below.
}

if (verb === 'audit' && args[0] === 'show' && args[1] != null) {
  // handled below.
}

if (verb === 'show' && args.find((arg) => !arg.startsWith('--')) != null) {
  // handled below.
}

if (verb === 'promote' && args.find((arg) => !arg.startsWith('--')) != null) {
  // handled below.
}

if (verb === 'admin' && args[0] === 'diagnose') {
  // handled below.
}

if (!['save', 'list', 'show', 'forget', 'pin', 'revert', 'export', 'import', 'orca-correction', 'orca-outcome', 'mode', 'audit', 'admin', 'stats', 'promote', 'resurrect', 'install', 'uninstall'].includes(verb)) {
  printHelp();
  process.exit(64);
}

function openExistingReader() {
  const dbPath = getDbPath();
  if (!existsSync(dbPath)) return null;
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    reader.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};`);
    return reader;
  } catch (error) {
    reader.close();
    throw error;
  }
}

function getExistingReadDb() {
  db = openExistingReader();
  if (db) {
    const version = getSchemaVersion(db);
    const target = latestMigrationVersion();
    if (version > 0 && version < target) {
      db.pendingMigration = { version, target };
      warnStaleSchema(process.stderr);
    }
  }
  return db;
}

const closeDb = () => db?.close();

const RELEASE_OPTIONS = {
  build: { label: { type: 'string' } },
  list: { json: { type: 'boolean' } },
  show: { json: { type: 'boolean' }, verify: { type: 'boolean' } },
  status: { json: { type: 'boolean' } },
  use: { restart: { type: 'boolean' } },
  rollback: { restart: { type: 'boolean' } }
};

function parseReleaseIntent(sub, argv) {
  if (!Object.hasOwn(RELEASE_OPTIONS, sub)) throw new CliUsageError(`unknown admin release verb: ${sub}`);
  const needsId = sub === 'show' || sub === 'use';
  const { values, positionals: [id] } = parseIntent(`release ${sub}`, argv, RELEASE_OPTIONS[sub], needsId ? 1 : 0);
  if (needsId && !isCanonicalReleaseId(id)) throw new CliUsageError(`release ${sub} requires a valid release id`);
  if (values.label !== undefined && !values.label.trim()) throw new CliUsageError('release build --label requires a non-empty value');
  return { ...values, id };
}

function getOptionValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] ?? null : null;
}

/**
 * #568: read a `--expires` value as epoch ms, or null when it is neither an ISO 8601 date nor `+<n>[d|h|m]` (relative to
 * `now`). Relative units are days, hours, minutes; the result must be a positive integer.
 */
function parseExpiry(raw, now) {
  const text = String(raw).trim();
  const relative = /^\+(\d+)([dhm])$/i.exec(text);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    const step = unit === 'd' ? 86400000 : unit === 'h' ? 3600000 : 60000;
    const at = now + amount * step;
    return amount > 0 && Number.isSafeInteger(at) ? at : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function positionalArgs(optionFlagsWithValue = []) {
  const skip = new Set();
  for (const flag of optionFlagsWithValue) {
    const idx = args.indexOf(flag);
    if (idx >= 0) {
      skip.add(idx + 1);
    }
  }

  return args.filter((arg, idx) => !arg.startsWith('--') && !skip.has(idx));
}

/** The read-contract columns of one memory, without the embedding and internal bookkeeping `SELECT *` carries. */
function pickReadRow(row) {
  return {
    id: row.id,
    scope: row.scope,
    project_key: row.project_key,
    type: row.type,
    content: row.content,
    pinned: row.pinned,
    source: row.source,
    trust_score: row.trust_score,
    tags: row.tags,
    created_at: row.created_at,
    updated_at: row.updated_at,
    score: null
  };
}

function createStdinLineReader() {
  let lines = null;
  let index = 0;

  return () => {
    if (!lines) {
      lines = readFileSync(0, 'utf8').split(/\r?\n/);
    }

    return (lines[index++] ?? '').trim();
  };
}

function formatAgeDays(ts) {
  if (!ts) {
    return 'unknown';
  }

  const days = Math.max(0, Math.floor((Date.now() - ts) / 86400000));
  return `${days}d ago`;
}

function formatSettingValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return String(value);
  }

  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

function formatMinutes(ms) {
  return (Number(ms ?? 0) / 60000).toFixed(1).replace(/\.0$/, '.0');
}

function formatLocalTimestamp(ts) {
  if (!ts) {
    return 'unknown';
  }

  const date = new Date(ts);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const sec = String(date.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
}

function formatDurationSeconds(startedAt, completedAt) {
  if (!startedAt || !completedAt || completedAt < startedAt) {
    return 'unknown';
  }

  return String(Math.round((completedAt - startedAt) / 1000));
}

// The intake gate's rejections are auditable but nobody was looking at them.
// Printed before the insufficient-data bail so the rate is visible on a young
// store too — that is when a badly-tuned regex does the most damage.
function printQualityGateRejects(rejects) {
  if (!rejects) {
    return;
  }

  process.stdout.write(`Quality gate rejections (last ${rejects.window_days} days): ${rejects.total}\n`);
  for (const row of rejects.by_reason) {
    process.stdout.write(`  ${String(row.reason).padEnd(24)} ${row.count}\n`);
  }
  if (rejects.total > 0) {
    process.stdout.write('  (use /ccmem:audit to read the 80-char excerpt on each quality_gate_reject row\n');
    process.stdout.write('   and judge whether these were genuine noise or legitimate constraint memories)\n');
  }
  process.stdout.write('\n');
}

function printTuning(result) {
  const tuning = result.tuning;

  printQualityGateRejects(tuning.quality_gate_rejects);

  if (tuning.insufficient) {
    process.stdout.write(`ccmem: insufficient data (have ${tuning.days_available} days, need >=${tuning.min_days})\n`);
    return;
  }

  process.stdout.write(`Tuning suggestions (based on last 30 days, ${tuning.days_available} days of data)\n\n`);

  for (const suggestion of tuning.suggestions) {
    const suffix = suggestion.action === 'keep' ? ' (keep)' : '';
    process.stdout.write(
      `  ${suggestion.key.padEnd(44)} current: ${formatSettingValue(suggestion.current)}  suggest: ${formatSettingValue(suggestion.suggest)}${suffix}\n`
    );
    process.stdout.write(`    rationale: ${suggestion.rationale}\n`);
    process.stdout.write(`    impact:    ${suggestion.impact}\n\n`);
  }

  if (tuning.audit_id != null) {
    process.stdout.write(`(use /ccmem:audit show ${tuning.audit_id} for full signal breakdown)\n`);
  }
}

function printRetrieval(result) {
  const retrieval = result.retrieval;
  process.stdout.write(`Embedding: ${retrieval.embedding_enabled ? 'enabled' : 'disabled'} (${retrieval.embedding_provider})\n`);
  process.stdout.write(`    stale vectors:          ${retrieval.stale_vectors} (signature mismatch — will be re-embedded by vec_backfill)\n`);
  process.stdout.write(`Circuit: ${retrieval.circuit}`);
  if (retrieval.circuit_open_until != null) {
    process.stdout.write(` until ${formatLocalTimestamp(retrieval.circuit_open_until)}`);
  }
  process.stdout.write('\n');
  // #583 / #584: make the two facts readable — how much the lexical channel actually contributed,
  // and what the candidate denominator is. Pure lines live in retrievalReadouts so the wording is
  // one place and the test pins it.
  if (retrieval.lexical) {
    process.stdout.write(`${lexicalLine(retrieval.lexical, retrieval.lexical.weight, retrieval.lexical.fts_mode)}\n`);
  }
  if (retrieval.candidate_ratio) {
    process.stdout.write(`${candidateLine(retrieval.candidate_ratio)}\n`);
  }
  if (retrieval.shadow_or) {
    process.stdout.write(`${shadowOrLine(retrieval.shadow_or)}\n`);
  }
  if (retrieval.benchmark) {
    process.stdout.write(`Benchmark: recall@3=${retrieval.benchmark.recall_at_3 ?? 'n/a'} total=${retrieval.benchmark.total} last run=${formatLocalTimestamp(retrieval.benchmark.run_at ?? retrieval.benchmark.ts)}\n`);
  }
}

function printCircuitStatus(result) {
  process.stdout.write(`Circuit: ${result.embedding_circuit.status}`);
  if (result.embedding_circuit.open_until != null) {
    process.stdout.write(` until ${formatLocalTimestamp(result.embedding_circuit.open_until)}`);
  }
  process.stdout.write('\n');
}

function isCircuitVerb(value) {
  return value === 'open' || value === 'close' || value === 'status';
}

function circuitVerbFromArgv(argv) {
  const idx = argv.indexOf('--embedding-circuit');
  if (idx >= 0 && isCircuitVerb(argv[idx + 1])) {
    return argv[idx + 1];
  }
  return 'status';
}

function printConfigSummary(result) {
  const nonDefaultCount = result.config.non_default_keys.length;
  const unknownCount = result.config.unknown_keys.length;
  process.stdout.write(
    `ccmem: config ${nonDefaultCount} non-default ${nonDefaultCount === 1 ? 'key' : 'keys'}, ` +
    `${unknownCount} unknown ${unknownCount === 1 ? 'key' : 'keys'}\n`
  );
}

function printMetrics(result) {
  const metrics = result.metrics;

  if (metrics.no_data) {
    process.stdout.write(`ccmem: no metrics data in last ${metrics.days} days\n`);
    return;
  }

  const hooks = [
    ['SessionStart', metrics.hooks.session_start],
    ['UserPromptSubmit', metrics.hooks.prompt_submit],
    ['Stop', metrics.hooks.stop]
  ];

  process.stdout.write(`Metrics (last ${metrics.days} days)\n\n`);
  process.stdout.write('  Hook latency (ms, p50 / p95)\n');
  for (const [label, hook] of hooks) {
    process.stdout.write(
      `    ${label.padEnd(16)} ${String(hook.p50 ?? '-').padStart(3)} / ${String(hook.p95 ?? '-').padEnd(4)}  (budget: ${hook.budget.p50}/${hook.budget.p95})  ${hook.status}\n`
    );
    if (hook.trend) {
      const delta = hook.trend.delta_ms >= 0 ? `+${hook.trend.delta_ms}` : `${hook.trend.delta_ms}`;
      process.stdout.write(
        `                                                  ${hook.trend.arrow} trend: ${delta}ms vs prior ${hook.trend.compare_days}d\n`
      );
    }
  }

  process.stdout.write('\n  LLM calls\n');
  process.stdout.write(`    total:        ${metrics.llm.total}        (avg ${metrics.llm.avg_per_day}/day)\n`);
  process.stdout.write(`    duration:     ${formatMinutes(metrics.llm.duration_ms)} min total (avg ${metrics.llm.avg_duration_s}s/call)\n`);
  process.stdout.write(
    `    failures:     ${metrics.llm.failures}         (${metrics.llm.total ? ((metrics.llm.failures / metrics.llm.total) * 100).toFixed(1) : '0.0'}%)\n`
  );
  process.stdout.write(`    dead-letters: ${metrics.llm.dead_letters}         ${metrics.llm.dead_letters > 0 ? 'WARN' : 'OK'}\n`);

  process.stdout.write('\n  Pool flow\n');
  process.stdout.write(`    Tier 1.5 clusters quarantined: ${metrics.flow.tier15_clusters}\n`);
  process.stdout.write(`    security_audit quarantined:    ${metrics.flow.security_quarantined}\n`);
  process.stdout.write(
    `    revalidation quarantined:      ${metrics.flow.revalidation_quarantined}   flagged: ${metrics.flow.revalidation_flagged}\n`
  );
  process.stdout.write(
    `    cross-scope alerts emitted:    ${metrics.flow.cross_scope_alerts_emitted}   acknowledged: ${metrics.flow.cross_scope_alerts_acknowledged}\n`
  );
  process.stdout.write(
    `    contradictions detected:       ${metrics.flow.contradictions_detected}\n`
  );

  process.stdout.write('\n  Embedding\n');
  process.stdout.write(`    embedded: ${metrics.embedding.embedded}\n`);
  process.stdout.write(`    pending:  ${metrics.embedding.pending}\n`);
  process.stdout.write(`    rate:     ${Math.round(metrics.embedding.avg_rate_per_day)}/day avg\n`);

  process.stdout.write(`\n  Memory pool (end of ${metrics.memory_pool.day_key})\n`);
  process.stdout.write(
    `    active: ${metrics.memory_pool.active}  probation: ${metrics.memory_pool.probation}  quarantine: ${metrics.memory_pool.quarantine}  archived: ${metrics.memory_pool.archived}\n`
  );
}

// #625: the node an install writes into the agent's hooks; an unversioned one when there is one, so an nvm upgrade
// does not strand them. Printed, so the person sees which node their hooks will run.
function installNodePath() {
  const node = resolveHookNodePath({ fallbacks: loadConfig().daemon?.platform_install_fallback_node_paths ?? [] });
  process.stdout.write(`ccmem: the hooks will run ${node}\n`);
  return node;
}

// Handoff §1.B: `ccmem admin daemon status | head -1` died with an unhandled EPIPE stack once head had its line and closed
// the pipe. A reader that stops reading is a normal end of output, not a failure: the rest of stdout is dropped and the
// verb finishes with its own status, so whatever it was doing to the database is not cut off halfway. Any other stdout
// error still fails as before.
process.stdout.on('error', (error) => {
  if (error?.code === 'EPIPE') return;
  throw error;
});

// #686: installs name <dataRoot>/current, never this checkout's path, so a release switch never rewrites them.
function installRoot() {
  const ensured = ensureCurrentLink();
  process.stdout.write(`ccmem: code route ${ensured.link} -> ${ensured.target}${ensured.created ? ' (created)' : ''}\n`);
  return ensured.link;
}

try {
  if (verb === 'install' && args.length === 0) {
    // #686: one command for every place that loads ccmem code outside `current`. Each install runs as its own CLI call,
    // so its checks, backups and messages are exactly those of `ccmem install <target>`. `current` is the one shared
    // precondition, so it is ensured once here and its failure stops everything; the places are independent, so a
    // failing install no longer hides the others (spec 2026-12-21 D4, S7).
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    ensureCurrentLink();
    const planned = installTargets(readSurfaces());
    if (planned.length === 0) {
      process.stdout.write('ccmem: every installed place already loads ccmem through current; nothing to do\n');
    }
    const failed = [];
    for (const { argv } of planned) {
      process.stdout.write(`ccmem install: ccmem ${argv.join(' ')}\n`);
      const run = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...argv], { stdio: 'inherit' });
      if (run.status !== 0) failed.push({ argv, status: run.status ?? run.signal });
    }
    if (failed.length) {
      process.stderr.write(`ccmem install: failed: ${failed.map(({ argv, status }) => `ccmem ${argv.join(' ')} (exit ${status})`).join(', ')}${failed.length < planned.length ? '; the others ran' : ''}\n`);
      process.exitCode = typeof failed[0].status === 'number' && failed[0].status !== 0 ? failed[0].status : 1;
    }
  } else if (verb === 'install' && args[0] === 'claude') {
    const extra = args.slice(1).filter((arg, i, all) => !(arg === '--bin-link' || all[i - 1] === '--bin-link'));
    const binLink = getOptionValue('--bin-link');
    if (extra.length || (args.includes('--bin-link') && !binLink)) {
      process.stderr.write('usage: ccmem install claude [--bin-link <path>]\n');
      process.exit(64);
    }
    try {
      const result = installClaude(binLink ? { binLink: path.resolve(binLink) } : {});
      process.stdout.write(`ccmem: code route ${result.current.link} -> ${result.current.target}${result.current.created ? ' (created)' : ''}\n`);
      for (const link of result.links) {
        if (link.error) {
          process.stderr.write(`ccmem: ${link.name} ${link.path}: ${link.error}\n`);
          process.exitCode = 1;
        } else {
          process.stdout.write(`ccmem: ${link.name} ${link.path} -> ${link.follows ? `${link.follows} (unchanged; its launcher follows current)` : `${link.target}${link.changed ? '' : ' (unchanged)'}`}\n`);
        }
      }
      for (const fix of result.marketplace) {
        process.stdout.write(`ccmem: removed ${fix.removed.join(', ')} from ${fix.file} (its directory ${fix.dir} is gone); the previous file is backed up at ${fix.backup}\n`);
      }
      process.stdout.write('Claude Code picks the plugin up in new sessions.\n');
    } catch (error) {
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exitCode = 1;
    }
  } else if (verb === 'install' && args[0] === 'codex') {
    let result;
    try {
      result = installCodex({ codexHome: getCodexHome(), dataRoot: getDataRoot(), repoRoot: installRoot(), execPath: installNodePath() });
    } catch (error) {
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exitCode = 1;
    }
    if (result) {
      const target = `${getCodexHome()}/hooks.json`;
      if (result.changed) {
        process.stdout.write(`ccmem: added the ccmem hooks to ${target}\n`);
        if (result.backup) {
          process.stdout.write(`ccmem: the previous file is backed up at ${result.backup}\n`);
        }
        process.stdout.write(`\n${result.diff}\n`);
      } else {
        process.stdout.write(`ccmem: the ccmem hooks are already in ${target}; nothing changed\n`);
      }
      process.stdout.write('Codex hooks run only after you trust them: open codex and run /hooks to approve the three ccmem hooks.\n');
      process.stdout.write('Until you do, non-interactive `codex exec` skips them silently: /hooks is the only way to approve, so do it once in an interactive Codex session.\n');
      process.stdout.write(`Codex tracks their approval under these keys (any change to a hook needs a new approval):\n${result.hookKeys.map((key) => `  ${key}\n`).join('')}`);
    }
  } else if (verb === 'uninstall' && args[0] === 'codex') {
    let result;
    try {
      result = uninstallCodex({ codexHome: getCodexHome(), dataRoot: getDataRoot() });
    } catch (error) {
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exitCode = 1;
    }
    if (result) {
      const target = `${getCodexHome()}/hooks.json`;
      if (!result.changed) {
        process.stdout.write('ccmem: no ccmem hooks to remove from Codex\n');
      } else if (result.restored) {
        if (result.damagedBackup) {
          process.stdout.write(`ccmem: ${target} did not parse (likely a failed ccmem write); its damaged bytes are saved at ${result.damagedBackup}\n`);
        }
        process.stdout.write(`ccmem: ${target} is back to what it was before install\n`);
      } else {
        process.stdout.write(`ccmem: removed ${result.removed} of ${result.total} ccmem hooks from ${target} and kept the edits made since install\n`);
        if (result.missing.length > 0) {
          process.stdout.write(`ccmem: not found (changed by hand?), left as they are: ${result.missing.join(', ')}\n`);
        }
        process.stdout.write(`ccmem: the edited file is backed up at ${result.backup}\n`);
      }
      if (result.changed) {
        process.stdout.write('Codex\'s own approval records for the removed hooks stay in its config.toml; ccmem never edits that file.\n');
      }
    }
  } else if (verb === 'install' && args[0] === 'omp') {
    const agentDir = getOmpAgentDir();
    process.stdout.write(`ccmem: OMP agent directory ${agentDir} (CCMEM_OMP_AGENT_DIR, else OMP's own profile / PI_CODING_AGENT_DIR rules)\n`);
    let result;
    try {
      const conflict = sharedLoaderConflict('omp', agentDir, getDataRoot());
      if (conflict) throw new Error(sharedLoaderMessage(agentDir, conflict));
      result = installOmp({ agentDir, dataRoot: getDataRoot(), repoRoot: installRoot(), execPath: installNodePath() });
    } catch (error) {
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exitCode = 1;
    }
    if (result) {
      const target = `${agentDir}/extensions/ccmem.ts`;
      if (result.changed) {
        process.stdout.write(`ccmem: added the ccmem extension at ${target}\n`);
        if (result.backup) {
          process.stdout.write(`ccmem: the previous file is backed up at ${result.backup}\n`);
        }
        process.stdout.write(`\n${result.diff}\n`);
        process.stdout.write('OMP loads it the next time it starts; ccmem skips subagents and print-mode runs.\n');
      } else {
        process.stdout.write(`ccmem: the ccmem extension is already installed; nothing changed (${target})\n`);
      }
    }
  } else if (verb === 'uninstall' && args[0] === 'omp') {
    const agentDir = getOmpAgentDir();
    let result;
    try {
      result = uninstallOmp({ agentDir, dataRoot: getDataRoot() });
    } catch (error) {
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exitCode = 1;
    }
    if (result) {
      const target = `${agentDir}/extensions/ccmem.ts`;
      if (!result.changed) {
        process.stdout.write('ccmem: no ccmem extension to remove from OMP\n');
      } else {
        if (result.editedBackup) {
          process.stdout.write(`ccmem: ${target} was changed since install; those bytes are saved at ${result.editedBackup}\n`);
        }
        process.stdout.write(`ccmem: removed the ccmem extension; ${target} is back to what it was before install\n`);
      }
    }
  } else if (verb === 'install' && args[0] === 'pi') {
    const agentDir = getPiAgentDir();
    process.stdout.write(`ccmem: pi agent directory ${agentDir} (CCMEM_PI_AGENT_DIR, else PI_CODING_AGENT_DIR, else ~/.pi/agent)\n`);
    let result;
    try {
      const conflict = sharedLoaderConflict('pi', agentDir, getDataRoot());
      if (conflict) throw new Error(sharedLoaderMessage(agentDir, conflict));
      result = installPi({ agentDir, dataRoot: getDataRoot(), repoRoot: installRoot(), execPath: installNodePath() });
    } catch (error) {
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exitCode = 1;
    }
    if (result) {
      const target = `${agentDir}/extensions/ccmem.ts`;
      if (result.changed) {
        process.stdout.write(`ccmem: added the ccmem extension at ${target}\n`);
        if (result.backup) {
          process.stdout.write(`ccmem: the previous file is backed up at ${result.backup}\n`);
        }
        process.stdout.write(`\n${result.diff}\n`);
        process.stdout.write('pi loads it the next time it starts; ccmem skips print- and json-mode runs.\n');
      } else {
        process.stdout.write(`ccmem: the ccmem extension is already installed; nothing changed (${target})\n`);
      }
    }
  } else if (verb === 'uninstall' && args[0] === 'pi') {
    const agentDir = getPiAgentDir();
    let result;
    try {
      result = uninstallPi({ agentDir, dataRoot: getDataRoot() });
    } catch (error) {
      process.stderr.write(`ccmem: ${error.message}\n`);
      process.exitCode = 1;
    }
    if (result) {
      const target = `${agentDir}/extensions/ccmem.ts`;
      if (!result.changed) {
        process.stdout.write('ccmem: no ccmem extension to remove from pi\n');
      } else {
        if (result.editedBackup) {
          process.stdout.write(`ccmem: ${target} was changed since install; those bytes are saved at ${result.editedBackup}\n`);
        }
        process.stdout.write(`ccmem: removed the ccmem extension; ${target} is back to what it was before install\n`);
      }
    }
  } else if (verb === 'save') {
    const { values, positionals } = parseIntent('save', args, {
      global: { type: 'boolean' }, expires: { type: 'string' }, replaces: { type: 'string' }
    }, Infinity);
    const content = positionals.join(' ');
    const scope = values.global ? 'global' : 'project';
    const expiresAt = values.expires === undefined ? null : parseExpiry(values.expires, Date.now());
    const replaces = values.replaces === undefined ? null : parseMemoryId(values.replaces);
    if (values.expires !== undefined && expiresAt === null) {
      throw new CliUsageError(`--expires could not read ${JSON.stringify(values.expires)}; give an ISO 8601 date or +<n>[dhm]`);
    }
    if (values.replaces !== undefined && !(replaces > 0)) {
      throw new CliUsageError(`--replaces wants a positive memory id (123 or m123), got ${JSON.stringify(values.replaces)}`);
    }
    const options = { cwd: process.cwd(), content, scope, expiresAt, replaces };
    let result;
    try {
      assertMemoryContent(content);
      if (replaces !== null) {
        // The effective scope is known after Tier 3. Probe the target without opening a writer or starting maintenance.
        const { row } = prepareMemory({ ...options, embedSync: false });
        const reader = openExistingReader();
        try {
          checkReplacementTarget(reader, replaces, row);
          assertReplacementInjectable(replaces, row);
        } finally {
          reader?.close();
        }
      }
      result = await cmdSave(getDb(), options);
    } catch (error) {
      if (error?.code === 'CCMEM_REPLACES_REFUSED') {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 64;
      } else if (error?.exitCode === 64) {
        throw new CliUsageError(`save: ${error.message.replace(/^ccmem: /, '')}`);
      } else {
        throw error;
      }
    }
    if (result) {
      process.stdout.write(`ccmem: saved memory #${result.id} (${result.scope} ${result.type})\n`);
      if (result.replaced_id !== null) {
        process.stdout.write(`ccmem: m${result.replaced_id} is superseded by m${result.id}\n`);
      }
      // #567: stored anyway (the person asked for it); the stderr line says which memory it nearly repeats.
      if (result.near_duplicate) {
        const { id, metric, score } = result.near_duplicate;
        process.stderr.write(`ccmem: near-duplicate of m${id} (${metric} ${score.toFixed(2)})\n`);
      } else if (result.near_duplicate_warning) {
        process.stderr.write(`ccmem: near-duplicate check failed (${result.near_duplicate_warning})\n`);
      }
    }
  } else if (verb === 'list') {
    const { values: listOpts, positionals } = parseIntent('list', args, {
      limit: { type: 'string' }, days: { type: 'string' }, offset: { type: 'string' }, scope: { type: 'string' },
      score: { type: 'boolean' }, json: { type: 'boolean' }, quarantined: { type: 'boolean' }, 'never-injected': { type: 'boolean' }
    }, Infinity);
    const query = positionals.join(' ') || null;
    const { score: showScore, quarantined, 'never-injected': neverInjected } = listOpts;
    const limit = listOpts.limit === undefined ? 20 : parseInteger(listOpts.limit, '--limit');
    const offset = listOpts.offset === undefined ? 0 : parseInteger(listOpts.offset, '--offset');
    const days = listOpts.days === undefined ? 30 : parseInteger(listOpts.days, '--days', 1);
    const scope = parseScope(listOpts.scope, 'project');
    if (quarantined || neverInjected) {
      if (listOpts.scope !== undefined) throw new CliUsageError('--quarantined and --never-injected do not accept --scope');
      if (listOpts.offset !== undefined) throw new CliUsageError('--quarantined and --never-injected do not accept --offset');
    } else if (query && scope !== 'project') {
      throw new CliUsageError('a list query supports only --scope project');
    }
    if (listOpts.json) {
      if (quarantined || neverInjected) throw new CliUsageError('--json cannot be combined with --quarantined or --never-injected');
      const payload = await cmdListJson(getDb(), { cwd: process.cwd(), limit, offset, query, scope });
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
      const rows = await cmdList(getDb(), { cwd: process.cwd(), limit, offset, scope, quarantined, neverInjected, days, query });
      if (!rows.length) {
        process.stdout.write(
          quarantined
            ? 'ccmem: no quarantined memories\n'
            : neverInjected
              ? 'ccmem: no never-injected memories\n'
              : 'ccmem: no memories\n'
        );
      } else if (quarantined) {
        for (const row of rows) {
          process.stdout.write(
            `[m${row.id}] ${row.type} | ${row.scope} | ${row.source} trust=${Number(row.trust_score ?? 0).toFixed(2)} quarantined=${formatAgeDays(row.quarantined_at)} reason=${row.reason ?? 'unknown'}\n`
          );
        }
      } else {
        for (const row of rows) {
          const scoreSuffix = showScore && row.score
            ? ` | score fused=${Number(row.score.fused ?? 0).toFixed(3)} fts=${Number(row.score.fts ?? 0).toFixed(3)} jaccard=${Number(row.score.jaccard ?? 0).toFixed(3)} semantic=${Number(row.score.semantic ?? 0).toFixed(3)}`
            : '';
          const neverSuffix = neverInjected
            ? ` | trust=${Number(row.trust_score ?? 0).toFixed(2)}`
            : '';
          const originSuffix = row.origin_agent ? ` | origin_agent=${row.origin_agent}` : '';
          process.stdout.write(`[m${row.id}] ${row.type} | ${row.scope} ${row.content}${neverSuffix}${scoreSuffix}${originSuffix}\n`);
        }
      }
    }
  } else if (verb === 'show') {
    const id = positionalArgs()[0];
    if (args.includes('--json')) {
      // Read-only: do not go through cmdShow, whose tier15 maintenance writes to the database.
      const projectKey = resolveProjectKey(process.cwd());
      const memId = parseMemoryId(id);
      const row = memId == null ? null : getDb().prepare(
        `SELECT id, scope, project_key, type, content, pinned, source, trust_score, tags,
                created_at, updated_at, status, decay_status
         FROM memories
         WHERE id = ?`
      ).get(memId);
      const visible = row
        && row.status === 'active'
        && ['active', 'probation'].includes(row.decay_status)
        && (row.scope === 'global' || (row.scope === 'project' && row.project_key === projectKey));
      process.stdout.write(`${JSON.stringify({
        version: 1,
        project_key: projectKey,
        memory: visible ? pickReadRow(row) : null
      })}\n`);
    } else {
      const row = await cmdShow(getDb(), { id });
      if (!row) {
        process.stderr.write('ccmem: memory not found\n');
        process.exitCode = 2;
      } else {
        process.stdout.write(`[m${row.id}] ${row.type} | ${row.scope}${row.project_key ? `:${row.project_key}` : ''}\n`);
        process.stdout.write(`${row.content}\n`);
        process.stdout.write(`trust=${Number(row.trust_score ?? 0).toFixed(2)} status=${row.status} decay=${row.decay_status}\n`);
        if (row.origin_agent) {
          process.stdout.write(`origin_agent: ${row.origin_agent}\n`);
        }
        if (row.injection_history?.length) {
          process.stdout.write('\nRecent injections (last 14d):\n');
          for (const item of row.injection_history) {
            process.stdout.write(
              `  ${formatAgeDays(item.created_at)}  fts=${Number(item.score?.fts ?? 0).toFixed(3)} jac=${Number(item.score?.jac ?? 0).toFixed(3)} cos=${Number(item.score?.cos ?? 0).toFixed(3)} fused=${Number(item.score?.f ?? 0).toFixed(3)}\n`
            );
          }
          process.stdout.write(`  (${row.injection_history.length} times in 14d)\n`);
        }
      }
    }
  } else if (verb === 'forget') {
    const result = await cmdForget(getDb(), { id: positionalArgs()[0] });
    if (!result) {
      process.stderr.write('ccmem: memory not found\n');
      process.exitCode = 2;
    } else {
      process.stdout.write(`ccmem: forgot memory #m${result.id} (${result.scope} ${result.type}; archived, see ccmem audit show ${result.audit_id})\n`);
    }
  } else if (verb === 'revert') {
    const id = positionalArgs()[0];
    const result = cmdRevert(getDb(), { id });
    if (result.status === 'not_found') {
      process.stderr.write('ccmem: memory not found\n');
      process.exitCode = 2;
    } else if (result.status === 'unsupported') {
      process.stderr.write(`ccmem: cannot revert memory #m${parseMemoryId(id)}: ${result.reason}\n`);
      process.exitCode = 64;
    } else if (result.status === 'restored') {
      const live = ['active', 'probation'].includes(result.decayStatus);
      process.stdout.write(`ccmem: restored #m${result.id} (it had been replaced by m${result.replacementId}, which stays)${live ? '' : `, but it is not injectable (decay_status=${result.decayStatus})`}\n`);
    } else {
      process.stdout.write(`ccmem: reverted merge #m${result.id}; restored ${result.restoredIds.length} source memories\n`);
    }
  } else if (verb === 'pin') {
    const result = await cmdPin(getDb(), { id: positionalArgs()[0], remove: args.includes('--remove') });
    if (!result) {
      process.stderr.write('ccmem: memory not found\n');
      process.exitCode = 2;
    } else {
      process.stdout.write(`ccmem: ${result.pinned ? 'pinned' : 'unpinned'} memory #m${result.id}\n`);
    }
  } else if (verb === 'export' && args.includes('--query-stdin')) {
    const { cmdTaskMemoryExport, encodeTaskMemoryExport, readTaskQuery } = await import('./lib/cmd/export.mjs');
    const query = args.length === 3 && args.includes('--json') && args.includes('--current-for-run')
      ? await readTaskQuery(process.stdin) : null;
    if (query === null) {
      process.stderr.write('ccmem: ccmem-task-query-invalid\n');
      process.exitCode = 2;
    } else {
      try {
        const projectKey = resolveProjectKey(process.cwd());
        const reader = new DatabaseSync(getDbPath(), {readOnly:true});
        let response;
        try {
          reader.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}; BEGIN;`);
          response = cmdTaskMemoryExport(reader,{projectKey,query});
          reader.exec('COMMIT');
        } finally { reader.close(); }
        const wire = encodeTaskMemoryExport(response);
        if (wire === null) throw new Error('unavailable');
        process.stdout.write(wire);
      } catch {
        process.stderr.write('ccmem: ccmem-task-memory-unavailable\n');
        process.exitCode = 1;
      }
    }
  } else if (verb === 'export' && args.includes('--current-for-run')) {
    if (args.length !== 2 || !args.includes('--json')) {
      process.stderr.write('usage: ccmem export --json --current-for-run\n');
      process.exitCode = 2;
    } else {
      const projectKey = resolveProjectKey(process.cwd());
      const reader = new DatabaseSync(getDbPath(), { readOnly: true });
      try {
        reader.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};`);
        process.stdout.write(`${JSON.stringify(cmdRunMemoryExport(reader, { projectKey }))}\n`);
      } finally { reader.close(); }
    }
  } else if (verb === 'export') {
    const { values } = parseIntent('export', args, { json: { type: 'boolean' }, scope: { type: 'string' } });
    const scope = parseScope(values.scope, null);
    const payload = cmdExport(getDb(), {
      scope,
      projectKey: scope === 'project' ? resolveProjectKey(process.cwd()) : null
    });
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (verb === 'import') {
    const { positionals: [filePath] } = parseIntent('import', args, {}, 1);
    if (!filePath) throw new CliUsageError('import needs one file path');
    const memories = readImportDocument(filePath);
    const result = await importRows(memories.length ? getDb() : null, process.cwd(), memories);
    process.stdout.write(
      `ccmem: imported ${result.imported}, skipped ${result.skipped} (${result.duplicates} already present, ${result.failed} failed); ${result.near_duplicates} imported as near-duplicates\n`
    );
    if (result.pending_embeddings > 0) {
      process.stderr.write(
        `ccmem: ${result.pending_embeddings} memories imported without embeddings (vec_backfill will process them)\n`
      );
    }
  } else if (verb === 'orca-correction') {
    // Exit 64: the input is refused and re-sending it will not help; exit 1:
    // anything else (e.g. a busy database), retry later. Spec
    // docs/superpowers/specs/2026-10-21-orca-correction-import-design.md §2.
    const subcommand = args[0];
    try {
      if (subcommand !== 'upsert' && subcommand !== 'withdraw') {
        throw new OrcaCorrectionInputError('subcommand must be upsert or withdraw');
      }
      const input = parseOrcaCorrectionInput(readFileSync(0, 'utf8'), subcommand);
      const run = subcommand === 'upsert' ? cmdOrcaCorrectionUpsert : cmdOrcaCorrectionWithdraw;
      const result = await run(getDb(), { cwd: process.cwd(), input });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stderr.write(`ccmem: orca-correction: ${error.message}\n`);
      process.exitCode = error instanceof OrcaCorrectionInputError || error.exitCode === 64 ? 64 : 1;
    }
  } else if (verb === 'orca-outcome') {
    // Exit 64: this input is refused and re-sending it will not help (a
    // malformed payload, or a different body for an already recorded run);
    // exit 1: anything else (e.g. a busy database), retry later. Spec
    // docs/superpowers/specs/2026-11-21-run-outcome-writeback-design.md §2.
    const subcommand = args[0];
    try {
      if (subcommand === 'upsert') {
        const input = parseOrcaOutcomeInput(readFileSync(0, 'utf8'));
        const result = cmdOrcaOutcomeUpsert(getDb(), { cwd: process.cwd(), input });
        process.stdout.write(`${JSON.stringify(result)}\n`);
        if (result.state === 'refused') {
          process.exitCode = 64;
        }
      } else if (subcommand === 'list') {
        const project = getOptionValue('--project');
        const since = parseSinceDate(getOptionValue('--since'));
        const result = cmdOrcaOutcomeList(getDb(), { project, since });
        if (args.includes('--json')) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          for (const row of result.rows) {
            process.stdout.write(
              `run ${row.runId} project=${row.projectKey} task=${row.taskId ?? '-'} attempt=${row.attempt ?? '-'} ` +
              `outcome=${row.outcome} abandoned=${row.abandoned} observedAt=${row.observedAt} memoryIds=[${row.memoryIds.join(',')}]\n`
            );
          }
          for (const tally of result.memories) {
            process.stdout.write(
              `memory ${tally.memoryId}: carried=${tally.carried} succeeded=${tally.succeeded} failed=${tally.failed} ` +
              `exhausted=${tally.exhausted} cancelled=${tally.cancelled} blocked_waiting_human=${tally.blocked_waiting_human}\n`
            );
          }
        }
      } else {
        throw new OrcaOutcomeInputError('subcommand must be upsert or list');
      }
    } catch (error) {
      process.stderr.write(`ccmem: orca-outcome: ${error.message}\n`);
      process.exitCode = error instanceof OrcaOutcomeInputError || error.exitCode === 64 ? 64 : 1;
    }
  } else if (verb === 'mode') {
    const { positionals: [mode] } = parseIntent('mode', args, {}, 1);
    if (mode !== undefined) {
      try { assertMode(mode); } catch (error) { throw new CliUsageError(error.message); }
    }
    const result = await cmdMode(mode === undefined ? getExistingReadDb() : getDb(), { mode });
    process.stdout.write(`ccmem: mode=${result.mode}\n`);
  } else if (verb === 'audit') {
    if (args[0] !== 'show') throw new CliUsageError('audit requires show <id> [--json]');
    const { positionals: [rawId] } = parseIntent('audit show', args.slice(1), { json: { type: 'boolean' } }, 1);
    const id = parseInteger(rawId, 'audit show id', 1);
    const row = await cmdAuditShow(getExistingReadDb(), { id });
    if (row === null) {
      process.stderr.write(`ccmem: audit row ${id} not found\n`);
      process.exitCode = 2;
    } else {
      process.stdout.write(`${JSON.stringify(row)}\n`);
    }
  } else if (verb === 'admin' && args[0] === 'daemon' && args[1]) {
    const daemonVerb = args[1];
    const result = await cmdAdminDaemon(getDb(), {
      verb: daemonVerb,
      keepBytes: getOptionValue('--keep-bytes')
    });

    if (daemonVerb === 'restart' && result.plist_rewrite?.blocked_by) {
      // Only the code and the reason string — the reason never carries a
      // credential value (see evaluateGates' G3 branch) — never anything
      // from the environment dict itself.
      process.stderr.write(`ccmem: plist not rewritten (${result.plist_rewrite.blocked_by}): ${result.plist_rewrite.reason}\n`);
    }

    if (daemonVerb === 'restart') {
      for (const message of [result.plist_rewrite?.warning, result.plist_rewrite?.note]) {
        if (message) process.stderr.write(`ccmem: ${message}\n`);
      }
    }

    if (daemonVerb === 'install') {
      for (const { dir, rule } of result.path_dropped ?? []) {
        process.stderr.write(`ccmem: excluded ${JSON.stringify(dir)} from install PATH discovery (${rule})\n`);
      }
      // #625: a stale path install kept (claude command, PATH dir) is named
      // here, as are failover backends that will not work.
      for (const warning of result.warnings ?? []) {
        process.stderr.write(`ccmem: warning — ${warning}\n`);
      }
    }

    if (daemonVerb === 'status' && args.includes('--json')) {
      // #581: the same fields the text lines are made of, for scripts. plist_drift carries key names only, never values.
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (daemonVerb === 'status') {
      const { missing_programs = [], session_path_dirs = [], session_claude_dir, config_problem } = result.plist_drift ?? {};
      if (config_problem) process.stderr.write(`ccmem: ${config_problem}\n`);
      if (missing_programs.length) {
        process.stderr.write(`ccmem: installed daemon programs missing: ${missing_programs.map((file) => JSON.stringify(file)).join(', ')}. If the installed nvm node was removed, or to select a replacement, run \`ccmem admin daemon install\`.\n`);
      }
      if (session_path_dirs.length) {
        const dirs = session_path_dirs.map(({ dir }) => JSON.stringify(dir)).join(', ');
        process.stderr.write(`ccmem: installed daemon PATH contains discarded entries: ${dirs}. Run \`ccmem admin daemon install\` from a stable shell.\n`);
      }
      if (session_claude_dir) {
        process.stderr.write(`ccmem: installed Claude is in a session directory: ${JSON.stringify(session_claude_dir)}. Remove or replace any explicit Claude override, then run \`ccmem admin daemon install\`.\n`);
      }
      if (!result.alive && result.pending_migration) {
        // #593 / spec 2026-12-20 §3.3: a daemon that is not running on an older store is either migrating it right now,
        // or its migration failed for this code, or it simply has not started on the new code yet.
        const { version, target } = result.pending_migration;
        const marker = result.migration;
        if (marker?.state === 'running') process.stdout.write(`ccmem: daemon migrating the schema (${marker.from} → ${marker.to}) since ${new Date(marker.started_at).toISOString()}, pid ${marker.pid}\n`);
        else if (marker?.state === 'failed') process.stdout.write(`ccmem: FAIL daemon migration ${marker.from} → ${marker.to} failed at ${new Date(marker.started_at).toISOString()}: ${marker.error}; fix the cause, then ${MIGRATION_REMEDY}\n`);
        else process.stdout.write(`ccmem: daemon not running; the schema is behind the code (${version} → ${target}): ${MIGRATION_REMEDY}\n`);
      } else if (!result.alive) {
        process.stdout.write('ccmem: daemon not running\n');
      } else {
        const running = result.running_task ? `${result.running_task.type}#${result.running_task.id}` : 'none';
        const source = result.install_variant === 'container-fallback' ? ' source=container-fallback' : '';
        // plist_drift.status is a four-value enum here (comparePlist's three plus
        // describePlistDrift's own 'not_installed'), not comparePlist's three —
        // print whatever it is rather than assuming one of three values.
        const drift = result.plist_drift;
        const differences = [...new Set([
          ...(drift?.added ?? []), ...(drift?.removed ?? []),
          ...(drift?.benign_changed ?? []), ...(drift?.template_changed ?? [])
        ])];
        const plistStatus = drift?.status === 'in_sync' && differences.length > 0
          ? `differs (no alarm; restart may leave it unchanged if a rewrite check fails): ${differences.join(', ')}`
          : drift?.status ?? 'unknown';
        const freshness = result.code_stale || result.schema_stale
          ? ` (code/schema ${result.code_stale ? 'STALE' : ''}${result.code_stale && result.schema_stale ? '+' : ''}${result.schema_stale ? 'STALE' : ''}: ${result.freshness_reason ?? 'stale'})`
          : '';
        process.stdout.write(
          `ccmem: daemon alive pid=${result.pid} host=${result.hostname} heartbeat_ms=${result.heartbeat_age_ms} startup_schema=${result.startup_schema_version ?? 'unknown'} uptime_sec=${result.uptime_sec ?? 'unknown'} running=${running}${source} plist=${plistStatus}${freshness}\n`
        );
        if (plistStatus === 'drifted') {
          // Key names only — never the values (same standing rule as the G2/G3
          // rewrite-block messages elsewhere in this file).
          const changedKeys = [
            ...new Set([
              ...(result.plist_drift.added ?? []),
              ...(result.plist_drift.removed ?? []),
              ...(result.plist_drift.changed ?? [])
            ])
          ];
          process.stderr.write(`ccmem: plist drift detected; changed keys: ${changedKeys.join(', ')}\n`);
        }
      }
      process.stdout.write(`${formatLlmStatus(result.llm)}\n`);
      const extraction = result.extraction;
      let lastSuccess = extraction.scanned_rows == null ? 'never' : `none-in-last-${extraction.scanned_rows}-tasks`;
      if (extraction.last_success_at != null) {
        const d = new Date(extraction.last_success_at);
        const pad = (n) => String(n).padStart(2, '0');
        lastSuccess = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      }
      process.stdout.write(
        `ccmem: memory extraction last_success=${lastSuccess} skipped_24h=${extraction.skipped_24h ?? 'unavailable'} failed_24h=${extraction.failed_24h ?? 'unavailable'} timeouts_24h=${extraction.timeouts_24h ?? 'unavailable'} last_error=${extraction.last_error ?? (extraction.failed_24h === null ? 'unavailable' : 'none')}\n`
      );
      const recoveryCounts = [
        ['reclaimed_24h', extraction.reclaimed_24h],
        ['chunk_retry_24h', extraction.chunk_retry_24h],
        ['observation_gap_24h', extraction.observation_gap_24h],
        ['backend_retry_24h', extraction.backend_retry_24h]
      ].filter(([, count]) => count > 0);
      if (recoveryCounts.length) {
        process.stdout.write(`ccmem: memory extraction recovery ${recoveryCounts.map(([name, count]) => `${name}=${count}`).join(' ')}${extraction.backend_retry_24h > 0 ? ` last_backend_error=${extraction.last_backend_error}` : ''}\n`);
      }
      {
        const at = extraction.newest_memory_at;
        let newest = 'never';
        if (at != null) {
          const d = new Date(at);
          const pad = (n) => String(n).padStart(2, '0');
          const days = Math.floor((Date.now() - at) / 86_400_000);
          newest = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${days}d ago)`;
        }
        process.stdout.write(`ccmem: newest extracted memory=${newest}\n`);
      }
      // Tester #496: a summarize task whose input was unusable (no transcript, an
      // empty or too-short session, an incomplete snapshot) is 'skipped', never a
      // success. skipped_24h on the line above is what keeps "nothing was
      // extracted" from reading like "extraction worked"; the bad-payload audit
      // is the subset that carried no transcript at all, and it gets its own warn.
      if (extraction.bad_payload_24h > 0) {
        process.stderr.write(
          `ccmem: warn ${extraction.bad_payload_24h} summarize task(s) in the last 24h had no transcript to extract from (skipped_24h=${extraction.skipped_24h}); extraction never ran for them\n`
        );
      }
      const queue = result.queue;
      const sec = (ms) => (ms === null ? null : Math.round(ms / 1000));
      process.stdout.write(
        `ccmem: queue due=${queue.due} oldest_age_sec=${sec(queue.oldest_age_ms) ?? 'none'}${queue.overdue ? ' OVERDUE' : ''} last_wake_sec=${sec(queue.last_wake_age_ms) ?? 'never'}${queue.scanned_rows === null ? '' : ` scanned_rows=${queue.scanned_rows}`}\n`
      );
    } else if (result.status === 'already_running') {
      process.stdout.write(`ccmem: daemon already running pid=${result.pid}\n`);
    } else if (result.status === 'started') {
      process.stdout.write(`ccmem: daemon started pid=${result.pid}\n`);
    } else if (result.status === 'started_unmanaged') {
      process.stderr.write(`ccmem: daemon pid=${result.pid} is running but nothing will restart it if it exits — ${result.reason}\n`);
      process.exitCode = 1;
    } else if (result.status === 'stopped') {
      process.stdout.write(`ccmem: daemon stopped pid=${result.pid}\n`);
    } else if (result.status === 'not_running') {
      process.stdout.write('ccmem: daemon not running\n');
    } else if (result.status === 'refused') {
      process.stderr.write(`ccmem: daemon ${daemonVerb} refused — ${result.reason}\n`);
      process.exitCode = 1;
    } else if (result.status === 'restarted') {
      process.stdout.write(`ccmem: daemon restarted pid=${result.pid}\n`);
      if (result.plist_rewrite?.blocked_by) process.exitCode = 3;
    } else if (result.status === 'installed') {
      const variant = result.variant ? ` (${result.variant})` : '';
      process.stdout.write(`ccmem: daemon installed${variant} ${result.plist_path}\n`);
      if (result.replaced_loaded_job) {
        process.stdout.write('ccmem: booted out the loaded job and bootstrapped the new plist\n');
      }
      if (result.stderr_log) {
        process.stdout.write(
          `ccmem: ${result.stderr_log.path} is ${result.stderr_log.size_bytes} bytes; run \`ccmem admin daemon rotate-log\` to keep the last ${result.stderr_log.default_keep_bytes / (1024 * 1024)} MiB (not rotated automatically)\n`
        );
      }
    } else if (result.status === 'unchanged') {
      process.stdout.write(`ccmem: daemon already installed and loaded with this plist; nothing changed (${result.plist_path})\n`);
      if (result.stderr_log) {
        process.stdout.write(
          `ccmem: ${result.stderr_log.path} is ${result.stderr_log.size_bytes} bytes; run \`ccmem admin daemon rotate-log\` to keep the last ${result.stderr_log.default_keep_bytes / (1024 * 1024)} MiB (not rotated automatically)\n`
        );
      }
    } else if (result.status === 'rotated') {
      process.stdout.write(
        `ccmem: daemon log rotated path=${result.path} before_bytes=${result.before_bytes} kept_bytes=${result.kept_bytes} tail=${result.tail_path}\n`
      );
    } else if (result.status === 'log_missing') {
      process.stderr.write(`ccmem: daemon log not found at ${result.path}; nothing to rotate\n`);
      process.exitCode = 1;
    } else if (result.status === 'invalid_keep_bytes') {
      process.stderr.write(
        `ccmem: --keep-bytes must be a positive number (got ${JSON.stringify(result.keep_bytes)}); the default is ${result.default_keep_bytes}\n`
      );
      process.exitCode = 64;
    } else if (result.status === 'uninstalled') {
      process.stdout.write(`ccmem: daemon uninstalled ${result.plist_path}\n`);
    } else if (result.status === 'not_installed') {
      process.stdout.write('ccmem: daemon not installed\n');
    } else if (result.status === 'program_missing') {
      process.stderr.write(`ccmem: daemon ${daemonVerb} refused — ${result.reason}\n`);
      process.exitCode = 1;
    } else if (result.status === 'install_failed') {
      process.stderr.write(
        `ccmem: WARNING — failed to register Tier 2 daemon (${result.reason}).\n` +
          'Tier 1 (inject) + Tier 1.5 (SQL maintenance) still work.\n' +
          'Tier 2 (summarize / synthesis / L4) requires the daemon.\n'
      );
      process.exitCode = 1;
    } else if (result.status === 'install_warn') {
      process.stdout.write(`ccmem: daemon installed ${result.plist_path}\n`);
      process.stderr.write(`ccmem: WARNING — ${result.reason}\n`);
    } else if (result.status === 'version_check_failed') {
      process.stderr.write(`ccmem: daemon install blocked (${result.reason})\n`);
      process.exitCode = 1;
    } else if (result.status === 'uninstall_failed') {
      process.stderr.write(`ccmem: daemon uninstall failed (${result.reason})\n`);
      process.exitCode = 1;
    } else if (result.status === 'restart_failed') {
      const timedOut = result.failed_status === 'start_timeout' || result.failed_status === 'stop_timeout';
      const detail = result.reason ? ` — ${result.reason}` : '';
      process.stderr.write(
        `ccmem: daemon restart failed phase=${result.phase} (${result.failed_status}) previous_pid=${result.previous_pid ?? 'unknown'}${detail}\n` +
          (result.launchd_job === 'absent'
            ? ''
            : timedOut
              ? 'ccmem: this timed out, not a diagnosed failure — the daemon may still be coming up; run `ccmem admin daemon status`\n'
              : 'ccmem: this does not prove the daemon is down — run `ccmem admin daemon status` before restarting again\n')
      );
      process.exitCode = 1;
    } else if (result.status === 'start_timeout' || result.status === 'stop_timeout') {
      const phase = result.status === 'start_timeout' ? 'start' : 'stop';
      const via = result.via ? ` via=${result.via}` : '';
      const confirmHint = result.via === 'launchctl' ? '; a small uptime_sec with plist=in_sync means it worked' : '';
      process.stderr.write(
        `ccmem: daemon ${phase} timed out waiting for the daemon to respond${via}\n` +
          `ccmem: a timeout is not a failure — run \`ccmem admin daemon status\`${confirmHint}\n`
      );
      process.exitCode = 1;
    } else {
      process.stderr.write(`ccmem: daemon ${daemonVerb} failed\n`);
      process.exitCode = 1;
    }
  } else if (verb === 'admin' && args[0] === 'tasks-prune') {
    const options = args.slice(1);
    if (options.length === 1 && options[0] === '--help') {
      process.stdout.write(`Usage: ${TASKS_PRUNE_USAGE}\nDefault: dry-run. --apply backs up the database before deleting.\n`);
    } else {
      try {
        const { apply, failed, success, backup } = cmdAdminTasksPrune(options);
        process.stdout.write(`ccmem: tasks-prune ${apply ? 'applied' : 'dry-run'} failed=${failed} success=${success}${backup ? ` backup=${backup}` : ''}\n`);
      } catch (error) {
        process.stderr.write(`ccmem: ${error.message}\nUsage: ${TASKS_PRUNE_USAGE}\n`);
        process.exitCode = error.code === 'ERR_SQLITE_ERROR' ? 1 : 64;
      }
    }
  } else if (verb === 'admin' && args[0] === 'llm') {
    const llmVerb = args[1];
    let result;
    // Approving may move background work onto a paid backend. The notice that
    // asks for it is read by agents with a shell, so a non-interactive run
    // (an agent's tool call, a script) must say --yes to mean it.
    const refused = llmVerb === 'approve' && !process.stdin.isTTY && !args.includes('--yes');
    if (refused) {
      process.stderr.write('ccmem: refusing to approve a backend switch without a terminal; the user runs `ccmem admin llm approve` themselves (a script may pass --yes)\n');
      process.exitCode = 77;
    } else {
      try {
        result = cmdAdminLlm(getDb(), { verb: llmVerb, value: args[2] ?? null });
      } catch (error) {
        process.stderr.write(`ccmem: ${error.message}\n`);
        process.exitCode = 1;
      }
    }
    if (!result) {
      // reported above
    } else if (llmVerb === 'status') {
      process.stdout.write(`${formatLlmStatus(result.state)}\n`);
      if (result.state.proposal) {
        process.stdout.write(`ccmem: proposal #${result.state.proposal.id}: ${result.state.proposal.reason}; \`ccmem admin llm approve\` switches to ${result.state.proposal.to_backend}, \`ccmem admin llm reject\` keeps waiting\n`);
      }
    } else if (result.status === 'set') {
      const what = llmVerb === 'use' ? `llm.backend=${result.backend}` : `llm.backend_order=${result.order.join(',')}`;
      const backup = result.backup_path ? ` (backup ${result.backup_path})` : '';
      process.stdout.write(`ccmem: ${what} written to ${result.config_path}${backup}\n`);
    } else if (result.status === 'no_proposal') {
      process.stdout.write('ccmem: no open llm switch proposal\n');
      process.exitCode = 1;
    } else if (result.status === 'stale') {
      process.stdout.write(`ccmem: ${result.proposal.from_backend} is no longer exhausted; the switch to ${result.proposal.to_backend} was dropped, not approved\n`);
      process.exitCode = 1;
    } else {
      const { from_backend: from, to_backend: to } = result.proposal;
      process.stdout.write(result.status === 'approved'
        ? `ccmem: approved switch ${from} -> ${to}; background work runs on ${to} until ${from} resets` +
          (result.proposal.rescheduled ? ` (${result.proposal.rescheduled} waiting task(s) run now)` : '') + '\n'
        : `ccmem: rejected switch ${from} -> ${to}; tasks wait for ${from} to reset\n`);
    }
  } else if (verb === 'admin' && args[0] === 'cron' && args[1] === 'list') {
    const historyIdx = args.indexOf('--history');
    const taskIdx = args.indexOf('--task');
    const verbose = args.includes('--verbose');

    if (args.includes('--issues')) {
      const result = await cmdAdminCron(getDb(), { verb: 'list', issues: true });

      if (result.issues.length) {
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
    } else if (historyIdx >= 0 && taskIdx >= 0 && args[taskIdx + 1]) {
      try {
        const result = await cmdAdminCron(getDb(), {
          verb: 'list',
          taskType: args[taskIdx + 1],
          history: args[historyIdx + 1] ?? '10',
          verbose
        });
        process.stdout.write(`ccmem: cron history ${result.type}\n`);

        for (const row of result.history) {
          process.stdout.write(
            `${row.status}@${row.date_key} by=${row.ran_by} at=${formatLocalTimestamp(row.completed_at ?? row.started_at)} duration_s=${formatDurationSeconds(row.started_at, row.completed_at)}\n`
          );
        }
        if (verbose && result.last_audit?.summary) {
          process.stdout.write(`  audit: ${result.last_audit.summary}\n`);
        }
      } catch (error) {
        if (error instanceof Error && /unsupported .*cron task:/.test(error.message)) {
          process.stderr.write(`ccmem: ${error.message}\n`);
          process.exitCode = 64;
        } else {
          throw error;
        }
      }
    } else {
      const result = await cmdAdminCron(getDb(), { verb: 'list', verbose });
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
  } else if (verb === 'admin' && args[0] === 'cron' && args[1] === 'run' && args[2]) {
    try {
      const result = await cmdAdminCron(getDb(), { verb: 'run', taskType: args[2], sessionId: getOptionValue('--session') });
      if (result.status === 'skipped') {
        process.stdout.write(`ccmem: skipped ${result.type} (${result.reason})\n`);
      } else {
        process.stdout.write(`ccmem: enqueued ${result.type} as task#${result.task_id}\n`);
      }
    } catch (error) {
      // Tester #447: a payload that cannot be built (an unrecorded session) is an input
      // error like an unknown task type: say why, exit 64, print the usage line.
      if (error instanceof Error && /unsupported .*cron task:|no session context|has no transcript recorded|needs --session/.test(error.message)) {
        process.stderr.write(`ccmem: ${error.message}\n`);
        if (/needs --session/.test(error.message)) {
          process.stderr.write('usage: ccmem admin cron run <type> [--session <id>]\n');
        }
        process.exitCode = 64;
      } else {
        throw error;
      }
    }
  } else if (verb === 'admin' && args[0] === 'semantic' && args[1]) {
    const result = await cmdAdminSemantic(getDb(), { verb: args[1], provider: getOptionValue('--provider') });
    process.stdout.write(
      `ccmem: semantic ${result.status} enabled=${result.enabled} loaded=${result.loaded} provider=${result.provider} embedded=${result.embedded} pending=${result.pending} model=${result.model} dim=${result.dim}${result.reachable === undefined ? '' : ` reachable=${result.reachable}`}${result.health ? ` health=${result.health}` : ''}\n`
    );
  } else if (verb === 'admin' && args[0] === 'db-stats') {
    // #507: its own read-only SQLite connection, never getDb(): nothing to migrate, nothing written.
    const extra = args.slice(1).filter((arg) => arg !== '--json');
    if (extra.length) {
      process.stderr.write(`ccmem: unknown argument: ${extra[0]}\nusage: ${DB_STATS_USAGE}\n`);
      process.exit(64);
    }
    const stats = cmdDbStats();
    process.stdout.write(args.includes('--json') ? `${JSON.stringify(stats, null, 2)}\n` : formatDbStats(stats));
  } else if (verb === 'admin' && args[0] === 'release') {
    const sub = args[1];
    const { id, label, json, verify, restart } = parseReleaseIntent(sub, args.slice(2));
    if (sub === 'build') {
      const result = await cmdAdminReleaseBuild({ ...(INVOKED_ROOT ? { repoRoot: INVOKED_ROOT } : {}), label });
      process.stdout.write(`ccmem: release ${result.id} built at ${result.dir} (${result.files} files)\n`);
      if (result.cleanupWarning) process.stderr.write(`ccmem: ${result.cleanupWarning}\n`);
    } else if (sub === 'list') {
      const rows = await cmdAdminReleaseList();
      if (json) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      else if (rows.length === 0) process.stdout.write('ccmem: no releases; run `ccmem admin release build`\n');
      else for (const row of rows) process.stdout.write(`ccmem: ${row.id}  ${row.builtAt ?? '?'}  ${row.commit ?? '?'}  ${row.files} files\n`);
    } else if (sub === 'show') {
      const result = await cmdAdminReleaseShow(id, { verify });
      if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else {
        process.stdout.write(`ccmem: release ${result.id} at ${result.dir} (${result.files} files, built ${result.builtAt}, commit ${result.commit})\n`);
        if (result.mismatched !== undefined) process.stdout.write(result.mismatched.length === 0 ? 'ccmem: manifest verified\n' : `ccmem: MISMATCHED ${result.mismatched.join(', ')}\n`);
      }
      if (result.mismatched?.length) process.exitCode = 1;
    } else if (sub === 'status') {
      const report = await cmdAdminReleaseStatus();
      process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatReleaseStatus(report));
    } else {
      const result = sub === 'use' ? await cmdAdminReleaseUse(id, { restart }) : await cmdAdminReleaseRollback({ restart });
      if (result.alreadySelected) process.stdout.write(`ccmem: release ${result.id} is already current; rollback edge unchanged\n`);
      else if (sub === 'use') process.stdout.write(`ccmem: ${result.current} -> release ${result.id} (rollback returns to ${result.previous})\n`);
      else process.stdout.write(`ccmem: ${getCurrentLink()} -> ${result.restored} (rollback again returns to ${result.previous})\n`);
      if (result.restarted) process.stdout.write(`ccmem: daemon pid ${result.pid} loaded it${result.migrationPending ? ` after applying ${result.migrationPending} migration(s)` : ''}\n`);
      else if (result.migrationPending) process.stdout.write(`ccmem: this code needs ${result.migrationPending} migration(s); ${MIGRATION_REMEDY}\n`);
      else process.stdout.write('ccmem: new hook and CLI processes use it now; the daemon restarts onto it by itself (or pass --restart to wait for it)\n');
    }
  } else if (verb === 'admin' && args[0] === 'store' && args[1] === 'backup') {
    const result = await cmdAdminStoreBackup(getDb(), { dbPath: getDbPath() });
    process.stdout.write(`ccmem: store backup ${result.path} (${result.bytes} bytes)\n`);
  } else if (verb === 'admin' && args[0] === 'recall-report') {
    const positiveInt = (flag, fallback) => {
      const raw = getOptionValue(flag);
      if (raw == null && !args.includes(flag)) return fallback;
      return /^[1-9]\d*$/.test(String(raw)) ? Number(raw) : NaN;
    };
    const days = positiveInt('--days', undefined);
    const top = positiveInt('--top', 10);
    const known = new Set(['--days', '--top', '--json', '--by-agent']);
    const unknown = args.slice(1).filter((arg, i, all) => arg.startsWith('--') ? !known.has(arg) : !['--days', '--top'].includes(all[i - 1]));
    if (Number.isNaN(days) || Number.isNaN(top) || unknown.length) {
      process.stderr.write(`ccmem: ${unknown.length ? `unknown argument: ${unknown[0]}` : '--days and --top take a positive integer'}\n`);
      process.stderr.write(`usage: ${RECALL_REPORT_USAGE}\n`);
      process.exit(64);
    }
    const report = cmdRecallReport(getDb(), { days, top, byAgent: args.includes('--by-agent') });
    process.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : formatRecallReport(report));
  } else if (verb === 'admin' && args[0] === 'retrieval-check') {
    let result;
    try {
      result = await cmdRetrievalCheck(getDb(), {
        cwd: process.cwd(),
        corpus: getOptionValue('--corpus'),
        k: getOptionValue('--k')
      });
    } catch (error) {
      // Tester #525: a corpus that does not fit this store is the person's next step, not a crash.
      const text = String(error?.message ?? error);
      if (!/^E_CORPUS_/.test(text)) throw error;
      process.stderr.write(`ccmem: ${text}\n`);
      process.stderr.write(text.startsWith('E_CORPUS_STALE')
        ? 'ccmem: a corpus names memories of the store it was written for; pass --corpus <path> with one written for this store, or ccmem save the memory it names\n'
        : 'ccmem: fix the corpus file, or pass --corpus <path> with another one\n');
      process.exit(1);
    }
    for (const metric of result.metrics) {
      process.stdout.write(`recall@${metric.k}: ${(metric.recall * 100).toFixed(1)}%\n`);
      process.stdout.write(`precision@${metric.k}: ${(metric.precision * 100).toFixed(1)}%\n`);
    }
    process.stdout.write(`\nCorpus: ${result.total} items (${result.adversarial} adversarial)\n`);
  } else if (verb === 'admin' && args[0] === 'alias' && args[1] && args[2]) {
    const readLine = createStdinLineReader();
    const result = await cmdAdminAlias(getDb(), {
      oldKey: args[1],
      newKey: args[2],
      confirm: ({ oldKey, newKey, count }) => {
        process.stdout.write(
          `Alias: "${oldKey}" → "${newKey}" (${count} memories)\n` +
          'Type ALIAS to confirm: '
        );
        return readLine();
      }
    });

    if (result.status === 'usage' || result.status === 'not_found') {
      process.stderr.write(`${result.reason}\n`);
      process.exitCode = result.status === 'usage' ? 64 : 2;
    } else if (result.status === 'cancelled') {
      process.stdout.write('ccmem: cancelled\n');
    } else {
      process.stdout.write(`ccmem: aliased ${result.updated_count} memories from "${result.oldKey}" → "${result.newKey}"\n`);
    }
  } else if (verb === 'admin' && args[0] === 'diagnose' && args.includes('--migrations')
      && separateMigrationReadout) {
    process.stderr.write('ccmem: run `ccmem admin diagnose --migrations` and '
      + '`ccmem admin diagnose ' + separateMigrationReadout + '` separately\n');
    process.exitCode = 64;
  } else if (verb === 'admin' && args[0] === 'diagnose' && fileDiagnose) {
    const { values } = parseIntent('diagnose', args.slice(1), {
      feedback: { type: 'boolean' }, cost: { type: 'boolean' }, json: { type: 'boolean' }, days: { type: 'string' }
    });
    if (values.feedback && values.cost) throw new CliUsageError('diagnose --feedback and --cost must be run separately');
    const days = values.days === undefined ? 7 : parseInteger(values.days, '--days', 1);
    const report = values.feedback ? cmdDiagnoseFeedback : cmdDiagnoseCost;
    report(null, { days, json: values.json });
  } else if (verb === 'admin' && args[0] === 'diagnose') {
    const migrations = args.includes('--migrations');
    if (migrations) {
      if (circuitVerbFromArgv(args) !== 'status') {
        process.stderr.write('ccmem: --migrations is read-only; run --embedding-circuit open or close separately\n');
        process.exit(64);
      }
      // Do not use openDb here: its current-schema path may switch journal mode or maintain FTS.
      db = new DatabaseSync(getDbPath(), { readOnly: true });
      db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`);
      const version = getSchemaVersion(db);
      const target = latestMigrationVersion();
      if (version < target) {
        db.pendingMigration = { version, target };
        warnStaleSchema(process.stderr);
        warnedStale = true;
      }
    }
    const result = await cmdAdminDiagnose(getDb(), {
      cwd: process.cwd(),
      migrations,
      key: args.includes('--key'),
      sessions: args.includes('--sessions'),
      security: args.includes('--security'),
      tuning: args.includes('--tuning'),
      metrics: args.includes('--metrics'),
      retrieval: args.includes('--retrieval'),
      embeddingCircuit: args.includes('--embedding-circuit'),
      embeddingCircuitVerb: circuitVerbFromArgv(args),
      restartHistory: args.includes('--restart-history'),
      synthesis: args.includes('--synthesis'),
      injections: args.includes('--injections'),
      contextHistory: args.includes('--context-history'),
      sessionId: getOptionValue('--session'),
      contentHash: getOptionValue('--hash'),
      days: Number(getOptionValue('--days') ?? (args.includes('--context-history') ? 7 : 14))
    });

    for (const [table, schema] of [['memory_feedback', result.memory_feedback_schema], ['tasks', result.tasks_schema]]) {
      if (schema?.status === 'mismatch' || schema?.status === 'known_legacy') process.exitCode = 1;
      // Spec 2026-12-19-daemon-schema-repair-design.md rev4 R4.3: index differences by name only.
      const indexes = schema?.indexes;
      if (!args.includes('--json') && indexes && indexes.missing.length + indexes.extra.length + indexes.changed.length > 0) {
        const parts = Object.entries(indexes).filter(([, names]) => names.length).map(([kind, names]) => `${kind}: ${names.join(', ')}`);
        process.stdout.write(`ccmem: ${table} indexes differ from the shipped ones (${parts.join('; ')})\n`);
      }
      if (!args.includes('--json') && schema?.message) {
        process.stdout.write(`ccmem: ${schema.message}\n`);
        if (schema.difference) {
          const { tableMissing, missingColumns, extraColumnCount, changedColumns, checkConstraintsDiffer } = schema.difference;
          const changed = changedColumns.map(({ name, fields }) => `${name} (${fields.join(', ')})`);
          const details = [tableMissing ? 'table missing' : 'DDL differs'];
          if (missingColumns.length) details.push(`missing: ${missingColumns.join(', ')}`);
          if (extraColumnCount) details.push(`${extraColumnCount} extra column(s)`);
          if (changed.length) details.push(`changed: ${changed.join('; ')}`);
          if (checkConstraintsDiffer) details.push('CHECK constraints differ');
          process.stdout.write(`ccmem: schema difference: ${details.join('; ')}\n`);
        }
      }
    }

    // #525 criterion 4 / #577 criterion 2: `--json` prints the whole result object instead of the text report.
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else if (args.includes('--key')) {
      process.stdout.write(`ccmem: project_key ${result.project_key.value} source=${result.project_key.source}\n`);
      process.stdout.write(`ccmem: cwd ${result.project_key.cwd}\n`);
      process.stdout.write(`ccmem: fallback ${result.project_key.fallback_value}\n`);
    } else if (args.includes('--sessions')) {
      process.stdout.write(`ccmem: sessions ${result.sessions.length}\n`);

      for (const session of result.sessions) {
        process.stdout.write(
          `session ${session.session_id} msgs=${session.message_count} tools=${session.tool_calls} duration_ms=${session.duration_ms} last_seq=${session.last_seq}\n`
        );

        for (const injection of session.recent_injections) {
          process.stdout.write(
            `  inject prompt=${injection.prompt_idx} source=${injection.inject_source} mems=${injection.mem_ids.join(',')} at=${injection.created_at}\n`
          );
        }
      }
    } else if (args.includes('--security')) {
      const security = result.security;
      process.stdout.write('Security audit:\n');
      process.stdout.write(`  last run         : ${security.last_run_at ?? 'never'}\n`);
      process.stdout.write(`  pattern version  : ${security.pattern_version ?? 'unknown'}\n`);
      if (security.last_run) {
        process.stdout.write(
          `  last scan stats  : ${security.last_run.candidates_scanned} candidates / ${security.last_run.quarantined} quarantined / ${security.last_run.alerts_emitted} alerts / ${security.last_run.llm_calls} LLM calls / ${security.last_run.duration_ms}ms\n`
        );
        process.stdout.write(
          `  pool yields      : B=${security.last_run.pool_b}\n`
        );
      }
      process.stdout.write(`Quarantine pool   : ${security.quarantine_pool.total} memories\n`);
      for (const row of security.quarantine_pool.by_reason) {
        process.stdout.write(`  ${row.reason} : ${row.count}\n`);
      }
      if (security.quarantine_pool.oldest) {
        process.stdout.write(
          `  oldest quarantined: m${security.quarantine_pool.oldest.id} (${security.quarantine_pool.oldest.age_days} days)\n`
        );
      }
      process.stdout.write(
        `Cross-scope alerts: ${security.alerts.pending} pending / ${security.alerts.acknowledged} acknowledged\n`
      );
    } else if (args.includes('--tuning')) {
      printTuning(result);
    } else if (args.includes('--metrics')) {
      printMetrics(result);
    } else if (args.includes('--retrieval')) {
      printRetrieval(result);
    } else if (args.includes('--embedding-circuit')) {
      printCircuitStatus(result);
    } else if (args.includes('--context-history')) {
      const history = result.context_history;
      if (history.mode === 'hash') {
        if (!history.snapshot) {
          process.stdout.write(`ccmem: no snapshot found for hash ${history.hash}\n`);
        } else {
          process.stdout.write(`Hash: ${history.snapshot.content_hash}\n`);
          process.stdout.write(`First seen: ${formatLocalTimestamp(history.snapshot.first_seen_at)}\n`);
          process.stdout.write(`Hit count: ${history.snapshot.hit_count}\n\n`);
          process.stdout.write('Content:\n');
          process.stdout.write(`${history.snapshot.content}\n`);
        }
      } else if (history.mode === 'session') {
        if (history.total === 0) {
          process.stdout.write(`ccmem: no write history for session ${history.session_id}\n`);
        } else {
          process.stdout.write(`Session: ${history.session_id} (${history.total} writes)\n\n`);
          for (const row of history.writes) {
            process.stdout.write(
              `  prompt ${row.prompt_idx}: ${row.content_hash} ${row.bytes}B ${row.written ? 'written' : 'skipped (hash gate)'} ${formatLocalTimestamp(row.written_at)}\n`
            );
          }
        }
      } else {
        process.stdout.write(`Context write history (last ${history.days} days)\n\n`);
        process.stdout.write(`  Total writes: ${history.total}\n`);
        process.stdout.write(`  Actual writes: ${history.actual_writes}\n`);
        process.stdout.write(`  Hash gate skips: ${history.hash_gate_skips}\n`);
        process.stdout.write(`  Gate efficiency: ${(history.gate_efficiency * 100).toFixed(1)}%\n`);
        if (history.top_hashes.length > 0) {
          process.stdout.write('\n  Top hashes\n');
          for (const row of history.top_hashes) {
            process.stdout.write(
              `    ${row.content_hash}  count=${row.count}  writes=${row.writes}  skips=${row.skips}  bytes=${row.bytes}\n`
            );
          }
        }
      }
    } else if (args.includes('--injections')) {
      const inj = result.injections;
      process.stdout.write(`Injection overview (last ${inj.days} days)\n\n`);
      process.stdout.write('  Volume\n');
      process.stdout.write(`    injections:    ${inj.total} (avg ${(inj.total / inj.days).toFixed(1)}/day)\n`);
      process.stdout.write(`    empty:         ${inj.empty} (${inj.total > 0 ? ((inj.empty / inj.total) * 100).toFixed(1) : '0.0'}%)\n`);
      process.stdout.write(`    distinct mems: ${inj.distinct_mems} / ${inj.active_count} active (${inj.active_count > 0 ? ((inj.distinct_mems / inj.active_count) * 100).toFixed(1) : '0.0'}%)\n`);
      if (inj.total > 0) {
        process.stdout.write('\n  Score distribution (fused, p50 / p95)\n');
        process.stdout.write(`    ${inj.fused_p50.toFixed(2)} / ${inj.fused_p95.toFixed(2)}\n`);
      }
      if (inj.top10.length > 0) {
        process.stdout.write('\n  Top 10 most injected\n');
        for (const row of inj.top10) {
          process.stdout.write(`    m${row.id}  ${row.type}|${row.scope}  ${row.count}x  avg=${row.avgFused.toFixed(2)}  ${String(row.content ?? '').slice(0, 50)}\n`);
        }
      }
      if (inj.low_quality.length > 0) {
        process.stdout.write(`\n  Low-quality injections (fused < ${inj.low_threshold})\n`);
        for (const row of inj.low_quality) {
          process.stdout.write(`    m${row.id}  ${row.type}|${row.scope}  ${row.count}x  avg=${row.avgFused.toFixed(2)}  ${String(row.content ?? '').slice(0, 50)}\n`);
        }
        process.stdout.write('    Run /ccmem:forget mNNN to remove, or wait for adaptive decay.\n');
      }
      // #585 criterion 5: the stable section is capped at 4 KiB; say how much of each scope's cache reaches a session.
      if (inj.stable_fit.length > 0) {
        process.stdout.write('\n  Stable section (4 KiB; global rows + the project\'s)\n');
        for (const row of inj.stable_fit) {
          process.stdout.write(`    ${row.scope}: stable: ${row.fit} of ${row.injectable} fit (global ${row.global.fit}/${row.global.injectable}, project ${row.project.fit}/${row.project.injectable}); ${row.members - row.injectable} cached ids no longer injectable\n`);
        }
      }
      process.stdout.write(`\n  Never injected (30d, active): ${inj.never_count} memories\n`);
      if (inj.never_count > 0) {
        process.stdout.write('    Run /ccmem:list --never-injected to see them.\n');
      }
      if (inj.perf) {
        process.stdout.write('\n  Retrieval performance (embedding ON)\n');
        process.stdout.write(`    embed:     p50=${inj.perf.embed.p50}ms  p95=${inj.perf.embed.p95}ms\n`);
        process.stdout.write(`    db read:   p50=${inj.perf.db.p50}ms  p95=${inj.perf.db.p95}ms  pool=${inj.perf.avgPool} mems\n`);
        process.stdout.write(`    cosine:    p50=${inj.perf.cosine.p50}ms  p95=${inj.perf.cosine.p95}ms\n`);
        if (inj.perf.ahead) {
          // Prompts whose vector listing ran during the embedding: db/cosine above exclude them.
          const a = inj.perf.ahead;
          process.stdout.write(`    listed during the embedding (${a.n} prompts, not in db/cosine above): list p50=${a.list.p50}ms p95=${a.list.p95}ms; after it: db p50=${a.db.p50}ms, cosine (scoring) p50=${a.cosine.p50}ms p95=${a.cosine.p95}ms\n`);
        }
      }
      process.stdout.write('\n  Local context delivery\n');
      process.stdout.write(`    additionalContext empty: ${inj.cache.empty_additional_context}/${inj.cache.total_prompts} (${inj.cache.total_prompts > 0 ? ((inj.cache.empty_additional_context / inj.cache.total_prompts) * 100).toFixed(0) : '0'}%)\n`);
      process.stdout.write(`    context file writes:     ${inj.cache.context_file_writes}/${inj.cache.total_prompts}\n`);
      process.stdout.write(`    total file bytes:        ${(inj.cache.total_file_bytes / 1024).toFixed(1)} KB\n`);
      process.stdout.write('    provider cache:          unmeasured\n');
    } else if (args.includes('--synthesis')) {
      const syn = result.synthesis;
      process.stdout.write(`Synthesis pipeline (last ${syn.days} days, ${syn.weekly_runs} weekly runs)\n\n`);
      process.stdout.write('  Input quality\n');
      process.stdout.write(`    transcript cleaner:  avg ${Math.round(syn.avg_stripped_pct)}% chars stripped (${syn.cleaner_runs} runs)\n`);
      process.stdout.write(`    quality gate:        ${syn.gate_total} rejected / ${syn.proposed + syn.gate_total} proposed (${(syn.proposed + syn.gate_total) > 0 ? Math.round((syn.gate_total / (syn.proposed + syn.gate_total)) * 100) : 0}% reject rate)\n`);
      if (syn.gate_reasons.length > 0) {
        process.stdout.write(`    reject reasons:      ${syn.gate_reasons.map((row) => `${row.reason}=${row.count}`).join('  ')}\n`);
      }
      process.stdout.write('\n  Weekly synthesis\n');
      process.stdout.write(`    LLM calls:           avg ${Math.round(syn.avg_llm_calls * 10) / 10} / run\n`);
      process.stdout.write(`    proposed:            ${syn.proposed} total (avg ${syn.weekly_runs > 0 ? (syn.proposed / syn.weekly_runs).toFixed(1) : '0.0'} / run)\n`);
      process.stdout.write(`    accepted:            ${syn.accepted} (${syn.proposed > 0 ? Math.round((syn.accepted / syn.proposed) * 100) : 0}% acceptance)\n`);
      process.stdout.write(`    rejected:            ${syn.rejected}\n`);
      process.stdout.write('\n  Output quality\n');
      process.stdout.write(`    consolidated active: ${syn.consolidated_active}\n`);
      process.stdout.write(`    superseded:          ${syn.consolidated_superseded}\n`);
    } else if (args.includes('--restart-history')) {
      process.stdout.write(`ccmem: restart_history ${result.restart_history.length}\n`);
      for (const row of result.restart_history) {
        process.stdout.write(
          `restart ts=${row.ts} from=${row.from_version} to=${row.to_version} pid=${row.daemon_pid ?? 'unknown'} waited_ms=${row.waited_ms} task=${row.in_flight_task_type ?? 'none'}#${row.in_flight_task_id ?? 'none'}\n`
        );
      }
    } else if (args.includes('--config')) {
      printConfigSummary(result);
      process.stdout.write('non-default:\n');
      for (const keyPath of result.config.non_default_keys) {
        process.stdout.write(`  ${keyPath}\n`);
      }
      process.stdout.write('unknown:\n');
      for (const keyPath of result.config.unknown_keys) {
        process.stdout.write(`  ${keyPath}\n`);
      }
    } else {
      process.stdout.write(`ccmem: db ${result.db.health} schema=${result.db.schema_version} path=${result.db.path}\n`);

      if (result.daemon.alive) {
        process.stdout.write(
          `ccmem: daemon alive pid=${result.daemon.pid} host=${result.daemon.hostname} heartbeat_ms=${result.daemon.heartbeat_age_ms} startup_schema=${result.daemon.startup_schema_version ?? 'unknown'} uptime_sec=${result.daemon.uptime_sec ?? 'unknown'}\n`
        );
      } else {
        process.stdout.write('ccmem: daemon unavailable\n');
      }
      // Tester #496 criterion 7: extraction that keeps timing out is memory that arrives late or never; say so.
      if (result.extraction_timeouts_24h > 0) {
        process.stdout.write(`ccmem: ${result.extraction_timeouts_24h} memory extraction calls timed out in the last 24 h\n`);
      }
      // #496 residual + #635: every audited failure of the last 24 h, one line per action (a refusal apart from faults).
      const failureGroups = new Map();
      for (const row of result.failures_24h) {
        const key = row.kind === 'error' ? row.action : `${row.action} (${row.kind})`;
        failureGroups.set(key, [...(failureGroups.get(key) ?? []), row]);
      }
      for (const [label, rows] of failureGroups) {
        const total = rows.reduce((sum, row) => sum + row.count, 0);
        process.stdout.write(`ccmem: ${total} ${label} in the last 24 h (${rows.map((row) => `${row.error_class} ${row.count}`).join(', ')}); audit_log has the details\n`);
      }

      // A launchd job that execs a path that no longer exists is a KeepAlive
      // crash loop writing into daemon.err.log; so is a job whose last exit
      // code is nonzero. Either is a failure here, not a note.
      if (result.daemon.plist?.problems?.length) {
        for (const problem of result.daemon.plist.problems) {
          process.stdout.write(`ccmem: FAIL daemon plist ${result.daemon.plist.path}: ${problem}\n`);
        }
        process.exitCode = 1;
      }

      process.stdout.write(`ccmem: project_key ${result.project_key.value} source=${result.project_key.source}\n`);
      process.stdout.write(`ccmem: tier2 ${result.tier2.available ? 'available' : 'unavailable'}\n`);
      printConfigSummary(result);

      // #415 D / #416: the runtime the retrieval path is on, and the one line that explains a
      // silent LIKE fallback or Codex hooks that are installed but never approved.
      const fts = result.runtime.fts;
      const ftsText = fts.status === 'ready' ? 'ready' : `${fts.status} (retrieval falls back to LIKE)`;
      process.stdout.write(`Runtime  : node ${result.runtime.node} | sqlite ${result.runtime.sqlite} | fts5 ${ftsText}\n`);
      if (fts.trigger_health === 'repair-needed') {
        process.stdout.write(`FTS triggers: repair-needed (legacy=${fts.legacy_triggers.join(',') || 'none'}, missing=${fts.missing_triggers.join(',') || 'none'}, unrecognized=${fts.trigger_name_conflicts.join(',') || 'none'})\n`);
        process.exitCode = 1;
      } else {
        process.stdout.write(`FTS triggers: ${fts.trigger_health}\n`);
      }
      const hooks = result.codex_hooks;
      if (hooks.installed) {
        const approved = hooks.approved === hooks.total ? 'all approved' : `${hooks.approved} of ${hooks.total} approved — open codex and run /hooks`;
        process.stdout.write(`Codex    : hooks installed, ${approved}\n`);
        // Tester #452: approved is not the same as running -- count the sessions the hooks never saw.
        const reach = result.codex_sessions_24h;
        const subagents = reach.subagent_sessions ? `, ${reach.subagent_sessions} subagent sessions excluded` : '';
        if (reach.missed === null) {
          // Tester #452 (nit): with ccmem off or in shadow the hooks run but record no session, so
          // "never reached" would blame approval for what is only the mode.
          process.stdout.write(`Codex    : last 24h ${reach.sessions} sessions${subagents}; not checked against the ccmem hooks while ccmem mode is ${reach.mode} (hooks record no session then; ccmem mode active)\n`);
        } else {
          const missed = reach.missed
            ? hooks.approved < hooks.total
              ? ' (check hook approval and the hook command)'
              : ' (check the hook command and whether this session type runs hooks)'
            : '';
          process.stdout.write(`Codex    : last 24h ${reach.sessions} sessions${subagents}, ${reach.hooks_off} requested hooks off for that run, ${reach.missed} never reached the ccmem hooks${missed}\n`);
        }
      } else if (hooks.home_exists) {
        process.stdout.write('Codex    : ccmem hooks are not installed (ccmem install codex)\n');
      }
      // #579: omp and pi, from their own session directories. Nothing is printed for an agent with no session and no
      // install: it does not run here. Review: the session header does not record the mode, so the count includes the
      // print (and pi's json) runs the adapters skip on purpose; it is labelled so, and no advice is drawn from it.
      for (const [agent, label, skippedRuns, reach] of [['omp', 'OMP      ', 'print', result.omp_sessions_24h], ['pi', 'pi       ', 'print/json', result.pi_sessions_24h]]) {
        if (reach.sessions === 0 && !reach.installed) continue;
        if (reach.missed === null) {
          process.stdout.write(`${label}: last 24h ${reach.sessions} sessions; not checked against the ccmem hooks while ccmem mode is ${reach.mode} (hooks record no session then; ccmem mode active)\n`);
        } else {
          const installed = reach.installed ? 'extension installed' : `extension not installed (ccmem install ${agent})`;
          process.stdout.write(`${label}: ${installed}; last 24h ${reach.sessions} sessions on disk (includes ${skippedRuns} runs, which ccmem skips), ${reach.sessions - reach.missed} seen by ccmem\n`);
        }
      }
      for (const { value, calls } of result.unrecognised_agents) {
        process.stdout.write(`Hooks    : ${calls} hook calls from an unrecognised agent '${value}'\n`);
      }
      // #625: an install whose recorded node is gone runs none of that agent's hooks; nothing else would say so.
      for (const { agent, node } of result.install_node_paths.filter((entry) => !entry.exists)) {
        const approve = agent === 'codex' ? ', then approve the changed hooks with /hooks in codex' : '';
        process.stdout.write(`ccmem: FAIL install ${agent}: its hooks run ${node}, which no longer exists, so every ${agent} hook fails -- fix: ccmem uninstall ${agent} && ccmem install ${agent}${approve}\n`);
        process.exitCode = 1;
      }
      // #579: sessions that start but never run the prompt hook get no per-prompt retrieval, and nothing else says so.
      for (const row of result.hook_calls_by_agent.agents.filter((entry) => entry.no_prompt_coverage)) {
        process.stdout.write(`WARN     : ${row.agent} ran ${row.session_start} session starts and 0 prompt hooks in the last ${result.hook_calls_by_agent.days} days -- none of its prompts got per-prompt memory retrieval (see #579; omp runs no prompt hook for turns another extension starts)\n`);
      }
      if (result.injections_by_agent_24h?.length) {
        const parts = result.injections_by_agent_24h.map((row) => `${row.agent ?? 'unattributed'} ${row.injections} (${row.sessions} sessions)`);
        process.stdout.write(`Injected : last 24h by agent: ${parts.join(', ')}\n`);
      }

      if (result.migrations) {
        for (const row of result.migrations) {
          process.stdout.write(
            `migration ${row.from_version}->${row.to_version} by=${row.applied_by} desc=${row.description}\n`
          );
        }
      }
    }
  } else if (verb === 'stats') {
    const result = await cmdStats(getDb(), {
      buckets: args.includes('--buckets')
    });

    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write('Tier 1   : ok injecting / retrieving (always on)\n');
      process.stdout.write(`Tier 1.5 : ok opportunistic maintenance ${result.tier15.ran ? 'ran now' : result.tier15.skipped === 'pending_migration' ? 'skipped (read-only view until migrated)' : 'already up to date'}\n`);

      if (result.tier2.alive) {
        process.stdout.write(
          `Tier 2   : ok daemon alive pid=${result.tier2.pid} host=${result.tier2.hostname} heartbeat_ms=${result.tier2.heartbeat_age_ms}\n`
        );
      } else {
        process.stdout.write(
          `Tier 2   : warn daemon not running pending summarize=${result.tier2.pending.summarize_pending} synthesis=${result.tier2.pending.weekly_synthesis} security_audit=${result.tier2.pending.security_audit} vec_backfill=${result.tier2.pending.vec_backfill}\n`
        );
      }

      process.stdout.write(
        `Semantic : ${result.semantic.status} | loaded=${result.semantic.loaded} | embedded=${result.semantic.embedded} | pending=${result.semantic.pending} | model=${result.semantic.model} | dim=${result.semantic.dim}\n`
      );
      process.stdout.write(
        `Memories : ${result.memories.active} active / ${result.memories.probation} probation / ${result.memories.quarantined} quarantine / ${result.memories.archived} archived\n`
      );
      process.stdout.write(`Trust    : avg ${result.trust.avg.toFixed(2)}\n`);
      if (result.security.quarantined > 0 || result.security.alerts_pending > 0) {
        process.stdout.write(
          `Security : ${result.security.quarantined} quarantined (${result.security.pending_sunset} pending sunset) | ${result.security.alerts_pending} cross-scope alerts pending\n`
        );
      }
      if (result.security.contradictions_pending > 0) {
        process.stdout.write(
          `Contradict: ${result.security.contradictions_pending} unacknowledged audit alerts (a record, not a to-do)\n`
        );
      }
      if (result.injection.active_count > 0 && (result.injection.never_injected_30d / result.injection.active_count) > result.injection.alert_ratio) {
        process.stdout.write(
          `Injection: ${result.injection.never_injected_30d} memories never injected in 30d (${Math.round((result.injection.never_injected_30d / result.injection.active_count) * 100)}%) — run /ccmem:admin diagnose --injections\n`
        );
      }
      if (result.promote.pending > 0) {
        process.stdout.write(
          `Promote  : ${result.promote.pending} cross-project patterns detected — run /ccmem:resurrect --promote-candidates\n`
        );
      }
      process.stdout.write(
        `Feedback : helpful ${result.feedback.helpful} / unhelpful ${result.feedback.unhelpful} / unknown ${result.feedback.unknown} (last 14d)\n`
      );
      if (result.synthesis.consolidated_active > 0) {
        process.stdout.write(
          `Synthesis: ${result.synthesis.consolidated_active} consolidated active (${result.synthesis.acceptance_rate}% acceptance rate, last 30d)\n`
        );
      }
      if (!result.tuning.insufficient && result.tuning.suggestion_count > 0) {
        process.stdout.write(
          `Tuning  : ${result.tuning.suggestion_count} suggestions available — run /ccmem:admin diagnose --tuning\n`
        );
      }
    }
  } else if (verb === 'promote') {
    const readLine = createStdinLineReader();
    const id = args.find((arg) => !arg.startsWith('--')) ?? null;
    const global = args.includes('--global');
    const result = await cmdPromote(getDb(), {
      id,
      global,
      confirm: (mem) => {
        if (global) {
          process.stdout.write(
            `Promote to GLOBAL (visible in every project):\n  "${mem.content}"\nType PROMOTE GLOBAL to confirm: `
          );
        } else {
          process.stdout.write(`Promote episode→rule (project):\n  "${mem.content}"\nType PROMOTE to confirm: `);
        }

        return readLine();
      }
    });

    if (result.status === 'not_found') {
      process.stderr.write('ccmem: memory not found\n');
      process.exitCode = 2;
    } else if (result.status === 'blocked') {
      process.stderr.write('ccmem: BLOCKED — cannot promote dangerous/secret memory to global\n');
      process.exitCode = 78;
    } else if (result.status === 'unsupported') {
      process.stderr.write(`ccmem: ${result.reason}\n`);
      process.exitCode = 64;
    } else if (result.status === 'cancelled') {
      process.stdout.write('ccmem: cancelled\n');
    } else {
      process.stdout.write(`ccmem: promoted memory #m${result.id}\n`);
    }
  } else if (verb === 'resurrect') {
    const readLine = createStdinLineReader();
    const result = await cmdResurrect(getDb(), {
      cwd: process.cwd(),
      limit: getOptionValue('--limit'),
      quarantined: args.includes('--quarantined'),
      alerts: args.includes('--alerts'),
      revalidation: args.includes('--revalidation'),
      contradictions: args.includes('--contradictions'),
      promoteCandidates: args.includes('--promote-candidates'),
      all: args.includes('--all'),
      merge: async (_row, outcome) => {
        process.stdout.write('  merging via LLM...\n');
        if (!outcome?.merge_possible) {
          if (outcome?.error) {
            process.stderr.write(`ccmem: merge failed (${outcome.error}) — try a/b/B instead\n`);
          } else {
            process.stdout.write(`  LLM says merge not possible: ${outcome?.reason ?? 'unknown'}\n`);
            process.stdout.write('  Falling back to a/b/B/s menu.\n');
          }
          return { action: 'skip' };
        }
        process.stdout.write(`  Merged: "${outcome.merged_content}"\n`);
        process.stdout.write('  Accept? [y/N]: ');
        const confirm = readLine().trim().toLowerCase();
        if (confirm !== 'y') {
          process.stdout.write('  cancelled — alert not acknowledged\n');
          return { action: 'skip' };
        }
        return { action: 'merged' };
      },
      decide: (row) => {
        if (args.includes('--alerts')) {
          process.stdout.write(
            `[alert#${row.id}] similarity=${Number(row.similarity ?? 0).toFixed(2)} detected ${formatAgeDays(row.detected_at)}\n` +
            `  GLOBAL  [m${row.global_mem_id}] ${row.global_type} trust=${Number(row.global_trust_score ?? 0).toFixed(2)} ${row.global_content ?? ''}\n` +
            `  PROJECT [m${row.project_mem_id}] ${row.project_type} trust=${Number(row.project_trust_score ?? 0).toFixed(2)} (${row.project_key}) ${row.project_content ?? ''}\n` +
            `  evidence: ${row.evidence ?? ''}\n` +
            '  [G]keep-global / [P]keep-project / [B]keep-both / [X]forget-both / [s]kip: '
          );
          return readLine();
        }

        if (args.includes('--revalidation')) {
          process.stdout.write(
            `[m${row.id}] ${row.type}|${row.scope} trust=${Number(row.trust_score ?? 0).toFixed(2)}${Number(row.pinned ?? 0) === 1 ? ' ★pinned' : ''}\n` +
            `  flagged ${formatAgeDays(row.flag_ts)} — ${row.trigger_pattern ?? 'unknown pattern'}\n` +
            `  flag reason: ${row.flag_reason ?? 'unknown'}\n` +
            `  content: ${row.content}\n` +
            '  [k]eep / [f]orget / [q]uarantine / [s]kip: '
          );
          return readLine();
        }

        if (args.includes('--contradictions')) {
          const reason = (() => {
            try {
              return JSON.parse(row.evidence ?? '{}')?.llm_reason ?? '';
            } catch {
              return '';
            }
          })();
          process.stdout.write(
            `[alert#${row.id}] cosine=${Number(row.cosine_similarity ?? 0).toFixed(2)} detected ${formatAgeDays(row.detected_at)}\n` +
            `  A [m${row.mem_id_a}] ${row.type_a} trust=${Number(row.trust_a ?? 0).toFixed(2)}\n` +
            `    ${row.content_a ?? ''}\n` +
            `  B [m${row.mem_id_b}] ${row.type_b} trust=${Number(row.trust_b ?? 0).toFixed(2)}\n` +
            `    ${row.content_b ?? ''}\n` +
            `${reason ? `  reason: ${reason}\n` : ''}` +
            '  [a]keep-A / [b]keep-B / [B]keep-both / [m]merge / [s]kip: '
          );
          return readLine();
        }

        if (args.includes('--quarantined')) {
          process.stdout.write(
            `[m${row.id}] ${row.type}|${row.scope} trust=${Number(row.trust_score ?? 0).toFixed(2)} quarantined ${formatAgeDays(row.quarantined_at)}\n` +
            `  reason: ${row.reason ?? 'unknown'}\n` +
            `  ${row.content}\n` +
            '  [k]eep / [f]orget / [s]kip: '
          );
          return readLine();
        }

        if (args.includes('--promote-candidates')) {
          process.stdout.write(
            `[candidate#${row.candidate_id}] detected ${formatAgeDays(row.detected_at)}\n` +
            `  [m${row.mem_id}] ${row.type}|project:${row.project_key} trust=${Number(row.trust_score ?? 0).toFixed(2)}\n` +
            `    ${String(row.content ?? '').slice(0, 100)}\n` +
            `  Similar in ${Array.isArray(row.similar) ? row.similar.length : 0} other project(s):\n`
          );
          for (const similar of (row.similar ?? []).slice(0, 5)) {
            process.stdout.write(
              `    project:${similar.project_key} [m${similar.mem_id}] cosine=${Number(similar.cosine ?? 0).toFixed(3)}\n`
            );
          }
          process.stdout.write('  [p]romote to global / [d]ismiss / [s]kip: ');
          return readLine();
        }

        process.stdout.write(
          `[m${row.id}] ${row.type}|${row.scope} trust=${row.trust_score.toFixed(2)}\n  ${row.content}\n  [k]eep / [f]orget / [s]kip: `
        );
        return readLine();
      }
    });

    if (!result.items.length) {
      if (result.mode === 'quarantined') {
        process.stdout.write('ccmem: no quarantined memories\n');
      } else if (result.mode === 'alerts') {
        process.stdout.write('ccmem: no pending cross-scope alerts\n');
      } else if (result.mode === 'revalidation') {
        process.stdout.write('ccmem: no revalidation flags pending\n');
      } else if (result.mode === 'contradictions') {
        process.stdout.write('ccmem: no contradictions detected\n');
      } else if (result.mode === 'promote_candidates') {
        process.stdout.write('ccmem: no cross-project patterns detected\n');
      }
    } else if (result.mode === 'alerts') {
      const counts = result.items.reduce((acc, item) => {
        acc[item.action] = (acc[item.action] ?? 0) + 1;
        return acc;
      }, {});
      process.stdout.write(
        `ccmem: alerts keep_global=${counts.keep_global ?? 0} keep_project=${counts.keep_project ?? 0} keep_both=${counts.keep_both ?? 0} forget_both=${counts.forget_both ?? 0} skipped=${counts.skip ?? 0}\n`
      );
    } else if (result.mode === 'revalidation') {
      const counts = result.items.reduce((acc, item) => {
        acc[item.action] = (acc[item.action] ?? 0) + 1;
        return acc;
      }, {});
      process.stdout.write(
        `ccmem: revalidation keep=${counts.keep ?? 0} forget=${counts.forget ?? 0} quarantine=${counts.quarantine ?? 0} skipped=${counts.skip ?? 0}\n`
      );
    } else if (result.mode === 'contradictions') {
      const counts = result.items.reduce((acc, item) => {
        acc[item.action] = (acc[item.action] ?? 0) + 1;
        return acc;
      }, {});
      process.stdout.write(
        `ccmem: contradictions keep_a=${counts.keep_a ?? 0} keep_b=${counts.keep_b ?? 0} keep_both=${counts.keep_both ?? 0} merged=${counts.merged ?? 0} skipped=${counts.skip ?? 0}\n`
      );
    } else if (result.mode === 'promote_candidates') {
      const counts = result.items.reduce((acc, item) => {
        acc[item.action] = (acc[item.action] ?? 0) + 1;
        return acc;
      }, {});
      process.stdout.write(
        `ccmem: promote_candidates promote=${counts.promote ?? 0} dismiss=${counts.dismiss ?? 0} blocked=${counts.blocked ?? 0} skipped=${counts.skip ?? 0}\n`
      );
    } else {
      const kept = result.items.filter((item) => item.action === 'keep').length;
      const forgotten = result.items.filter((item) => item.action === 'forget').length;
      const skipped = result.items.filter((item) => item.action === 'skip').length;
      process.stdout.write(`ccmem: resurrected ${kept}, archived ${forgotten}, skipped ${skipped}\n`);
    }
  }
} catch (error) {
  const message = error?.message ?? String(error);
  const usage = error instanceof CliUsageError || error instanceof ImportDocumentError;
  const release = verb === 'admin' && args[0] === 'release';
  const diagnose = verb === 'admin' && args[0] === 'diagnose' && fileDiagnose;
  const json = ((release && ['list', 'show', 'status'].includes(args[1])) || diagnose)
    && args.includes('--json');
  if (json) {
    process.stdout.write(`${JSON.stringify({ status: usage ? 'invalid_arguments' : 'failed', error: message })}\n`);
  } else {
    process.stderr.write(`ccmem: ${message}\n`);
    if (usage && release) process.stderr.write(`usage: ${RELEASE_USAGE}\n`);
    if (!usage && !(error instanceof ConfigError)) {
      process.stderr.write('ccmem: run `ccmem admin diagnose` to check the database, the daemon and the installs (CCMEM_DEBUG=1 shows the stack)\n');
    }
    if (!usage && process.env.CCMEM_DEBUG === '1' && error?.stack) process.stderr.write(`${error.stack}\n`);
  }
  process.exitCode = usage ? 64 : 1;
} finally {
  closeDb();
}
