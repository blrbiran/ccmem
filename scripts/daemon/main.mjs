import os from 'node:os';
import { ignoreClosedPipes } from '../lib/closed-pipe.mjs';
import { ConfigError, loadConfig } from '../lib/config.mjs';
import { autoRepairLegacySchema } from '../lib/admin/auto-schema-repair.mjs';
import { MIGRATION_REMEDY, getDataRoot, getDbPath, openDb, pendingMigrations } from '../lib/db.mjs';
import { clearMigrationMarker, failedForThisCode, readMigrationMarker, writeMigrationMarker } from './migration-marker.mjs';
import { getProvider } from '../lib/embedding/provider.mjs';
import { currentEmbeddingSig } from '../lib/embedding/signature.mjs';
import { recordDaemonStart } from './crash-guard.mjs';
import { acquireDaemonLock, refreshHeartbeat, releaseDaemonLock } from './lock.mjs';
import { dispatchTask } from './dispatch.mjs';
import { startHookService } from './hook-service-host.mjs';
import { enqueueVecBackfill, pendingEmbeddings } from './tasks/vec-backfill.mjs';
import {
  checkCodeStaleness,
  checkPendingRestart,
  checkSchemaStaleness,
  startupCodeStamp,
  getStartupSchemaVersion,
  scheduleGracefulRestart,
  writeDaemonStartupState
} from './self-restart.mjs';
import { mainLoop, reclaimOrphanedTasks } from './loop.mjs';
import { sweepSummarizeBacklog } from './tasks/summarize-queue.mjs';

function semanticRuntimeEnabled(db) {
  const cfg = loadConfig();
  const kv = db.prepare(`SELECT value FROM config_kv WHERE key = 'embedding.enabled'`).get()?.value ?? null;
  return kv != null ? kv === 'true' : Boolean(cfg.embedding?.enabled);
}

async function warmSemanticProvider(db) {
  if (!semanticRuntimeEnabled(db)) {
    return;
  }

  const cfg = loadConfig();
  let provider = null;
  try {
    provider = getProvider(cfg);
    await provider?.load?.();
  } catch {}

  // Signature-aware: after migration 016, every pre-v0.13 row has
  // embedding_sig IS NULL. A NULL-only pending count would see "0 pending"
  // on a store that is fully embedded but entirely stale, never queue
  // vec_backfill, and leave semantic retrieval silently degraded to
  // lexical-only forever — the exact failure mode this task exists to fix.
  if (pendingEmbeddings(db, currentEmbeddingSig(provider, cfg)) <= 0) {
    return;
  }

  enqueueVecBackfill(db);
}

ignoreClosedPipes();

// Before anything claims a resource: launchd restarts an exiting daemon forever
// (KeepAlive), so a daemon that dies during startup writes one more line into
// daemon.err.log every ThrottleInterval — indefinitely. Past the hourly limit,
// say so in one line and exit. `admin daemon install` / `restart` clear this
// history: those are explicit starts, not a crash loop.
let startRecord = null;
try {
  startRecord = recordDaemonStart();
} catch (error) {
  process.stderr.write(`ccmem: daemon start-history unavailable (${error.message}); continuing without the crash-loop guard\n`);
}
if (startRecord && !startRecord.allowed) {
  process.stderr.write(
    `ccmem: daemon not starting — ${startRecord.starts} starts in the last hour (limit ${startRecord.limit}); refusing to crash-loop. Fix the cause, then run \`ccmem admin daemon install\` or \`restart\`. State: ${startRecord.statePath}\n`
  );
  process.exit(1);
}

// Read the config before anything else claims a resource. launchd restarts a
// daemon that exits, so a broken config file is written to daemon.err.log over
// and over — a raw stack there is unreadable, and dying after acquireDaemonLock
// churns the lock row on every retry for no reason. Starting on DEFAULT_CONFIG
// instead is not an option: it would run transformers-local against a store of
// openai vectors and rebuild Finding 12 silently.
try {
  loadConfig();
} catch (error) {
  if (!(error instanceof ConfigError)) {
    throw error;
  }

  process.stderr.write(`ccmem: daemon not starting — ${error.message}\n`);
  process.exit(1);
}

// #581: the code this process loaded, compared on every heartbeat (checkCodeStaleness). Spec 2026-12-20 §3.2 step 1:
// computed before the store opens, because it is also the code identity a failed migration is recorded against.
const startupCode = startupCodeStamp();

// Spec 2026-12-20-daemon-applies-migrations rev3 §3.2: the daemon applies pending migrations before it claims the lock.
// A stop that arrives meanwhile does not kill the migration (node:sqlite runs it synchronously; the flag is read after).
let stopBeforeLock = false;
const onEarlyStop = () => { stopBeforeLock = true; };
process.on('SIGTERM', onEarlyStop);
const pending = pendingMigrations();
let db;
if (pending?.populated && pending.pending.length > 0) {
  const { from, to } = pending;
  const failed = failedForThisCode(readMigrationMarker(), { from, to, code: startupCode });
  if (failed) {
    process.stderr.write(`ccmem: daemon not starting — migration ${from} → ${to} failed earlier on this code (${failed.error}); fix the cause, then ${MIGRATION_REMEDY}\n`);
    process.exit(1);
  }
  writeMigrationMarker({ state: 'running', pid: process.pid, hostname: os.hostname(), from, to, code: startupCode, started_at: Date.now() });
  const migrationReport = {};
  try {
    db = openDb({ migrate: true, by: 'daemon', self: process.pid, migrationReport });
  } catch (error) {
    // Only a failure inside the migration is kept from being retried; a live daemon or a busy store is transient (§3.4).
    if (error?.migrationFailed) {
      writeMigrationMarker({ state: 'failed', pid: process.pid, hostname: os.hostname(), from, to, code: startupCode, started_at: Date.now(), error: String(error?.message ?? error) });
    } else if (readMigrationMarker()?.pid === process.pid) {
      // Transient (a live daemon, a busy store): only this start's own record goes, never another starter's.
      clearMigrationMarker();
    }
    process.stderr.write(`ccmem: daemon not starting — schema migration ${from} → ${to}: ${error?.message ?? error}\n`);
    process.exit(1);
  }
  clearMigrationMarker();
  if (migrationReport.to !== undefined) {
    process.stderr.write(`ccmem: schema migrated ${migrationReport.from} → ${migrationReport.to} (backup ${migrationReport.backup ?? 'none'})\n`);
  }
} else {
  db = openDb();
}
// A signal handler runs on the event loop: give a SIGTERM that arrived during the synchronous migration its turn before the
// early handler goes, or the signal is dropped (review B1 of the implementation).
await new Promise((resolve) => setImmediate(resolve));
process.off('SIGTERM', onEarlyStop);
if (stopBeforeLock) {
  db.close();
  process.exit(0);
}
let currentTask = null;
let stop = false;
let timer = null;
// #656 Correction: the credential this process owns, null until acquireDaemonLock returns.
// A SIGTERM in that window issues no SQL release at all — the row, if it already exists, is
// not proven ours, and releasing by pid alone is how a stop deletes a successor's row.
let ownerCredential = null;
// Spec 2026-12-09-warm-hook-service-design.md: the warm hook service, started once the lock is ours.
let hookService = null;

// Installed before the lock is taken: stop/restart signal as soon as the lock
// row appears, and a daemon killed by SIGTERM's default action in between kept
// its lock row, so stop waited out its budget and reported stop_timeout.
// After acquisition releaseDaemonLock deletes only this acquisition's row.
// Released at most once: SIGTERM and the main loop's finally can both reach it once a hook-service drain is awaited.
let released = false;
function releaseAndClose(onError) {
  if (released) return;
  released = true;
  if (ownerCredential) {
    try {
      releaseDaemonLock(db, ownerCredential);
    } catch (error) {
      onError(error);
    }
  }
  db.close();
}
process.on('SIGTERM', () => {
  stop = true;
  clearInterval(timer);
  // Someone else took over: that row is a live daemon's, and deleting it would stop it.
  const finish = () => {
    releaseAndClose((error) => process.stderr.write(`ccmem: lock not released on SIGTERM (${error.message})\n`));
    process.exit(0);
  };
  // Stop accepting hook requests and let the one in flight finish before the lock goes (review finding 1).
  if (hookService) hookService.stop().finally(finish);
  else finish();
});

ownerCredential = acquireDaemonLock(db).credential;
// Spec 2026-12-19-daemon-schema-repair-design.md rev2: constraint-only drift of memory_feedback / tasks is rebuilt to the
// shipped definition here, holding the lock and before the heartbeat or hook service start; it never stops the daemon.
{
  const repaired = autoRepairLegacySchema(db, { dbPath: getDbPath(), owner: ownerCredential });
  if (repaired !== null) process.stderr.write(`ccmem: legacy schema repair ${repaired.status}${repaired.reason ? ` (${repaired.reason})` : ''}${repaired.error ? `: ${repaired.error}` : ''}\n`);
}
// Must run before warmSemanticProvider: its vec_backfill re-queue guard counts
// 'running' rows, so a leftover orphan would suppress the queue for good.
const reclaimed = reclaimOrphanedTasks(db);
if (reclaimed > 0) {
  process.stderr.write(`ccmem: reclaimed ${reclaimed} task(s) left running by a previous daemon\n`);
}
// Transcript cursor R2.1: every session whose cursor is behind its target is queued again -- a reclaimed summarize
// task resumes at its cursor, and nothing depends on a row surviving a restart.
sweepSummarizeBacklog(db);
const startedAt = Date.now();
const startupVersion = getStartupSchemaVersion(db);
writeDaemonStartupState(db, startupVersion, process.pid);
let codeSeen = null;
await warmSemanticProvider(db);
if (loadConfig().hook_service?.enabled === true) {
  hookService = startHookService({ root: getDataRoot(), dbPath: getDbPath() });
}

const heartbeatIntervalMs = Number(loadConfig().daemon?.self_restart_check_interval_ms ?? 20000);
timer = setInterval(() => {
  try {
    refreshHeartbeat(db, ownerCredential);
  } catch (error) {
    // #656: another daemon took the store over. Wind down instead of throwing out of a
    // timer (an uncaught exception here would kill the process mid-task) and instead of
    // refreshing a heartbeat that is no longer ours.
    process.stderr.write(`ccmem: daemon stopping — ${error.message}\n`);
    stop = true;
    clearInterval(timer);
    return;
  }
  const stale = checkSchemaStaleness(db, startupVersion);
  if (!stale.stale) {
    // #581: no schema change, but the code on disk may have moved on; restart onto it once settled and migration-free.
    try {
      const code = checkCodeStaleness(db, startupCode, codeSeen);
      codeSeen = code.seen;
      if (code.restart) {
        scheduleGracefulRestart(db, { startup_version: startupVersion, current_version: startupVersion, reason: code.reason }, {
          pid: process.pid,
          uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
          currentTaskId: currentTask?.id ?? null,
          currentTaskType: currentTask?.type ?? null
        });
      }
    } catch (error) {
      process.stderr.write(`ccmem: code freshness check failed (${error?.message ?? error})\n`);
    }
    return;
  }

  scheduleGracefulRestart(db, stale, {
    pid: process.pid,
    uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
    currentTaskId: currentTask?.id ?? null,
    currentTaskType: currentTask?.type ?? null
  });
}, heartbeatIntervalMs);

try {
  await mainLoop(
    db,
    () => stop,
    async (loopDb, task) => {
      currentTask = { id: task.id, type: task.type };
      try {
        return await dispatchTask(loopDb, task);
      } finally {
        currentTask = null;
      }
    },
    {
      afterTask: async (task) => {
        checkPendingRestart(
          db,
          { startupVersion, pid: process.pid, startedAt },
          { id: task.id, type: task.type }
        );
      }
    }
  );
} finally {
  clearInterval(timer);
  await hookService?.stop();
  releaseAndClose((error) => process.stderr.write(`ccmem: lock not released on exit (${error.message})\n`));
}
