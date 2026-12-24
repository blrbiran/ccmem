import { loadConfig } from '../../lib/config.mjs';
import { writeAudit } from '../../lib/audit.mjs';
import { writeMetricsDailyRollup } from '../../lib/metrics-rollup.mjs';
import { revalidationAuditCore } from '../../lib/revalidation.mjs';
import { optimizeFts, pruneMigrationBackups, runInTransaction } from '../../lib/db.mjs';
import { archiveFlaggedInTxn, changeDecayStatus, changeDecayStatusInTxn, flagForExpiryInTxn, UNARCHIVED } from '../../lib/lifecycle.mjs';
import { runRetention } from '../../lib/retention.mjs';
import { runTrustExpiryRepairOnce } from '../../lib/repair-trust-expiry.mjs';
import { runWrappedContentRepairOnce } from '../../lib/repair-wrapped-content.mjs';
import { rederiveTrust } from '../../lib/trust.mjs';
import { runDatingPass } from '../../lib/expiry.mjs';
import { rebuildInjectionCache } from '../../lib/injection-cache.mjs';
import { monthlyMetaLeaseKey } from '../loop.mjs';
import { RAN_BY, markLeaseComplete, tryClaimLease } from '../../lib/task-runs.mjs';
import { runVecBackfill } from './vec-backfill.mjs';

function dayKey(date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-');
}

function projectScopes(db) {
  return db.prepare(
    `SELECT DISTINCT project_key
     FROM memories
     WHERE scope = 'project'
       AND project_key IS NOT NULL
       AND type = 'consolidated'
       AND status = 'active'
       AND decay_status IN ('active', 'probation')`
  ).all().map((row) => row.project_key);
}

let inflightDaily = false;

export async function runDailyMaintenance(db, task) {
  if (inflightDaily) {
    return;
  }

  inflightDaily = true;
  const now = Date.now();
  const cfg = loadConfig();
  const payload = JSON.parse(task?.payload ?? '{}');
  const scheduledFor = Number(task?.scheduled_for);
  const leaseKey = typeof payload.lease_key === 'string' && payload.lease_key
    ? payload.lease_key
    : dayKey(new Date(Number.isFinite(scheduledFor) ? scheduledFor : now));

  try {
    // #570: order matters -- the one-time repair reads the stored (pre-derivation) trust, then trust is re-derived.
    runTrustExpiryRepairOnce(db);
    runWrappedContentRepairOnce(db);
    const rederived = rederiveTrust(db);
    if (rederived.changed > 0) {
      if (rederived.global) rebuildInjectionCache(db, null);
      for (const projectKey of rederived.projectKeys) rebuildInjectionCache(db, projectKey);
    }
    // #568: date every time-bound row (or keep / undate it) before the archive step below reads the dates.
    const dating = runDatingPass(db, cfg);
    if (dating.restored > 0) {
      for (const projectKey of dating.touched) rebuildInjectionCache(db, projectKey);
    }

    // #568: a passed date archives the row -- never a hard delete (`forget` is the only destructive verb, and it
    // archives too). The read paths already drop the row; this records why, once. The reason set when the date was set
    // (default_ttl / model) is kept; an explicit date (NULL reason) is marked 'explicit' here. previous_decay_status
    // lets pin / TTL 0 put the row back where it was. One transaction.
    runInTransaction(db, () => {
      const setReason = db.prepare(`UPDATE memories SET expire_reason = COALESCE(expire_reason, 'explicit') WHERE id = ?`);
      for (const row of db.prepare(
        `SELECT id, expires_at, decay_status FROM memories
         WHERE expires_at IS NOT NULL AND expires_at <= ? AND decay_status != 'archived'`
      ).all(now)) {
        setReason.run(row.id);
        changeDecayStatusInTxn(db, {
          ids: [row.id],
          from: UNARCHIVED,
          to: 'archived',
          action: 'memory_expired',
          details: { expires_at: row.expires_at, expired_at: now, previous_decay_status: row.decay_status },
          now
        });
      }
    });

    db.prepare(
      `DELETE FROM recent_injections
       WHERE created_at < ?`
    ).run(now - (cfg.recent_injections.retention_days * 86400000));

    db.prepare(
      `DELETE FROM ccmem_blacklisted_sessions
       WHERE expires_at < ?`
    ).run(now);

    db.prepare(
      `DELETE FROM query_embedding_cache
       WHERE created_at < ?`
    ).run(now - (30 * 86400000));

    const sunsetCutoff = now - (cfg.security.quarantine.sunset_days * 86400000);
    const sunsetRows = db.prepare(
      `SELECT id, quarantined_at
       FROM memories
       WHERE decay_status = 'quarantine'
         AND quarantined_at IS NOT NULL
         AND quarantined_at < ?`
    ).all(sunsetCutoff);

    for (const row of sunsetRows) {
      changeDecayStatus(db, {
        ids: [row.id],
        from: ['quarantine'],
        to: 'archived',
        action: 'security_quarantine_sunset',
        details: {
          quarantined_at: row.quarantined_at,
          sunset_at: now,
          duration_days: Math.floor((now - row.quarantined_at) / 86400000)
        },
        now
      });
    }

    db.prepare(
      `DELETE FROM cross_scope_alerts
       WHERE detected_at < ?`
    ).run(now - (cfg.security.cross_scope.alert_retention_days * 86400000));

    db.prepare(
      `DELETE FROM contradiction_alerts
       WHERE detected_at < ?`
    ).run(now - (Number(cfg.contradiction?.alert_retention_days ?? 60) * 86400000));

    const archiveDays = Number(cfg.adaptive_decay?.candidate_expire_archive_days ?? 30);
    runInTransaction(db, () => archiveFlaggedInTxn(db, {
      ids: db.prepare(
        `SELECT id FROM memories
         WHERE decay_status = 'candidate_expire'
           AND ((? - updated_at) / 86400000.0) > ?`
      ).all(now, archiveDays).map((row) => row.id),
      details: { cause: 'candidate_expire_wait', task_id: task?.id ?? null, wait_days: archiveDays },
      now
    }));

    const expireDays = Number(cfg.adaptive_decay?.consolidated_fast_expire_days ?? 60);
    runInTransaction(db, () => flagForExpiryInTxn(db, {
      ids: db.prepare(
        `SELECT id FROM memories
         WHERE type = 'consolidated'
           AND decay_status = 'active'
           AND pinned = 0
           AND helpful_count = 0
           AND consolidation_depth <= ?
           AND ((? - created_at) / 86400000.0) > ?`
      ).all(Number(cfg.adaptive_decay?.consolidated_max_depth_for_expire ?? 1), now, expireDays).map((row) => row.id),
      details: { cause: 'consolidated_age', task_id: task?.id ?? null, max_age_days: expireDays },
      now
    }));

    db.prepare(
      `DELETE FROM promote_candidates
       WHERE detected_at < ?`
    ).run(now - (Number(cfg.cross_project?.alert_retention_days ?? 60) * 86400000));

    try {
      revalidationAuditCore(db, { trigger: 'daily' });
    } catch (error) {
      writeAudit(db, 'revalidation_daily_error', null, {
        error: String(error?.message ?? error).slice(0, 200)
      });
    }

    try {
      await runVecBackfill(db, task);
    } catch (error) {
      writeAudit(db, 'vec_backfill_error', null, {
        error: String(error?.message ?? error).slice(0, 200),
        embedded_before_fail: 0
      });
    }

    if (cfg.metrics_rollup?.enabled !== false) {
      try {
        writeMetricsDailyRollup(db);
      } catch (error) {
        writeAudit(db, 'metrics_rollup_error', null, {
          error: String(error?.message ?? error).slice(0, 200)
        });
      }
    }

    if (Number(new Date(now).getDate()) === 1 && cfg.consolidation?.monthly?.enabled !== false) {
      const threshold = Number(cfg.consolidation?.monthly?.min_consolidated ?? 30);
      for (const scope of ['global', ...projectScopes(db)]) {
        const count = Number((scope === 'global'
          ? db.prepare(
              `SELECT COUNT(*) AS n
               FROM memories
               WHERE type = 'consolidated'
                 AND status = 'active'
                 AND decay_status IN ('active', 'probation')
                 AND scope = 'global'`
            ).get()
          : db.prepare(
              `SELECT COUNT(*) AS n
               FROM memories
               WHERE type = 'consolidated'
                 AND status = 'active'
                 AND decay_status IN ('active', 'probation')
                 AND project_key = ?`
            ).get(scope))?.n ?? 0);

        if (count < threshold) {
          continue;
        }

        const metaLeaseKey = monthlyMetaLeaseKey(new Date(now), scope);
        if (!tryClaimLease(db, 'monthly_meta_synthesis', metaLeaseKey, RAN_BY.DAEMON)) {
          continue;
        }

        db.prepare(
          `INSERT INTO tasks (type, payload, scheduled_for, enqueued_at, status)
           VALUES ('monthly_meta_synthesis', ?, ?, ?, 'queued')`
        ).run(JSON.stringify({ scope, lease_key: metaLeaseKey }), now, now);
      }
    }

    const contextRetentionDays = Number(cfg.context_history?.retention_days ?? 30);
    const contextCutoff = now - (contextRetentionDays * 86400000);
    db.prepare(
      `DELETE FROM context_write_log
       WHERE written_at < ?`
    ).run(contextCutoff);
    db.prepare(
      `DELETE FROM context_snapshots
       WHERE NOT EXISTS (
         SELECT 1 FROM context_write_log
         WHERE content_hash = context_snapshots.content_hash
       )`
    ).run();

    // #507: old finished tasks and old operational audit rows, bounded per run. Before the FTS optimize only by
    // position; the two touch different tables. Audited only when something was deleted.
    try {
      const pruned = await runRetention(db, cfg, now);
      if (Number(pruned.tasks?.deleted ?? 0) + Number(pruned.audit?.deleted ?? 0) > 0) {
        writeAudit(db, 'retention_pruned', null, pruned);
      }
    } catch (error) {
      writeAudit(db, 'retention_error', null, {
        error: String(error?.message ?? error).slice(0, 200)
      });
    }

    // #415 P3: merge FTS5 segments after the day's deletes/updates. Only a
    // shrink is audited, so a stable index adds no daily row to the trail.
    try {
      const fts = optimizeFts(db);
      if (fts.optimized && fts.bytesAfter < fts.bytesBefore) {
        writeAudit(db, 'fts_optimized', null, fts);
      }
    } catch (error) {
      writeAudit(db, 'fts_optimize_error', null, {
        error: String(error?.message ?? error).slice(0, 200)
      });
    }

    pruneMigrationBackups();
    markLeaseComplete(db, 'daily_maintenance', leaseKey);
  } finally {
    inflightDaily = false;
  }
}
