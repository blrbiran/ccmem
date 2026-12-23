import { loadConfig } from '../config.mjs';
import { resolveProjectKey } from '../project-key.mjs';
import { countNeverInjected, listNeverInjected } from '../recent-injections.mjs';
import { rankMemories, scoreOf } from '../retrieval.mjs';

const READ_COLUMNS = `id, scope, project_key, type, content, pinned, source,
                      trust_score, tags, created_at, updated_at, origin_agent`;

/** Same visibility as `export`: archived, quarantined and deleted rows are not readable. */
const VISIBLE = `status = 'active' AND decay_status IN ('active', 'probation')`;
function listVisibility(scope, projectKey) {
  if (scope === 'global') return { where: `${VISIBLE} AND scope = 'global'`, params: [] };
  if (scope === 'project') return { where: `${VISIBLE} AND (scope = 'global' OR project_key = ?)`, params: [projectKey] };
  return { where: VISIBLE, params: [] };
}

/** The ranked page with the columns a list prints. */
function hydrateScoreRows(db, rows) {
  const byId = new Map(
    db.prepare(
      `SELECT ${READ_COLUMNS}
       FROM memories
       WHERE id IN (SELECT value FROM json_each(?))
         AND ${VISIBLE}`
    ).all(JSON.stringify(rows.map((row) => row.id))).map((row) => [row.id, row])
  );

  return rows.flatMap((row) => {
    const full = byId.get(row.id);
    return full ? [{ ...full, score: scoreOf(row) }] : [];
  });
}

async function searchPage(db, { query, projectKey, limit, offset }) {
  const { rows } = await rankMemories(db, query, projectKey, loadConfig(), { union: true });
  return { rows: hydrateScoreRows(db, rows.slice(offset, offset + limit)), total: rows.length };
}

const QUARANTINED = `FROM memories m WHERE m.decay_status = 'quarantine'`;

function quarantinedPage(db, limit) {
  const rows = db.prepare(
    `SELECT m.id, m.scope, m.project_key, m.type, m.content, m.pinned, m.source,
            m.trust_score, m.quarantined_at,
            (
              SELECT json_extract(a.details, '$.reason')
              FROM audit_log a
              JOIN audit_log_targets t ON t.audit_id = a.id
              WHERE t.mem_id = m.id AND a.action = 'security_quarantine_in'
              ORDER BY a.ts DESC, a.id DESC
              LIMIT 1
            ) AS reason
     ${QUARANTINED}
     ORDER BY m.quarantined_at DESC, m.id DESC
     LIMIT ?`
  ).all(limit);
  return { rows, total: db.prepare(`SELECT COUNT(*) AS n ${QUARANTINED}`).get().n };
}

/**
 * `ccmem list`: one page and how many rows match, for the text and the JSON rendering alike (cli/commands/read.mjs; the
 * Orca panel reads the JSON, #418). `scope` selects visibility: `project` (default) is the retrieval scope -- global rows
 * plus this repository's -- while `global` and `all` exist for diagnosis. `score` is null unless a query ran. It only
 * reads: maintenance belongs to the daemon and to the commands that write.
 */
export async function cmdList(db, { limit = 20, offset = 0, scope = 'project', quarantined = false, neverInjected = false, days = 30, query = null, cwd = process.cwd() } = {}) {
  if (query && scope !== 'project') throw new RangeError('a list query supports only --scope project');
  if (quarantined) return quarantinedPage(db, limit);
  if (neverInjected) return { rows: listNeverInjected(db, { days, limit }), total: countNeverInjected(db, days) };

  const projectKey = resolveProjectKey(cwd);
  if (query) return { projectKey, ...await searchPage(db, { query, projectKey, limit, offset }) };
  const { where, params } = listVisibility(scope, projectKey);
  return {
    projectKey,
    total: db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${where}`).get(...params).n,
    rows: db.prepare(`SELECT ${READ_COLUMNS} FROM memories WHERE ${where}
       ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset).map((row) => ({ ...row, score: null }))
  };
}
