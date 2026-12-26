import { resolveProjectKey } from '../project-key.mjs';
import { writeAudit } from '../audit.mjs';
import { runInTransaction } from '../db.mjs';
import { rebuildInjectionCachesOf } from '../injection-cache.mjs';
import { changeDecayStatus, changeDecayStatusInTxn } from '../lifecycle.mjs';
import { maybeRunTier15 } from '../tier15.mjs';

function clampLimit(value, fallback = 10) {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) {
    return fallback;
  }

  return Math.max(1, Math.min(50, Math.trunc(n)));
}

function normalizeGreyDecision(input) {
  const value = String(input ?? '').trim().toLowerCase();
  if (value === 'k') {
    return 'keep';
  }

  if (value === 'f') {
    return 'forget';
  }

  return 'skip';
}

function normalizeRevalidationDecision(input) {
  const value = String(input ?? '').trim().toLowerCase();
  if (value === 'k') {
    return 'keep';
  }

  if (value === 'f') {
    return 'forget';
  }

  if (value === 'q') {
    return 'quarantine';
  }

  return 'skip';
}

/** A person looked at the row and kept it: that is its latest use. */
function touch(db, rows, now) {
  const update = db.prepare('UPDATE memories SET last_touched_at = ?, updated_at = ? WHERE id = ?');
  for (const { id } of rows) update.run(now, now, id);
}

function resurrectQuarantined(db, { limit, decide }) {
  const rows = db.prepare(
    `SELECT m.id, m.type, m.scope, m.project_key, m.content, m.trust_score, m.quarantined_at,
            (
              SELECT json_extract(a.details, '$.reason')
              FROM audit_log a
              JOIN audit_log_targets t ON t.audit_id = a.id
              WHERE t.mem_id = m.id AND a.action = 'security_quarantine_in'
              ORDER BY a.ts DESC, a.id DESC
              LIMIT 1
            ) AS reason
     FROM memories m
     WHERE m.decay_status = 'quarantine'
     ORDER BY m.quarantined_at ASC, m.id ASC
     LIMIT ?`
  ).all(clampLimit(limit, 10));
  const touched = [];
  const items = [];

  for (const row of rows) {
    let action = normalizeGreyDecision(decide(row));

    if (action !== 'skip') {
      const now = Date.now();
      const { rows: moved } = runInTransaction(db, () => {
        const change = changeDecayStatusInTxn(db, {
          ids: [row.id],
          from: ['quarantine'],
          to: action === 'keep' ? 'active' : 'archived',
          action: 'security_quarantine_resurrect',
          details: { user_action: action },
          now
        });
        if (action === 'keep') touch(db, change.rows, now);
        return change;
      });
      touched.push(...moved);
      // The row left the quarantine while the person was deciding: that later change stands.
      if (!moved.length) action = 'skip';
    }

    items.push({
      id: row.id,
      type: row.type,
      scope: row.scope,
      content: row.content,
      trust_score: row.trust_score,
      quarantined_at: row.quarantined_at,
      reason: row.reason,
      action
    });
  }

  rebuildInjectionCachesOf(db, touched);
  return { mode: 'quarantined', items };
}

function resurrectRevalidation(db, { cwd, limit, decide, days }) {
  const cutoffTs = Date.now() - (days * 86400000);
  const projectKey = resolveProjectKey(cwd);
  const rows = db.prepare(
    `WITH latest_flag AS (
       SELECT t.mem_id, MAX(a.ts) AS flag_ts
       FROM audit_log a
       JOIN audit_log_targets t ON t.audit_id = a.id
       WHERE a.action = 'revalidation_flagged' AND a.ts > ?
       GROUP BY t.mem_id
     ),
     latest_resurrect AS (
       SELECT t.mem_id, MAX(a.ts) AS resurrect_ts
       FROM audit_log a
       JOIN audit_log_targets t ON t.audit_id = a.id
       WHERE a.action = 'revalidation_resurrect'
       GROUP BY t.mem_id
     )
     SELECT m.id, m.type, m.scope, m.project_key, m.content, m.trust_score, m.pinned,
            lf.flag_ts, lr.resurrect_ts,
            (
              SELECT json_extract(a.details, '$.trigger_pattern')
              FROM audit_log a
              JOIN audit_log_targets t ON t.audit_id = a.id
              WHERE t.mem_id = m.id AND a.action = 'revalidation_flagged'
              ORDER BY a.ts DESC, a.id DESC
              LIMIT 1
            ) AS trigger_pattern,
            (
              SELECT json_extract(a.details, '$.reason')
              FROM audit_log a
              JOIN audit_log_targets t ON t.audit_id = a.id
              WHERE t.mem_id = m.id AND a.action = 'revalidation_flagged'
              ORDER BY a.ts DESC, a.id DESC
              LIMIT 1
            ) AS flag_reason
     FROM memories m
     JOIN latest_flag lf ON lf.mem_id = m.id
     LEFT JOIN latest_resurrect lr ON lr.mem_id = m.id
     WHERE m.decay_status IN ('active', 'probation')
       AND (m.scope = 'global' OR m.project_key = ?)
       AND lf.flag_ts > COALESCE(lr.resurrect_ts, 0)
     ORDER BY m.trust_score ASC, lf.flag_ts DESC, m.id ASC
     LIMIT ?`
  ).all(cutoffTs, projectKey, clampLimit(limit, 10));

  const touched = [];
  const items = [];

  for (const row of rows) {
    const now = Date.now();
    let action = normalizeRevalidationDecision(decide(row));

    if (action === 'keep') {
      touch(db, [row], now);
      writeAudit(db, 'revalidation_resurrect', row.id, { user_action: 'keep' });
      touched.push({ scope: row.scope, project_key: row.project_key ?? null });
    } else if (action !== 'skip') {
      const { rows: moved } = changeDecayStatus(db, {
        ids: [row.id],
        from: ['active', 'probation'],
        to: action === 'forget' ? 'archived' : 'quarantine',
        action: 'revalidation_resurrect',
        details: { user_action: action }
      });
      touched.push(...moved);
      // Something moved the row while the person was deciding: that later change stands.
      if (!moved.length) action = 'skip';
    }

    items.push({
      id: row.id,
      type: row.type,
      scope: row.scope,
      project_key: row.project_key,
      content: row.content,
      trust_score: row.trust_score,
      pinned: row.pinned,
      flag_ts: row.flag_ts,
      resurrect_ts: row.resurrect_ts,
      trigger_pattern: row.trigger_pattern,
      flag_reason: row.flag_reason,
      action
    });
  }

  rebuildInjectionCachesOf(db, touched);
  return { mode: 'revalidation', items };
}

export async function cmdResurrect(db, { cwd = process.cwd(), decide = () => 's', quarantined = false, revalidation = false, limit = null, days = 30 } = {}) {
  // #570: the grey-zone mode (trust 0.1-0.2) is gone with the accumulator; a mode must be named (the CLI refuses first).
  if (!quarantined && !revalidation) throw new Error('resurrect needs a mode');
  const tier15 = maybeRunTier15(db);
  return { tier15, ...(revalidation ? resurrectRevalidation(db, { cwd, limit, decide, days }) : resurrectQuarantined(db, { limit, decide })) };
}
