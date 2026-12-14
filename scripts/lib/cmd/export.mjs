const EXPORT_ROWS = `SELECT id, scope, project_key, type, content, pinned, source,
                            trust_score, tags, created_at, updated_at
                     FROM memories
                     WHERE decay_status IN ('active', 'probation') AND status = 'active'`;

/** The bounded delivery is selected by Orca; this view proves eligibility at one read instant. */
export function cmdRunMemoryExport(db, { projectKey, asOf = Date.now() }) {
  const memories = db.prepare(`${EXPORT_ROWS}
    AND ((scope = 'global' AND project_key IS NULL) OR (scope = 'project' AND project_key = ?))
    AND (expires_at IS NULL OR expires_at > ?)
    ORDER BY id ASC`).all(projectKey, asOf);
  return { version: 'orca-run-memory-v1', project_key: projectKey, exported_at: asOf, memories };
}

export function cmdExport(db, { scope = null, projectKey = null } = {}) {
  let sql = EXPORT_ROWS;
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
