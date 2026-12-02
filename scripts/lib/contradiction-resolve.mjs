import { writeAuditMany } from './audit.mjs';
import { INJECTABLE_WHERE } from './injectable.mjs';
import { rebuildInjectionCache } from './injection-cache.mjs';
import { scopeAllows, supersedeInTxn } from './supersede.mjs';
import { deriveTrust } from './trust.mjs';

// Fact supersession, spec 2026-12-02 §3 + Revision 1. The weekly audit's model call only classifies a pair's direction
// (stored in the alert's evidence); everything here is code: which pairs a person has settled, which pairs pass the
// gates, the cap, and whether anything is written at all (mode off | shadow | apply).

/**
 * The pending contradictions a person is shown and counted (stats): alerts whose both sides are still injectable, one
 * (the newest) per unordered pair. A dead side or a re-detected duplicate is not one more thing to decide. Expects the
 * alert table aliased `a`.
 */
export const LIVE_PAIR_ALERT_SQL = `a.mem_id_a IN (SELECT id FROM memories WHERE 1 = 1 ${INJECTABLE_WHERE})
       AND a.mem_id_b IN (SELECT id FROM memories WHERE 1 = 1 ${INJECTABLE_WHERE})
       AND a.id = (SELECT MAX(d.id) FROM contradiction_alerts d
                   WHERE d.acknowledged_at IS NULL
                     AND MIN(d.mem_id_a, d.mem_id_b) = MIN(a.mem_id_a, a.mem_id_b)
                     AND MAX(d.mem_id_a, d.mem_id_b) = MAX(a.mem_id_a, a.mem_id_b))`;

const PAIR_SQL = '((mem_id_a = ? AND mem_id_b = ?) OR (mem_id_a = ? AND mem_id_b = ?))';

function parseJson(text, fallback) {
  try {
    return JSON.parse(text ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

function tagList(tags) {
  const parsed = parseJson(tags, []);
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

/**
 * R1.3: read from audit_log, not from the alerts (deleted after 60 days). A person settled a pair by reverting a
 * replacement between them, or by acknowledging it keep_both. Acknowledgements written by the resolver itself
 * (by = 'contradiction_audit') are not a person's ruling.
 */
export function isPairSettledByPerson(db, a, b) {
  const rows = db.prepare(
    `SELECT a.action, a.affected_ids, a.details FROM audit_log a
     JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE t.mem_id = ? AND a.action IN ('memory_replacement_reverted', 'contradiction_acknowledged')`
  ).all(Number(a));
  return rows.some((row) => isPersonRuling(row) && settledIds(row).includes(Number(b)));
}

function isPersonRuling(row) {
  if (row.action === 'memory_replacement_reverted') {
    return true;
  }
  const details = parseJson(row.details, {});
  return details.action === 'keep_both' && details.by !== 'contradiction_audit';
}

function settledIds(row) {
  const ids = parseJson(row.affected_ids, []);
  return Array.isArray(ids) ? ids.map(Number) : [];
}

/**
 * Every pair isPairSettledByPerson would answer true for, read in one query. The audit asks about every candidate pair
 * (~740k in prod); one query per pair scanned audit_log_targets each time (its key leads with audit_id, not mem_id).
 * `has(a, b)` answers exactly as isPairSettledByPerson(db, a, b).
 */
export function personSettledPairs(db) {
  const keys = new Set();
  const rows = db.prepare(
    `SELECT a.action, a.affected_ids, a.details, t.mem_id FROM audit_log a
     JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE a.action IN ('memory_replacement_reverted', 'contradiction_acknowledged')`
  ).all();
  for (const row of rows) {
    if (!isPersonRuling(row)) {
      continue;
    }
    for (const id of settledIds(row)) {
      keys.add(`${Number(row.mem_id)}:${id}`);
    }
  }
  return { has: (a, b) => keys.has(`${Number(a)}:${Number(b)}`) };
}

/**
 * Acknowledges every open alert of the pair (duplicates included) in one go, each with keep_a/keep_b in its own a/b
 * orientation (a re-detected duplicate may list the pair reversed), and writes one audit naming both memories.
 * `a`/`b` are the decided alert's own sides; pass `winnerId` for a keep, or `action: 'keep_both'`.
 */
export function acknowledgePair(db, { alertId, a, b, winnerId = null, action = null, by }) {
  const open = db.prepare(
    `SELECT id, mem_id_a FROM contradiction_alerts WHERE acknowledged_at IS NULL AND ${PAIR_SQL} ORDER BY id`
  ).all(a, b, b, a);
  const now = Date.now();
  const update = db.prepare(
    `UPDATE contradiction_alerts SET acknowledged_at = ?, acknowledged_action = ?
     WHERE id = ? AND acknowledged_at IS NULL`
  );
  const actionFor = (memIdA) => (winnerId == null ? action : (Number(memIdA) === Number(winnerId) ? 'keep_a' : 'keep_b'));
  for (const alert of open) {
    update.run(now, actionFor(alert.mem_id_a), alert.id);
  }
  writeAuditMany(db, 'contradiction_acknowledged', [a, b], {
    alert_id: Number(alertId),
    alert_ids: open.map((alert) => Number(alert.id)),
    action: actionFor(a),
    by,
    mem_id_a: Number(a),
    mem_id_b: Number(b)
  });
}

const DIRECTIONS = new Set(['a_replaces_b', 'b_replaces_a']);

/** One decision per unordered pair: the newest open alert of the pair that carries a direction. */
function decisionsByPair(db) {
  const alerts = db.prepare(
    `SELECT id, mem_id_a, mem_id_b, evidence FROM contradiction_alerts
     WHERE acknowledged_at IS NULL
     ORDER BY detected_at ASC, id ASC`
  ).all();
  const pairs = new Map();
  for (const alert of alerts) {
    const direction = parseJson(alert.evidence, {})?.direction;
    if (typeof direction !== 'string') {
      continue;
    }
    const lo = Math.min(alert.mem_id_a, alert.mem_id_b);
    const hi = Math.max(alert.mem_id_a, alert.mem_id_b);
    pairs.set(`${lo}_${hi}`, { alert, direction });
  }
  return [...pairs.values()];
}

/** Every §3 gate, read inside the caller's write transaction (R1.5). Returns the failing gate's name, or null. */
function gate(db, { alert, direction }, cfg) {
  if (!DIRECTIONS.has(direction)) {
    return 'conflict';
  }
  const [replacerId, replacedId] = direction === 'a_replaces_b'
    ? [Number(alert.mem_id_a), Number(alert.mem_id_b)]
    : [Number(alert.mem_id_b), Number(alert.mem_id_a)];
  const read = db.prepare('SELECT id, scope, project_key, type, source, tags, pinned, created_at FROM memories WHERE id = ?');
  const replacer = read.get(replacerId);
  const replaced = read.get(replacedId);
  if (!replacer || !replaced) {
    return 'missing_row';
  }
  const injectable = db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE id IN (?, ?) ${INJECTABLE_WHERE}`).get(replacerId, replacedId);
  if (Number(injectable.n) !== 2) {
    return 'not_injectable';
  }
  if (!(Number(replacer.created_at) > Number(replaced.created_at))) {
    return 'clock_disagrees';
  }
  if (replacer.type !== replaced.type) {
    return 'type_mismatch';
  }
  if (replaced.type === 'episode') {
    return 'episode';
  }
  if (deriveTrust(replacer, cfg) < deriveTrust(replaced, cfg)) {
    return 'lower_trust';
  }
  if (Number(replaced.pinned) === 1) {
    return 'pinned';
  }
  if (tagList(replaced.tags).includes('orca-correction')) {
    return 'orca_correction';
  }
  if (!scopeAllows(replaced, replacer)) {
    return 'scope';
  }
  if (isPairSettledByPerson(db, replacerId, replacedId)) {
    return 'settled_by_person';
  }
  return { replacer, replaced };
}

function hasShadowRecord(db, replacedId, replacerId) {
  return Boolean(db.prepare(
    `SELECT 1 FROM audit_log a JOIN audit_log_targets t ON t.audit_id = a.id
     WHERE t.mem_id = ? AND a.action = 'contradiction_auto_resolve_shadow'
       AND json_extract(a.details, '$.replacement_id') = ?
     LIMIT 1`
  ).get(replacedId, replacerId));
}

/**
 * Lands the directions the audit stored. `shadow` (the default) writes at most one `contradiction_auto_resolve_shadow`
 * audit per pair and changes no memory and no alert; `apply` supersedes up to `max_per_run` pairs and acknowledges
 * their alerts; anything else is off. Returns the run summary the audit records.
 */
export function resolveContradictions(db, cfg) {
  const settings = cfg?.contradiction?.auto_resolve ?? {};
  const mode = ['shadow', 'apply'].includes(settings.mode) ? settings.mode : 'off';
  const maxPerRun = Math.max(0, Math.trunc(Number(settings.max_per_run ?? 100)));
  const summary = { mode, considered: 0, eligible: 0, shadowed: 0, superseded: 0, capped: 0, skipped: {} };
  if (mode === 'off') {
    return summary;
  }

  const decisions = decisionsByPair(db);
  const touched = [];
  for (const [index, decision] of decisions.entries()) {
    if (mode === 'apply' && summary.superseded >= maxPerRun) {
      summary.capped = decisions.length - index;
      break;
    }
    summary.considered += 1;
    db.exec('BEGIN IMMEDIATE');
    try {
      const verdict = gate(db, decision, cfg);
      if (typeof verdict === 'string') {
        summary.skipped[verdict] = (summary.skipped[verdict] ?? 0) + 1;
        db.exec('ROLLBACK');
        continue;
      }
      summary.eligible += 1;
      const { replacer, replaced } = verdict;
      const alertId = Number(decision.alert.id);
      if (mode === 'shadow') {
        if (!hasShadowRecord(db, replaced.id, replacer.id)) {
          writeAuditMany(db, 'contradiction_auto_resolve_shadow', [replaced.id, replacer.id], {
            alert_id: alertId,
            replaced_id: Number(replaced.id),
            replacement_id: Number(replacer.id),
            direction: decision.direction
          });
          summary.shadowed += 1;
        }
      } else {
        touched.push(supersedeInTxn(db, { oldId: replaced.id, newId: replacer.id, by: 'contradiction_audit', alertId }));
        acknowledgePair(db, {
          alertId,
          a: decision.alert.mem_id_a,
          b: decision.alert.mem_id_b,
          winnerId: replacer.id,
          by: 'contradiction_audit'
        });
        summary.superseded += 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      if (error?.code !== 'CCMEM_REPLACES_REFUSED') {
        throw error;
      }
      summary.skipped.refused = (summary.skipped.refused ?? 0) + 1;
    }
  }

  const projectKeys = new Set(touched.filter((row) => row.scope !== 'global' && row.project_key).map((row) => row.project_key));
  if (touched.some((row) => row.scope === 'global') && !projectKeys.size) {
    rebuildInjectionCache(db, null);
  }
  for (const projectKey of projectKeys) {
    rebuildInjectionCache(db, projectKey);
  }
  return summary;
}
