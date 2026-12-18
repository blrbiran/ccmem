import { readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAudit } from '../lib/audit.mjs';
import { loadConfig } from '../lib/config.mjs';
import { getSchemaVersion, latestMigrationVersion } from '../lib/db.mjs';
import { getCurrentLink, getDataRoot } from '../lib/paths.mjs';

// #581: the files whose bytes are the running daemon's code. Recorded as a stamp at startup so
// status can tell when the running process predates the code on disk (a pure fix with no
// migration never trips the schema-only self-restart). The first version stamped main.mjs alone,
// so a fix in loop.mjs or lib/ (#496) read as fresh; the stamp now covers every file the daemon
// loads -- scripts/daemon, scripts/lib, scripts/migrations and config.default.json -- and not
// offline tools such as scripts/analysis.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function realpathOrNull(file) {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}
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
  return count === 0 ? null : { mtime_ms: mtimeMs, size, files: count, root: realpathOrNull(root) ?? root };
}

/** #686: whether this process was started through `<dataRoot>/current` (argv keeps the link path; import.meta.url does not). */
export function launchedViaCurrent(entry = process.argv[1], link = getCurrentLink()) {
  return typeof entry === 'string' && (entry === link || entry.startsWith(`${link}${sep}`));
}

/** The stamp a daemon records at startup: its loaded code plus whether a release switch should move it. */
export function startupCodeStamp(entry = process.argv[1]) {
  const stamp = daemonCodeStamp();
  return stamp === null ? null : { ...stamp, via_current: launchedViaCurrent(entry) };
}

/**
 * The tree a daemon with this startup stamp should be running now: `realpath(current)` when it was started through
 * current, else the tree it loaded (#581's original rule, so a legacy plist naming a checkout never restart-loops on a
 * `current` that points elsewhere). Null when current does not resolve.
 */
export function liveCodeRoot(startup) {
  if (startup?.via_current) return realpathOrNull(getCurrentLink());
  return startup?.root ?? REPO_ROOT;
}

/** Published release trees are immutable (#685), so their stamp cannot change and need not be walked. */
function isPublishedRelease(root) {
  const releases = realpathOrNull(join(getDataRoot(), 'releases'));
  return releases !== null && root.startsWith(`${releases}${sep}`);
}

// #581 (human ruling 2026-12-02, Orca session b1bc857e: restart on its own, not only report STALE): a daemon whose code on
// disk changed restarts itself once the change has settled -- the same stamp seen for CODE_SETTLE_MS, so a checkout still
// being written is not loaded half-way -- and only when the new code needs no migration the database has not had (a
// daemon started on such code refuses to run; the stale one at least keeps working, and status names the migration).
export const CODE_SETTLE_MS = 120_000;

const sameStamp = (a, b) => a != null && b != null && a.mtime_ms === b.mtime_ms && a.size === b.size && a.files === b.files;

/**
 * Pure: given the stamp the daemon started with, the stamp now, the last stamp seen changing (and when), decide.
 * Returns { restart, reason, seen } -- `seen` is the {stamp, at} to carry into the next call.
 */
export function codeRestartDecision({ startup, current, seen = null, now, schemaVersion, latestMigration, enabled = true, settleMs = CODE_SETTLE_MS }) {
  // #686: `current` moved to another tree. The switch was one rename of a complete tree, so there is nothing to settle.
  if (enabled && startup?.root != null && current?.root != null && startup.root !== current.root) {
    if (latestMigration != null && schemaVersion != null && latestMigration > schemaVersion) return { restart: false, reason: 'migration-pending', seen: null };
    return { restart: true, reason: 'code-root-changed', seen: null };
  }
  if (!enabled || startup == null || current == null || sameStamp(startup, current)) return { restart: false, reason: null, seen: null };
  const next = seen != null && sameStamp(seen.stamp, current) ? seen : { stamp: current, at: now };
  if (now - next.at < settleMs) return { restart: false, reason: 'settling', seen: next };
  if (latestMigration != null && schemaVersion != null && latestMigration > schemaVersion) return { restart: false, reason: 'migration-pending', seen: next };
  return { restart: true, reason: 'code-changed', seen: next };
}

/** The production wiring of codeRestartDecision for main.mjs's heartbeat. */
export function checkCodeStaleness(db, startupStamp, seen, now = Date.now()) {
  const root = liveCodeRoot(startupStamp);
  if (root === null) return { restart: false, reason: 'current-unresolvable', seen };
  const sameRoot = root === startupStamp?.root;
  const current = !sameRoot ? { root } : isPublishedRelease(root) ? startupStamp : daemonCodeStamp(root);
  return codeRestartDecision({
    startup: startupStamp,
    current,
    seen,
    now,
    schemaVersion: Number(getSchemaVersion(db) ?? 0),
    // The migrations the code it would restart onto needs, not the ones this process shipped with.
    latestMigration: latestMigrationVersion(join(root, 'scripts', 'migrations')),
    enabled: loadConfig().daemon?.self_restart_on_code_change !== false
  });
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
  const stamp = startupCodeStamp();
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
    reason: schemaResult.reason ?? null,
    scheduled_at: now(),
    startup_version: schemaResult.startup_version,
    current_version: schemaResult.current_version,
    pid: daemonInfo.pid,
    uptime_sec: daemonInfo.uptimeSec
  };

  if (daemonInfo.currentTaskId == null) {
    writeAudit(db, 'daemon_self_restart', null, {
      ...(schemaResult.reason ? { reason: schemaResult.reason } : {}),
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
    ...(pendingRestart.reason ? { reason: pendingRestart.reason } : {}),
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
