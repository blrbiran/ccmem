import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAudit } from '../lib/audit.mjs';
import { loadConfig } from '../lib/config.mjs';
import { getSchemaVersion } from '../lib/db.mjs';

// #581: the files whose bytes are the running daemon's code. Recorded as a stamp at startup so
// status can tell when the running process predates the code on disk (a pure fix with no
// migration never trips the schema-only self-restart). The first version stamped main.mjs alone,
// so a fix in loop.mjs or lib/ (#496) read as fresh; the stamp now covers every file the daemon
// loads -- scripts/daemon, scripts/lib, scripts/migrations and config.default.json -- and not
// offline tools such as scripts/analysis.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAMPED_DIRS = ['scripts/daemon', 'scripts/lib', 'scripts/migrations'];
const STAMPED_FILES = ['config.default.json'];

function walk(dir, out) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile() && /\.(mjs|sql)$/.test(entry.name)) out.push(path);
  }
}

/** The daemon's code stamp: newest mtime, total size and file count over the files it loads; null when none is readable. */
export function daemonCodeStamp(root = REPO_ROOT) {
  const files = [];
  for (const dir of STAMPED_DIRS) walk(join(root, dir), files);
  for (const file of STAMPED_FILES) files.push(join(root, file));
  let mtimeMs = 0;
  let size = 0;
  let count = 0;
  for (const file of files) {
    try {
      const stat = statSync(file);
      mtimeMs = Math.max(mtimeMs, stat.mtimeMs);
      size += stat.size;
      count += 1;
    } catch {
      // A file that vanished between the walk and the stat is simply not counted.
    }
  }
  return count === 0 ? null : { mtime_ms: mtimeMs, size, files: count };
}

let pendingRestart = null;

function defaultSignalSelfRestart() {
  try {
    process.kill(process.pid, 'SIGTERM');
  } catch {
    process.exit(0);
  }
}

export function getStartupSchemaVersion(db) {
  return Number(getSchemaVersion(db) ?? 0);
}

export function writeDaemonStartupState(db, startupVersion, pid = process.pid) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('daemon_startup_schema_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(String(startupVersion), now);
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('daemon_startup_pid', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(String(pid), now);
  // #581: record the code stamp too, so status can name a process running pre-fix code.
  const stamp = daemonCodeStamp();
  db.prepare(
    `INSERT INTO config_kv (key, value, set_at)
     VALUES ('daemon_startup_code_stamp', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
  ).run(JSON.stringify(stamp), now);
}

export function checkSchemaStaleness(db, startupVersion) {
  if (loadConfig().daemon?.self_restart_on_schema_mismatch === false) {
    return { stale: false, current_version: startupVersion, startup_version: startupVersion };
  }

  const currentVersion = Number(getSchemaVersion(db) ?? 0);
  return {
    stale: currentVersion !== startupVersion,
    current_version: currentVersion,
    startup_version: startupVersion
  };
}

export function scheduleGracefulRestart(db, schemaResult, daemonInfo, { now = Date.now, signal = defaultSignalSelfRestart } = {}) {
  if (pendingRestart) {
    return { will_restart: true, immediate: false, deferred_reason: 'already_scheduled' };
  }

  pendingRestart = {
    scheduled_at: now(),
    startup_version: schemaResult.startup_version,
    current_version: schemaResult.current_version,
    pid: daemonInfo.pid,
    uptime_sec: daemonInfo.uptimeSec
  };

  if (daemonInfo.currentTaskId == null) {
    writeAudit(db, 'daemon_self_restart', null, {
      from_version: schemaResult.startup_version,
      to_version: schemaResult.current_version,
      daemon_pid: daemonInfo.pid,
      daemon_uptime_sec: daemonInfo.uptimeSec,
      in_flight_task_id: null,
      in_flight_task_type: null,
      waited_ms: 0
    });
    pendingRestart = null;
    signal();
    return { will_restart: true, immediate: true, deferred_reason: null };
  }

  return {
    will_restart: true,
    immediate: false,
    deferred_reason: `in_flight:${daemonInfo.currentTaskType}#${daemonInfo.currentTaskId}`
  };
}

export function checkPendingRestart(db, startupCtx, justFinishedTask, { now = Date.now, signal = defaultSignalSelfRestart } = {}) {
  if (!pendingRestart) {
    return { restarted: false };
  }

  writeAudit(db, 'daemon_self_restart', null, {
    from_version: pendingRestart.startup_version,
    to_version: Number(getSchemaVersion(db) ?? pendingRestart.current_version),
    daemon_pid: startupCtx.pid,
    daemon_uptime_sec: Math.floor((now() - startupCtx.startedAt) / 1000),
    in_flight_task_id: justFinishedTask?.id ?? null,
    in_flight_task_type: justFinishedTask?.type ?? null,
    waited_ms: now() - pendingRestart.scheduled_at
  });

  pendingRestart = null;
  signal();
  return { restarted: true };
}

export function _resetForTest() {
  pendingRestart = null;
}
