// Low-level synchronous write. Callers own normalization and the transaction.
export function writeMemoryRow(db, row) {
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
      $last_touched_at, $origin_agent, $session_id, $transcript_path, $created_at, $updated_at
    )`).run(row);
  } catch (error) {
    error.ccmemInsertFailure = true;
    throw error;
  }
  if (Number(result.changes) !== 1) {
    throw Object.assign(new Error('ccmem: memory insert did not write a row'), { code:'CCMEM_NO_INSERT' });
  }
  return Number(result.lastInsertRowid);
}
