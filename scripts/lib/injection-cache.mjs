import { computePriority } from './priority.mjs';
import { renderStableContext } from './render.mjs';
import { injectableWhere } from './injectable.mjs';

function rankRows(rows) {
  return [...rows].sort((a, b) =>
    (Number(b.pinned ?? 0) - Number(a.pinned ?? 0))
    || (computePriority(b) - computePriority(a))
    || (Number(b.last_touched_at ?? 0) - Number(a.last_touched_at ?? 0))
  );
}

export function rebuildInjectionScope(db, projectKey) {
  const rows = db.prepare(
    `SELECT id, scope, content, pinned, type, trust_score, helpful_count, unhelpful_count,
            last_touched_at, consolidation_depth, temporal_type
     FROM memories
     WHERE ${projectKey === null ? "scope = 'global'" : "scope = 'project' AND project_key = ?"}
       ${injectableWhere()}`
  ).all(...(projectKey === null ? [] : [projectKey]));
  const ranked = rankRows(rows);
  db.prepare(
    `INSERT INTO injection_cache (scope, rendered_text, member_ids, rendered_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET
       rendered_text = excluded.rendered_text,
       member_ids = excluded.member_ids,
       rendered_at = excluded.rendered_at`
  ).run(projectKey === null ? 'global' : `project:${projectKey}`, renderStableContext(projectKey, ranked), JSON.stringify(ranked.map((row) => row.id)), Date.now());
}

/** The cache of every scope that holds one of `rows` ({ scope, project_key }). */
export function rebuildInjectionCachesOf(db, rows) {
  for (const key of new Set(rows.map((row) => (row.scope === 'global' ? null : row.project_key)))) rebuildInjectionScope(db, key);
}

export function rebuildInjectionCache(db, projectKey = null) {
  rebuildInjectionScope(db, null);
  if (projectKey) rebuildInjectionScope(db, projectKey);
}
