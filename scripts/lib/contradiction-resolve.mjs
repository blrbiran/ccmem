import { writeAuditMany } from './audit.mjs';
import { INJECTABLE_WHERE } from './injectable.mjs';

// The stored contradiction alerts a person still reads and settles (`resurrect --contradictions`, `stats`). The weekly
// audit that wrote them and its auto-resolve were retired on 2026-12-19 (#698); the table drains by its retention.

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
