export function assertMemoryContent(content) {
  if (typeof content !== 'string' || !content.trim()) {
    throw Object.assign(new Error('content must be a non-empty string'), { exitCode: 64 });
  }
}

// Low-level synchronous write. Callers own normalization and the transaction.
export function writeMemoryRow(db, row, originParents = row.parent_ids) {
  assertMemoryContent(row.content);
  let result;
  try {
    result = db.prepare(`INSERT INTO memories (
      scope, project_key, type, content, temporal_type, expires_at, expire_reason,
      summary_meta, embedding, embedding_sig, pinned, source, trust_score,
      consolidation_depth, parent_ids, status, tags, decay_status, quarantined_at,
      last_touched_at, origin_agent, session_id, transcript_path, created_at, updated_at
    ) VALUES (
      $scope, $project_key, $type, $content, $temporal_type, $expires_at, $expire_reason,
      $summary_meta, $embedding, $embedding_sig, $pinned, $source, $trust_score,
      $consolidation_depth, $parent_ids, $status, $tags, $decay_status, $quarantined_at,
      $last_touched_at, coalesce($origin_agent, (
        -- Tester #576: a memory derived from others carries the agent its parents agree on; parents that disagree, or
        -- any parent without one, leave it NULL. One rule, here, for every parentIds caller (synthesis, resurrect).
        SELECT CASE WHEN count(*) > 0 AND count(origin_agent) = count(*) AND count(DISTINCT origin_agent) = 1
          THEN max(origin_agent) END
        FROM memories WHERE id IN (SELECT value FROM json_each($origin_parents))
      )), $session_id, $transcript_path, $created_at, $updated_at
    )`).run({ ...row, origin_parents: originParents });
  } catch (error) {
    error.ccmemInsertFailure = true;
    throw error;
  }
  if (Number(result.changes) !== 1) {
    throw Object.assign(new Error('ccmem: memory insert did not write a row'), { code:'CCMEM_NO_INSERT' });
  }
  return Number(result.lastInsertRowid);
}
