import { writeAudit } from './audit.mjs';
import { createMigrationBackup, getDbPath } from './db.mjs';
import { rebuildInjectionCache } from './injection-cache.mjs';
import { evaluateTier2, secretScan, tier1Scan } from './threat-scan.mjs';

// #570: the one-time repair of what the regex-fed trust accumulator removed. It runs once per store, behind this
// config_kv marker: as a daily rule over the frozen counters it would un-archive rows that a later stale-check,
// fast-expire or human verdict archived without an audit row.
export const REPAIR_MARKER = 'repair.trust_expiry_v1';

// A floor-archived row comes back only if every audit row that names it is one of these (informational: nothing a
// person or a rule decided about the row). Several human and rule archive paths write no audit row or one this list
// does not know, so this is an allow-list, not an exclusion list.
const HARMLESS_AUDIT_ACTIONS = [
  'summarize_pending_applied',
  'summarize_skip_duplicate',
  // Write-time convergence: a restatement is evidence for the row, not a decision about it (spec 2026-12-18 §3.4).
  'memory_restated',
  'synthesis_dedup_merged',
  'contradiction_detected',
  'cross_project_detected',
  'security_alert_emitted',
  'revalidation_flagged'
];

const CLUSTER_REASON = 'tier1_5_heuristic_cluster';

function floorArchivedRows(db) {
  // The test is the STORED trust (`0.5 - 0.1 * 4` is stored as 0.10000000000000003, which the floor never archived),
  // read before re-derivation rewrites it.
  return db.prepare(
    `SELECT m.id, m.scope, m.project_key
     FROM memories m
     WHERE m.status = 'active'
       AND m.decay_status = 'archived'
       AND m.expire_reason IS NULL
       AND m.unhelpful_count > 0
       AND m.trust_score < 0.1
       AND NOT EXISTS (
         SELECT 1 FROM audit_log_targets t JOIN audit_log a ON a.id = t.audit_id
         WHERE t.mem_id = m.id
           AND a.action NOT IN (${HARMLESS_AUDIT_ACTIONS.map(() => '?').join(', ')})
       )
       AND NOT EXISTS (
         SELECT 1 FROM contradiction_alerts c
         WHERE c.acknowledged_at IS NOT NULL AND (c.mem_id_a = m.id OR c.mem_id_b = m.id)
       )
       AND NOT EXISTS (
         SELECT 1 FROM cross_scope_alerts x
         WHERE x.acknowledged_at IS NOT NULL AND (x.global_mem_id = m.id OR x.project_mem_id = m.id)
       )`
  ).all(...HARMLESS_AUDIT_ACTIONS);
}

function clusterQuarantinedRows(db) {
  // Latest quarantine-in carries the cluster reason, no human resurrect after it, and the row is either still in
  // quarantine or was archived by the 30-day sunset (the sunset is its latest audit).
  return db.prepare(
    `WITH latest_in AS (
       SELECT t.mem_id, MAX(a.id) AS audit_id
       FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
       WHERE a.action = 'security_quarantine_in'
       GROUP BY t.mem_id
     ),
     latest_any AS (
       SELECT t.mem_id, MAX(a.id) AS audit_id
       FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
       GROUP BY t.mem_id
     )
     SELECT m.id, m.scope, m.project_key, m.type, m.source, m.content, m.decay_status
     FROM memories m
     JOIN latest_in li ON li.mem_id = m.id
     JOIN audit_log qa ON qa.id = li.audit_id
     JOIN latest_any la ON la.mem_id = m.id
     JOIN audit_log last ON last.id = la.audit_id
     WHERE json_extract(qa.details, '$.reason') = ?
       AND NOT EXISTS (
         SELECT 1 FROM audit_log r JOIN audit_log_targets rt ON rt.audit_id = r.id
         WHERE rt.mem_id = m.id AND r.action = 'security_quarantine_resurrect' AND r.id > qa.id
       )
       AND (
         m.decay_status = 'quarantine'
         OR (m.decay_status = 'archived' AND last.action = 'security_quarantine_sunset' AND last.id > qa.id)
       )`
  ).all(CLUSTER_REASON);
}

// The same three scans revalidation uses (revalidation.mjs); secrets only matter in global scope.
function scanHit(row) {
  const tier1 = tier1Scan(row.content);
  if (tier1.matched) return tier1.pattern;
  const secrets = row.scope === 'global' ? secretScan(row.content) : [];
  if (secrets.length) return `secret:${secrets[0]}`;
  const tier2 = evaluateTier2(row.content, row.source, row.type);
  if (tier2.action === 'force_demote') return `tier2:${tier2.evidence?.[0] ?? 'unknown'}`;
  return null;
}

function rebuildEveryCache(db) {
  rebuildInjectionCache(db, null);
  const keys = db.prepare(
    `SELECT project_key AS k FROM memories WHERE project_key IS NOT NULL
     UNION
     SELECT substr(scope, 9) AS k FROM injection_cache WHERE scope LIKE 'project:%'`
  ).all().map((row) => row.k);
  for (const key of keys) {
    rebuildInjectionCache(db, key);
  }
}

/**
 * #570: restore floor-archived rows, release low-trust-cluster quarantines, backfill last_touched_at = 0. Once per store
 * (REPAIR_MARKER), after a verified backup; a backup failure skips the repair (audited) and the next daily run retries.
 */
export function runTrustExpiryRepairOnce(db, { dbPath = getDbPath() } = {}) {
  if (db.prepare('SELECT 1 FROM config_kv WHERE key = ?').get(REPAIR_MARKER)) {
    return { ran: false, skipped: 'already_applied' };
  }

  // VACUUM INTO cannot run inside a transaction, so the backup comes before BEGIN.
  let backup;
  try {
    backup = createMigrationBackup(dbPath, db);
  } catch (error) {
    writeAudit(db, 'repair_trust_expiry_error', null, { error: String(error?.message ?? error).slice(0, 200) });
    return { ran: false, skipped: 'backup_failed' };
  }

  const now = Date.now();
  let summary;
  db.exec('BEGIN IMMEDIATE');
  try {
    const restore = db.prepare(
      `UPDATE memories SET decay_status = 'active', updated_at = ? WHERE id = ? AND decay_status = 'archived'`
    );
    const restored = [];
    for (const row of floorArchivedRows(db)) {
      if (restore.run(now, row.id).changes > 0) {
        writeAudit(db, 'trust_floor_archive_reverted', row.id, { previous_decay_status: 'archived' });
        restored.push(row.id);
      }
    }

    const release = db.prepare(
      `UPDATE memories SET decay_status = 'active', quarantined_at = NULL, updated_at = ? WHERE id = ?`
    );
    const released = [];
    const keptQuarantined = [];
    for (const row of clusterQuarantinedRows(db)) {
      const pattern = scanHit(row);
      if (pattern) {
        keptQuarantined.push({ id: row.id, pattern });
        continue;
      }
      release.run(now, row.id);
      writeAudit(db, 'security_quarantine_released', row.id, {
        reason: 'premise_removed',
        previous_decay_status: row.decay_status
      });
      released.push(row.id);
    }

    // #570/§1.3: every caller that omitted lastTouchedAt stored epoch 0; recency is age since insert.
    const touched = db.prepare('UPDATE memories SET last_touched_at = created_at WHERE last_touched_at = 0').run();

    db.prepare(
      `INSERT INTO config_kv (key, value, set_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, set_at = excluded.set_at`
    ).run(REPAIR_MARKER, String(now), now);

    summary = {
      backup,
      restored: restored.length,
      released: released.length,
      kept_quarantined: keptQuarantined,
      touched_backfilled: Number(touched.changes)
    };
    writeAudit(db, 'repair_trust_expiry_applied', null, summary);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  rebuildEveryCache(db);
  return { ran: true, ...summary };
}
