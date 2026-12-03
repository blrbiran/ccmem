import { maybeRespawnContainerFallback } from './admin/daemon.mjs';
import { loadConfig } from './config.mjs';
import { getMode } from './mode.mjs';
import { writeAudit } from './audit.mjs';
import { pruneDecisionMetrics } from './metrics.mjs';
import { revalidationAuditCore } from './revalidation.mjs';
import { markLeaseComplete, pruneTaskRuns, RAN_BY, tryClaimLease } from './task-runs.mjs';

function dayKey(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-');
}

let inflightLazy = false;

export function runSessionStartMiniPrelude(db) {
  const today = dayKey(new Date());
  if (!tryClaimLease(db, 'tier1_5_mini_prelude', today, RAN_BY.OPPORTUNISTIC)) {
    return false;
  }

  const cfg = loadConfig();
  db.prepare(
    `DELETE FROM recent_injections
     WHERE created_at < ?`
  ).run(Date.now() - (cfg.recent_injections.retention_days * 86400000));

  // config_kv is the one table with no retention logic of its own, and the
  // L2.5 probe's per-session l25_probe_last_idx:<sessionId> keys are the
  // first per-session-cardinality rows ever written there — left alone they
  // accumulate one row per session forever. Piggyback on the same retention
  // window as recent_injections since it is the closest analogue.
  db.prepare(
    `DELETE FROM config_kv WHERE key LIKE 'l25_probe_last_idx:%' AND set_at < ?`
  ).run(Date.now() - (cfg.recent_injections.retention_days * 86400000));

  db.prepare(
    `DELETE FROM recent_injections
     WHERE id IN (
       SELECT id
       FROM (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY session_id
                  ORDER BY created_at DESC, id DESC
                ) AS rn
         FROM recent_injections
       )
       WHERE rn > ?
     )`
  ).run(cfg.recent_injections.max_per_session);

  const leaseCutoff = Date.now() - 30 * 86400000;
  pruneTaskRuns(db, leaseCutoff, dayKey(new Date(leaseCutoff)));

  markLeaseComplete(db, 'tier1_5_mini_prelude', today);
  return true;
}

export function maybeRunTier15(db) {
  // #593: a store the code is ahead of is opened read-only for the CLI's diagnostic verbs. Maintenance writes (a lease,
  // retention DELETEs, audit rows), so it waits for `ccmem admin migrate` instead of failing on the read-only connection
  // and being reported as "already up to date".
  if (db.pendingMigration !== undefined) {
    return { ran: false, skipped: 'pending_migration' };
  }
  const mode = getMode(db);
  if (mode === 'off') {
    return { ran: false, skipped: 'mode_off' };
  }

  try {
    maybeRespawnContainerFallback(db);
  } catch {
    // non-critical prelude recovery
  }

  if (inflightLazy) {
    return { ran: false, skipped: 'inflight' };
  }

  const today = dayKey(new Date());
  if (!tryClaimLease(db, 'tier1_5_maintenance', today, RAN_BY.OPPORTUNISTIC)) {
    return { ran: false, skipped: 'lease_taken' };
  }

  inflightLazy = true;
  const cfg = loadConfig();
  const now = Date.now();
  const suppressAudit = mode === 'shadow';

  try {
    db.prepare(
      `DELETE FROM recent_injections
       WHERE created_at < ?`
    ).run(now - (cfg.recent_injections.retention_days * 86400000));

    // See runSessionStartMiniPrelude above for why this piggybacks on
    // recent_injections' retention window.
    db.prepare(
      `DELETE FROM config_kv WHERE key LIKE 'l25_probe_last_idx:%' AND set_at < ?`
    ).run(now - (cfg.recent_injections.retention_days * 86400000));

    // Decision data is unbounded by design (retention_days: 0) — pruning
    // here only fires if a user explicitly opted into bounded retention.
    const decisionCfg = cfg.metrics?.decision_data;
    if (decisionCfg?.retention_days > 0) {
      // pruneDecisionMetrics propagates I/O failures on purpose (a prune that
      // cannot run is a fact the operator needs), but it is opt-in housekeeping
      // and must not take the rest of tier-1.5 maintenance down with it — a
      // throw here would skip markLeaseComplete and strand the day's lease.
      try {
        pruneDecisionMetrics(decisionCfg, now - (decisionCfg.retention_days * 86400000));
      } catch (error) {
        process.stderr.write(`ccmem: decision-data prune failed (${String(error?.message ?? error).slice(0, 120)}) — stream left intact, retention not applied\n`);
      }
    }

    pruneTaskRuns(db, now - 30 * 86400000, dayKey(new Date(now - 30 * 86400000)));

    try {
      revalidationAuditCore(db, { trigger: 'lazy', suppressAudit });
    } catch (error) {
      writeAudit(db, 'revalidation_lazy_error', null, {
        error: String(error?.message ?? error).slice(0, 200)
      });
    }

    markLeaseComplete(db, 'tier1_5_maintenance', today);
    return { ran: true };
  } finally {
    inflightLazy = false;
  }
}
