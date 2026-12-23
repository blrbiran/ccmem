function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

/** The ids of a stored JSON list; anything else is no ids. */
export function parseIdList(value) {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.map(Number).filter(Number.isInteger) : [];
  } catch {
    return [];
  }
}

function cutoffMs(days) {
  const n = Number(days ?? 30);
  const clamped = Number.isFinite(n) ? Math.max(1, Math.min(365, Math.trunc(n))) : 30;
  return Date.now() - (clamped * 86400000);
}

export function writeRecentInjection(db, sessionId, promptIdx, injectSource, memIds, scores = null, agent = null) {
  db.prepare(
    `INSERT INTO recent_injections (session_id, prompt_idx, inject_source, mem_ids, scores, agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId,
    promptIdx,
    injectSource,
    JSON.stringify(memIds),
    scores ? JSON.stringify(scores) : null,
    // #576: the agent at the moment of the write; session_context.agent is last-writer-wins, so it cannot answer this later.
    agent ?? null,
    Date.now()
  );
}

export function parseInjectionScores(scores) {
  const parsed = parseJson(scores, []);
  return Array.isArray(parsed) ? parsed : [];
}

export function recentInjectionHistoryForMemory(db, memId, limit = 10) {
  return db.prepare(
    `SELECT ri.created_at, ri.scores
     FROM recent_injections ri, json_each(ri.mem_ids) je
     WHERE CAST(je.value AS INTEGER) = ?
       AND ri.scores IS NOT NULL
     ORDER BY ri.created_at DESC, ri.id DESC
     LIMIT ?`
  ).all(memId, limit).map((row) => {
    const score = parseInjectionScores(row.scores).find((item) => Number(item?.id) === Number(memId)) ?? null;
    return {
      created_at: row.created_at,
      score
    };
  }).filter((row) => row.score);
}

// The injected ids are read once, as a set. Asked per memory, the same JSON was parsed again for each of them: on a store of
// 26,000 memories and 4,200 injections `ccmem stats` did not finish in two minutes. Parameters: the cutoff, twice.
export const NEVER_INJECTED_SQL = `FROM memories m
     WHERE m.status = 'active'
       AND m.decay_status IN ('active', 'probation')
       AND m.id NOT IN (
         SELECT CAST(je.value AS INTEGER) FROM recent_injections ri, json_each(ri.mem_ids) je
         WHERE ri.created_at > ? AND je.value IS NOT NULL
         UNION
         SELECT CAST(je.value AS INTEGER) FROM memory_feedback f, json_each(f.injected_ids) je
         WHERE f.recorded_at > ? AND je.value IS NOT NULL
       )`;

export function countNeverInjected(db, days = 30) {
  const cutoff = cutoffMs(days);
  return Number(db.prepare(
    `SELECT COUNT(*) AS n
     ${NEVER_INJECTED_SQL}`
  ).get(cutoff, cutoff)?.n ?? 0);
}

export function listNeverInjected(db, { days = 30, limit = 20 } = {}) {
  const cutoff = cutoffMs(days);
  return db.prepare(
    `SELECT m.id, m.type, m.scope, m.content, m.trust_score, m.created_at
     ${NEVER_INJECTED_SQL}
     ORDER BY m.created_at ASC, m.id ASC
     LIMIT ?`
  ).all(cutoff, cutoff, limit);
}

export function collectInjectionRows(db, days = 14) {
  const cutoff = cutoffMs(days);
  return db.prepare(
    `SELECT id, mem_ids, scores, created_at
     FROM recent_injections
     WHERE created_at > ?
     ORDER BY created_at DESC, id DESC`
  ).all(cutoff).map((row) => ({
    id: row.id,
    created_at: row.created_at,
    mem_ids: Array.isArray(parseJson(row.mem_ids, [])) ? parseJson(row.mem_ids, []) : [],
    scores: parseInjectionScores(row.scores)
  }));
}
