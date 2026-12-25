import { RETRIEVABLE_WHERE } from '../injectable.mjs';
import { promptLimit, rankMemories, selectRanked } from '../retrieval.mjs';
import { buildStableSection, selectStableRows } from '../stable-section.mjs';

const EXPORT_ROWS = `SELECT id, scope, project_key, type, content, pinned, source,
                            trust_score, tags, created_at, updated_at
                     FROM memories`;

/**
 * What an Orca run is given (spec 2026-12-25-run-memory-one-ranking-design.md, Correction 1): this project's memories that a
 * window opened here and given this text would hold -- the text's own matches, best first, then the window's standing rows,
 * which fit every task here and so match none. `total` is how many the project has, so an empty answer says whether there was
 * anything to choose from. The rows are read again after the embedding: one may have expired or moved in the meantime.
 */
export async function cmdRunMemoryExport(db, { projectKey, goal, config, ...options }) {
  const ranking = await rankMemories(db, goal, projectKey, config, { ...options, projectOnly: true, privateText: true });
  const matched = selectRanked(db, ranking, { limit: promptLimit(config) }).rows.map((row) => row.id);
  const standing = buildStableSection(projectKey, selectStableRows(db, projectKey), { quiet: true }).ids;
  // The standing list names global rows too; the scope of the query below drops them.
  const chosen = [...new Set([...matched, ...standing])];
  const current = `scope = 'project' AND project_key = ? ${RETRIEVABLE_WHERE}`;
  const rows = new Map(db.prepare(`${EXPORT_ROWS} WHERE id IN (SELECT value FROM json_each(?)) AND ${current}`)
    .all(JSON.stringify(chosen), projectKey).map((row) => [row.id, row]));
  return {
    version: 'orca-run-memory-v2',
    project_key: projectKey,
    exported_at: Date.now(),
    total: db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${current}`).get(projectKey).n,
    memories: chosen.flatMap((id) => rows.get(id) ?? [])
  };
}

export function cmdExport(db, { scope = null, projectKey = null } = {}) {
  let sql = `${EXPORT_ROWS} WHERE decay_status IN ('active', 'probation') AND status = 'active'`;
  const params = [];

  if (scope === 'global') {
    sql += ` AND scope = 'global'`;
  } else if (scope === 'project') {
    sql += ` AND scope = 'project' AND project_key = ?`;
    params.push(projectKey);
  }

  sql += ` ORDER BY id ASC`;
  const memories = db.prepare(sql).all(...params);

  return {
    version: '0.7',
    exported_at: Date.now(),
    memories
  };
}
